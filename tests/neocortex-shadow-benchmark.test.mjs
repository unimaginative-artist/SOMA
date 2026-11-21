import test from 'node:test';
import assert from 'node:assert/strict';
import { AdaptiveThresholdController } from '../core/executive/AdaptiveThresholdController.js';
import { NeocortexHarness } from '../core/executive/NeocortexHarness.js';

test('AdaptiveThresholdController - Cold start begins at baseMax (0.99)', () => {
  const ctrl = new AdaptiveThresholdController({ baseMin: 0.85, baseMax: 0.99, decayRate: 0.05 });
  assert.equal(ctrl.getCurrentThreshold(), 0.99);
  assert.equal(ctrl.isGateQualified(), false);
});

test('AdaptiveThresholdController - Decays toward baseMin as verified episodes grow', () => {
  const ctrl = new AdaptiveThresholdController({ baseMin: 0.85, baseMax: 0.99, decayRate: 0.05 });

  for (let i = 0; i < 50; i++) {
    ctrl.recordSuccess();
  }

  const thresholdAfter50 = ctrl.getCurrentThreshold();
  assert.ok(thresholdAfter50 < 0.90, `Threshold should have decayed below 0.90, got: ${thresholdAfter50}`);
  assert.ok(thresholdAfter50 >= 0.85, `Threshold should be >= baseMin, got: ${thresholdAfter50}`);
});

test('AdaptiveThresholdController - Circuit breaker trips on misroute', () => {
  const ctrl = new AdaptiveThresholdController({ baseMin: 0.85, baseMax: 0.99, decayRate: 0.05 });

  for (let i = 0; i < 50; i++) {
    ctrl.recordSuccess();
  }
  const relaxedThreshold = ctrl.getCurrentThreshold();

  ctrl.recordMisroute();
  const trippedThreshold = ctrl.getCurrentThreshold();

  assert.ok(trippedThreshold > relaxedThreshold + 0.08, 'Threshold must spike significantly on misroute');
  assert.equal(ctrl.misrouteCount, 1);
});

test('AdaptiveThresholdController - Gate qualification enforces minimum runs and accuracy', () => {
  const ctrl = new AdaptiveThresholdController({ minShadowEpisodes: 10, minShadowAccuracy: 0.90 });

  assert.equal(ctrl.isGateQualified(), false, 'Should not be qualified with 0 episodes');

  // 8 agreements out of 10 = 80% (fails 90% accuracy req)
  for (let i = 0; i < 8; i++) ctrl.recordShadowComparison(true);
  for (let i = 0; i < 2; i++) ctrl.recordShadowComparison(false);
  assert.equal(ctrl.isGateQualified(), false, '80% accuracy must not qualify');

  // Add 10 more agreements = 18/20 = 90% (qualifies)
  for (let i = 0; i < 10; i++) ctrl.recordShadowComparison(true);
  assert.equal(ctrl.isGateQualified(), true, '90% accuracy over 20 runs must qualify');
});

test('NeocortexHarness - isFastPathEligible enforces qualification and confidence', () => {
  const ctrl = new AdaptiveThresholdController({ minShadowEpisodes: 5, minShadowAccuracy: 0.80 });
  const harness = new NeocortexHarness({ mode: 'active', thresholdController: ctrl });
  harness.running = true;

  const s1SensoryHigh = {
    actVsEscalate: 'act_system1',
    laneConfidence: 0.95,
    isSafe: true
  };

  // Not qualified yet
  assert.equal(harness.isFastPathEligible(s1SensoryHigh), false);

  // Qualify the gate
  for (let i = 0; i < 5; i++) ctrl.recordShadowComparison(true);
  assert.equal(ctrl.isGateQualified(), true);

  // Now eligible if confidence exceeds current threshold
  // At 0 episodes, threshold is 0.99
  assert.equal(harness.isFastPathEligible(s1SensoryHigh), false, 'Confidence 0.95 must not beat 0.99 threshold');

  // After 50 successes, threshold decays below 0.95
  for (let i = 0; i < 50; i++) ctrl.recordSuccess();
  assert.equal(harness.isFastPathEligible(s1SensoryHigh), true, 'Confidence 0.95 should beat decayed threshold');

  // Unsafe turn must always be blocked
  const s1SensoryUnsafe = { ...s1SensoryHigh, isSafe: false };
  assert.equal(harness.isFastPathEligible(s1SensoryUnsafe), false);
});

test('NeocortexHarness - recordShadowComparison trips breaker on divergence in active mode', () => {
  const ctrl = new AdaptiveThresholdController();
  const harness = new NeocortexHarness({ mode: 'active', thresholdController: ctrl });
  harness.running = true;

  const s1Sensory = { actVsEscalate: 'act_system1' }; // S1 thought it could handle
  const s2GroundTruth = { escalated: true };          // S2 actually escalated

  harness.recordShadowComparison('Do a complex code refactor', s1Sensory, s2GroundTruth);

  assert.equal(ctrl.misrouteCount, 1);
  assert.ok(ctrl.penaltyOffset >= 0.10, 'Penalty offset must be applied');
});
