/**
 * AdaptiveThresholdController.cjs
 * 
 * CommonJS version of AdaptiveThresholdController.
 */

class AdaptiveThresholdController {
  constructor(opts = {}) {
    this.baseMin = opts.baseMin || 0.85;
    this.baseMax = opts.baseMax || 0.99;
    this.decayRate = opts.decayRate || 0.01;
    this.minShadowEpisodes = opts.minShadowEpisodes || 50;
    this.minShadowAccuracy = opts.minShadowAccuracy || 0.90;

    this.verifiedEpisodes = 0;
    this.penaltyOffset = 0.0;
    this.shadowAgreements = 0;
    this.shadowTotal = 0;
    this.misrouteCount = 0;
  }

  recordShadowComparison(agreed) {
    this.shadowTotal++;
    if (agreed) {
      this.shadowAgreements++;
    }
  }

  getShadowAccuracy() {
    return this.shadowTotal > 0 ? (this.shadowAgreements / this.shadowTotal) : 0.0;
  }

  isGateQualified() {
    return this.shadowTotal >= this.minShadowEpisodes &&
           this.getShadowAccuracy() >= this.minShadowAccuracy;
  }

  getCurrentThreshold() {
    const experienceDecay = Math.exp(-this.decayRate * this.verifiedEpisodes);
    const dynamicThreshold = this.baseMin + (this.baseMax - this.baseMin) * experienceDecay;
    return Math.min(0.99, dynamicThreshold + this.penaltyOffset);
  }

  recordSuccess() {
    this.verifiedEpisodes++;
    this.penaltyOffset = Math.max(0.0, this.penaltyOffset - 0.02);
  }

  recordMisroute() {
    this.misrouteCount++;
    this.penaltyOffset = Math.min(0.14, this.penaltyOffset + 0.10);
  }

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

const thresholdController = new AdaptiveThresholdController();

module.exports = { AdaptiveThresholdController, thresholdController };
module.exports.default = AdaptiveThresholdController;
