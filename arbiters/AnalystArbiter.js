export class AnalystArbiter {
  constructor({ name = 'AnalystArbiter' } = {}) {
    this.name = name;
    this.capabilities = ['numeric-analysis'];
    this.ready = false;
  }

  async initialize() {
    this.ready = true;
  }

  async shutdown() {
    this.ready = false;
  }

  summarize(values) {
    if (!this.ready) throw new Error('Analyst is not initialized');
    if (!Array.isArray(values) || values.length < 1 || values.length > 1000
      || Array.from(values).some(value => !Number.isFinite(value))) {
      throw new TypeError('Supply 1 to 1000 finite numbers');
    }
    const minimum = Math.min(...values);
    const maximum = Math.max(...values);
    const scale = Math.max(Math.abs(minimum), Math.abs(maximum));
    // Scaling before summation keeps finite extreme inputs from overflowing.
    const mean = scale ? (values.reduce((sum, value) => sum + value / scale, 0) / values.length) * scale : 0;
    return { count: values.length, minimum, maximum, mean };
  }

  async execute(task = {}) {
    try {
      return { success: true, data: this.summarize(task.context?.values), evidence: 'supplied_numeric_values' };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }
}

export default AnalystArbiter;
