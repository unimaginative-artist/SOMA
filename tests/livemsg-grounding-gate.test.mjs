import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { LiveMsgGroundingGate } = require('../core/autonomy/LiveMsgGroundingGate.cjs');

describe('LiveMsgGroundingGate — Pre-Send Factual Claim Verification', () => {
  test('corrects contradictory Steve queue claims when queue is actually empty', async () => {
    const gate = new LiveMsgGroundingGate();
    const mockSystem = {
      steveArbiter: {
        _taskQueue: [] // Queue is 0
      }
    };

    const staleAlert = 'Heartbeat check: Steve is idle with 8 queued tasks. That is a real anomaly.';
    const result = await gate.groundMessage(staleAlert, mockSystem);

    assert.equal(result.verdict, 'SEND');
    assert.match(result.text, /0 queued tasks \(queue drained\)/i);
    assert.equal(result.discrepancies.length, 1);
    assert.match(result.discrepancies[0], /claimed 8, actual 0/i);
  });

  test('clarifies repository drift claims when tracked working directory is clean or bounded', async () => {
    const gate = new LiveMsgGroundingGate();
    const alert = 'Repository drift: 1164 modified files uncommitted. That is not normal churn.';
    const result = await gate.groundMessage(alert, {
      mockGit: { tracked: [], untrackedCount: 800 }
    });

    assert.equal(result.verdict, 'SEND');
    assert.match(result.text, /0 tracked modified files \(800 untracked artifacts\)/i);
  });

  test('holds notification when all reported anomalies have already cleared', async () => {
    const gate = new LiveMsgGroundingGate();
    const mockSystem = {
      steveArbiter: {
        _taskQueue: []
      },
      mockGit: { tracked: [], untrackedCount: 800 }
    };

    const clearedAlarm = 'Steve is idle with 8 tasks queued. 1164 files are modified.';
    const result = await gate.groundMessage(clearedAlarm, mockSystem);

    assert.equal(result.verdict, 'HOLD');
    assert.match(result.reason, /already verified resolved|clean/i);
  });

  test('passes grounded valid messages with SEND and zero discrepancies', async () => {
    const gate = new LiveMsgGroundingGate();
    const validMessage = 'System status update: All health indicators normal, model latency 42ms.';
    const result = await gate.groundMessage(validMessage, {});

    assert.equal(result.verdict, 'SEND');
    assert.equal(result.text, validMessage);
    assert.equal(result.discrepancies.length, 0);
  });
});
