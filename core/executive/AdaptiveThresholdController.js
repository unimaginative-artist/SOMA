/**
 * AdaptiveThresholdController.js
 * 
 * Dynamic calibration curve and safety circuit breaker for SOMA System 1 fast-path gating.
 * 
 * Prevents the Cold Start Trap:
 * - Starts with an ultra-conservative threshold (0.99)
 * - Decays toward steady-state (0.85) as verified positive episodes accumulate
 * - Tracks Shadow Benchmarking agreement between System 1 (Laya) and System 2 (QuadBrain)
 * - Immediate circuit breaker penalty: any divergence spikes threshold back to 0.99
 */

export class AdaptiveThresholdController {
  constructor(opts = {}) {
    this.baseMin = opts.baseMin || 0.85;   // Steady-state floor
    this.baseMax = opts.baseMax || 0.99;   // Cold-start ceiling
    this.decayRate = opts.decayRate || 0.01; // Exponential decay rate per verified episode
    this.minShadowEpisodes = opts.minShadowEpisodes || 50; // Required shadow runs before gate can activate
    this.minShadowAccuracy = opts.minShadowAccuracy || 0.90; // Required agreement rate

    this.verifiedEpisodes = 0;
    this.penaltyOffset = 0.0;
    this.shadowAgreements = 0;
    this.shadowTotal = 0;
    this.misrouteCount = 0;
  }

  /**
   * Record a shadow comparison between Laya prediction and QuadBrain ground-truth.
   * @param {boolean} agreed - Whether System 1 matched System 2
   */
  recordShadowComparison(agreed) {
    this.shadowTotal++;
    if (agreed) {
      this.shadowAgreements++;
    }
  }

  /**
   * Get current shadow benchmarking accuracy.
   */
  getShadowAccuracy() {
    return this.shadowTotal > 0 ? (this.shadowAgreements / this.shadowTotal) : 0.0;
  }

  /**
   * Check whether System 1 has graduated from Shadow Mode to Active Gating.
   */
  isGateQualified() {
    return this.shadowTotal >= this.minShadowEpisodes &&
           this.getShadowAccuracy() >= this.minShadowAccuracy;
  }

  /**
   * Calculate the current dynamic confidence threshold T.
   */
  getCurrentThreshold() {
    const experienceDecay = Math.exp(-this.decayRate * this.verifiedEpisodes);
    const dynamicThreshold = this.baseMin + (this.baseMax - this.baseMin) * experienceDecay;
    return Math.min(0.99, dynamicThreshold + this.penaltyOffset);
  }

  /**
   * Positive reinforcement: verified successful execution.
   */
  recordSuccess() {
    this.verifiedEpisodes++;
    // Gradually heal any existing penalty offset
    this.penaltyOffset = Math.max(0.0, this.penaltyOffset - 0.02);
  }

  /**
   * Circuit breaker trip: misroute or divergence detected.
   * Spikes threshold immediately back toward 0.99 to force System 2 deliberation.
   */
  recordMisroute() {
    this.misrouteCount++;
    this.penaltyOffset = Math.min(0.14, this.penaltyOffset + 0.10);
  }

  /**
   * Get telemetry status for monitoring and Command Bridge.
   */
  getStatus() {
    return {
      currentThreshold: Number(this.getCurrentThreshold().toFixed(4)),
      isQualified: this.isGateQualified(),
      shadowTotal: this.shadowTotal,
      shadowAgreements: this.shadowAgreements,
      shadowAccuracy: Number((this.getShadowAccuracy() * 100).toFixed(1)),
      verifiedEpisodes: this.verifiedEpisodes,
      penaltyOffset: Number(this.penaltyOffset.toFixed(4)),
      misrouteCount: this.misrouteCount
    };
  }
}

export const thresholdController = new AdaptiveThresholdController();
export default AdaptiveThresholdController;
