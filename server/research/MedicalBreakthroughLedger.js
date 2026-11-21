/**
 * MedicalBreakthroughLedger.js
 * 
 * Persistent legacy ledger for cross-domain medical research candidates.
 * Older rows may use breakthrough language without independent validation.
 */

import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';

export class MedicalBreakthroughLedger {
  constructor(config = {}) {
    this.root = config.root || process.cwd();
    this.storagePath = config.storagePath || path.join(this.root, 'data', 'research', 'medical-breakthroughs.json');
    this._ensureStorage();
  }

  _ensureStorage() {
    try {
      const dir = path.dirname(this.storagePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(this.storagePath)) {
        fs.writeFileSync(this.storagePath, JSON.stringify({
          version: 1,
          totalBreakthroughs: 0,
          updatedAt: new Date().toISOString(),
          breakthroughs: []
        }, null, 2), 'utf8');
      }
    } catch (err) {
      console.error('[MedicalBreakthroughLedger] Storage init error:', err.message);
    }
  }

  getAll() {
    try {
      if (!fs.existsSync(this.storagePath)) return [];
      const data = JSON.parse(fs.readFileSync(this.storagePath, 'utf8'));
      return Array.isArray(data.breakthroughs) ? data.breakthroughs : [];
    } catch (err) {
      console.error('[MedicalBreakthroughLedger] Read error:', err.message);
      return [];
    }
  }

  recordBreakthrough(discovery) {
    try {
      this._ensureStorage();
      const raw = fs.readFileSync(this.storagePath, 'utf8');
      const data = JSON.parse(raw);

      const entry = {
        id: discovery.id || `bt_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        status: discovery.status || 'candidate_unvalidated',
        evidenceMethod: discovery.evidenceMethod || 'unrecorded',
        timestamp: discovery.timestamp || Date.now(),
        isoDate: new Date().toISOString(),
        entityA: discovery.entityA,
        entityB: discovery.entityB,
        bridgeMechanism: discovery.bridgeMechanism,
        relationA: discovery.relationA || 'UNVERIFIED_RELATION',
        relationB: discovery.relationB || 'UNVERIFIED_RELATION',
        domainA: discovery.domainA || 'Oncology',
        domainB: discovery.domainB || 'Metabolism',
        discoveryScore: Number.isFinite(discovery.discoveryScore) ? Number(discovery.discoveryScore.toFixed(3)) : null,
        noveltyScore: Number.isFinite(discovery.noveltyScore) ? Number(discovery.noveltyScore.toFixed(3)) : null,
        priorCooccurrences: discovery.priorCooccurrences ?? null,
        citations: Array.isArray(discovery.citations) ? discovery.citations : [],
        hypothesis: discovery.hypothesis || '',
        hypothesisGeneration: discovery.hypothesisGeneration || { status: 'unrecorded', scientificallyValidated: false },
        evidence: Array.isArray(discovery.evidence) ? discovery.evidence : [],
        priorResearch: Array.isArray(discovery.priorResearch) ? discovery.priorResearch : [],
        counterEvidence: discovery.counterEvidence || null,
        searchCoverage: discovery.searchCoverage || null,
        claimTracing: discovery.claimTracing || null,
        proposedExperiment: discovery.proposedExperiment || {
          modelSystem: 'In vitro cell culture',
          assay: 'Western blot / viability assay',
          falsificationCriteria: 'No statistically significant alteration in target phosphorylation'
        },
        graphNodeIds: discovery.graphNodeIds || []
      };

      entry.evidenceFingerprint = createHash('sha256').update(JSON.stringify({
        entities: [entry.entityA, entry.entityB].sort(), mechanism: entry.bridgeMechanism,
        evidence: entry.evidence, priorResearch: entry.priorResearch,
        counterEvidence: entry.counterEvidence, searchCoverage: entry.searchCoverage,
        synthesisStatus: entry.hypothesisGeneration.status,
        claimTracing: entry.claimTracing,
        citations: entry.citations, priorCooccurrences: entry.priorCooccurrences
      })).digest('hex');

      if (!Array.isArray(data.breakthroughs)) data.breakthroughs = [];
      
      const existing = data.breakthroughs.find(b => b.evidenceFingerprint === entry.evidenceFingerprint);
      if (existing) return existing;

      data.breakthroughs.unshift(entry);
      data.totalBreakthroughs = data.breakthroughs.length;
      data.updatedAt = new Date().toISOString();
      fs.writeFileSync(this.storagePath, JSON.stringify(data, null, 2), 'utf8');
      console.log(`[MedicalBreakthroughLedger] 🧬 Recorded ${entry.status}: [${entry.entityA}] ⟷ [${entry.bridgeMechanism}] ⟷ [${entry.entityB}]`);

      return entry;
    } catch (err) {
      console.error('[MedicalBreakthroughLedger] Save error:', err.message);
      return null;
    }
  }

  summary() {
    const all = this.getAll();
    return {
      total: all.length,
      candidateCount: all.filter(b => b.status !== 'validated').length,
      highNoveltyCount: all.filter(b => b.status === 'validated' && b.priorCooccurrences === 0).length,
      domainsCovered: [...new Set(all.flatMap(b => [b.domainA, b.domainB]))],
      latest: all[0] || null
    };
  }
}

export default new MedicalBreakthroughLedger();
