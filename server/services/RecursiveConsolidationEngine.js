import fs from 'fs';
import path from 'path';
import { scheduleMedicalLivingLibraryRefresh } from '../research/MedicalLivingLibrary.js';

const ROOT = process.cwd();
const REFLECTIONS_DIR = path.join(ROOT, 'data', 'vault', 'reflections');
const THESES_DIR = path.join(ROOT, 'data', 'vault', 'theses');
const ARCHIVE_DIR = path.join(ROOT, 'data', 'vault', 'archive');
const LIVING_MANUSCRIPT_PATH = path.join(THESES_DIR, 'SignalAndNoiseMasterManuscript.md');
const BATCH_THRESHOLD = 5; // Consolidate whenever 5+ new notes accumulate

function ensureDirs() {
    fs.mkdirSync(REFLECTIONS_DIR, { recursive: true });
    fs.mkdirSync(THESES_DIR, { recursive: true });
    fs.mkdirSync(path.join(ARCHIVE_DIR, 'medical'), { recursive: true });
    fs.mkdirSync(path.join(ARCHIVE_DIR, 'sagas'), { recursive: true });
    fs.mkdirSync(path.join(ARCHIVE_DIR, 'general'), { recursive: true });
}

export class RecursiveConsolidationEngine {
    constructor({ refreshMedicalLibrary = scheduleMedicalLivingLibraryRefresh } = {}) {
        this.refreshMedicalLibrary = refreshMedicalLibrary;
        ensureDirs();
    }

    /**
     * Search SOMA's living theses and consolidated knowledge
     */
    searchLivingTheses(query) {
        if (!query) return [];
        const q = String(query).toLowerCase();
        const results = [];

        try {
            // The older single thesis contains unverified "verified" claims and
            // filename-only updates. Use the living papers built from source folios.
            const library = path.join(ROOT, 'data', 'medical-lab', 'living-papers');
            const index = JSON.parse(fs.readFileSync(path.join(library, 'index.json'), 'utf8'));
            const terms = q.split(/\W+/).filter(term => term.length > 2);
            const papers = (index.papers || []).filter(p =>
                terms.some(term => `${p.target} ${p.strand} ${p.id}`.toLowerCase().includes(term)));
            for (const paper of papers.slice(0, 4)) {
                const content = fs.readFileSync(path.join(ROOT, paper.path), 'utf8');
                results.push({
                    source: paper.path,
                    domain: 'Medical / Biology',
                    status: 'living_research_hypotheses',
                    snippet: content.slice(0, 1200).trim()
                });
            }

        } catch (err) {
            if (err.code !== 'ENOENT') console.error('[RecursiveConsolidation] Medical living-paper search error:', err.message);
        }

        try {

            if (fs.existsSync(LIVING_MANUSCRIPT_PATH)) {
                const sagas = fs.readFileSync(LIVING_MANUSCRIPT_PATH, 'utf8');
                if (sagas.toLowerCase().includes(q)) {
                    const sections = sagas.split('\n## ');
                    for (const sec of sections) {
                        if (sec.toLowerCase().includes(q)) {
                            results.push({
                                source: 'SignalAndNoiseMasterManuscript.md',
                                domain: 'Story / Worldbuilding',
                                snippet: sec.slice(0, 500).trim()
                            });
                        }
                    }
                }
            }
        } catch (err) {
            console.error('[RecursiveConsolidation] Story search error:', err.message);
        }

        return results;
    }

    /**
     * Search cold storage archive for primary research folios and source references
     */
    searchArchive(query, options = {}) {
        if (!query) return [];
        const { domain = 'all', limit = 5 } = options;
        const q = String(query).toLowerCase();
        const hits = [];

        const dirs = domain === 'medical'
            ? ['medical']
            : domain === 'sagas'
                ? ['sagas']
                : domain === 'general'
                    ? ['general']
                    : ['medical', 'sagas', 'general'];

        try {
            // Pass 1: Match by filename (very fast)
            for (const sub of dirs) {
                const fullDir = path.join(ARCHIVE_DIR, sub);
                if (!fs.existsSync(fullDir)) continue;
                const files = fs.readdirSync(fullDir);

                for (const f of files) {
                    if (f.toLowerCase().includes(q)) {
                        const fp = path.join(fullDir, f);
                        try {
                            const content = fs.readFileSync(fp, 'utf8');
                            hits.push({
                                filename: f,
                                domain: sub,
                                relativePath: path.relative(ROOT, fp).replace(/\\/g, '/'),
                                preview: content.slice(0, 400).replace(/\r?\n/g, ' ')
                            });
                            if (hits.length >= limit) return hits;
                        } catch {}
                    }
                }
            }

            // Pass 2: Match by content if fewer than limit found
            if (hits.length < limit) {
                for (const sub of dirs) {
                    const fullDir = path.join(ARCHIVE_DIR, sub);
                    if (!fs.existsSync(fullDir)) continue;
                    const files = fs.readdirSync(fullDir);

                    for (const f of files) {
                        const fp = path.join(fullDir, f);
                        try {
                            const content = fs.readFileSync(fp, 'utf8');
                            if (content.toLowerCase().includes(q) && !hits.some(h => h.filename === f)) {
                                hits.push({
                                    filename: f,
                                    domain: sub,
                                    relativePath: path.relative(ROOT, fp).replace(/\\/g, '/'),
                                    preview: content.slice(0, 400).replace(/\r?\n/g, ' ')
                                });
                                if (hits.length >= limit) return hits;
                            }
                        } catch {}
                    }
                }
            }
        } catch (err) {
            console.error('[RecursiveConsolidation] Archive search error:', err.message);
        }

        return hits;
    }

    /**
     * Scan active reflections folder for unprocessed notes
     */
    scanVault() {
        ensureDirs();
        const files = fs.readdirSync(REFLECTIONS_DIR).filter(f => f.endsWith('.md'));
        
        const medicalFiles = [];
        const storyFiles = [];
        const otherFiles = [];

        for (const f of files) {
            const fp = path.join(REFLECTIONS_DIR, f);
            try {
                const content = fs.readFileSync(fp, 'utf8');
                const lower = (f + '\n' + content).toLowerCase();
                
                if (lower.includes('medical') || lower.includes('medlab') || lower.includes('clinical') || lower.includes('pcsk9') || lower.includes('kras') || lower.includes('tp53') || lower.includes('ace2')) {
                    medicalFiles.push({ filename: f, path: fp, content });
                } else if (lower.includes('sagas') || lower.includes('story') || lower.includes('chapter') || lower.includes('character') || lower.includes('signal-noise')) {
                    storyFiles.push({ filename: f, path: fp, content });
                } else {
                    otherFiles.push({ filename: f, path: fp, content });
                }
            } catch {}
        }

        return { medicalFiles, storyFiles, otherFiles };
    }

    /**
     * Archive new medical notes; the scheduled library build updates living papers.
     */
    consolidateMedical(medicalFiles) {
        if (!medicalFiles.length) return null;

        console.log(`[RecursiveConsolidation] 🧬 Archiving ${medicalFiles.length} medical notes for living-paper synthesis...`);
        for (const item of medicalFiles) {
            // Move processed note to archive
            const dest = path.join(ARCHIVE_DIR, 'medical', item.filename);
            try {
                fs.renameSync(item.path, dest);
            } catch {
                try { fs.copyFileSync(item.path, dest); fs.unlinkSync(item.path); } catch {}
            }
        }

        return { archived: true, count: medicalFiles.length };
    }

    /**
     * Consolidate new story notes into the Master Manuscript and archive raw notes
     */
    consolidateStory(storyFiles) {
        if (!storyFiles.length) return null;

        console.log(`[RecursiveConsolidation] 📖 Polishing & Integrating ${storyFiles.length} story notes into Signal / Noise Manuscript...`);
        let manuscript = fs.existsSync(LIVING_MANUSCRIPT_PATH)
            ? fs.readFileSync(LIVING_MANUSCRIPT_PATH, 'utf8')
            : '# Signal / Noise — Master Manuscript\n\n';

        for (const item of storyFiles) {
            const lines = item.content.split('\n');
            const titleLine = lines.find(l => l.startsWith('# ') || l.startsWith('title:')) || item.filename;
            const title = titleLine.replace(/^#\s*/, '').replace(/^title:\s*["']?/, '').replace(/["']?$/, '').trim();

            const body = item.content.replace(/^---[\s\S]*?---/, '').replace(/^#\s+[^\n]+\n/, '').trim();
            if (body.length > 50) {
                manuscript += `\n\n### Note Refinement: ${title}\n${body.slice(0, 1000)}\n\n---\n`;
            }

            // Move processed note to archive
            const dest = path.join(ARCHIVE_DIR, 'sagas', item.filename);
            try {
                fs.renameSync(item.path, dest);
            } catch {
                try { fs.copyFileSync(item.path, dest); fs.unlinkSync(item.path); } catch {}
            }
        }

        fs.writeFileSync(LIVING_MANUSCRIPT_PATH, manuscript, 'utf8');
        console.log(`[RecursiveConsolidation] ✅ Updated SignalAndNoiseMasterManuscript.md & archived ${storyFiles.length} notes.`);
        return { updated: true, count: storyFiles.length };
    }

    /**
     * Run full consolidation tick
     */
    runConsolidationCycle() {
        const { medicalFiles, storyFiles } = this.scanVault();
        const medResult = this.consolidateMedical(medicalFiles);
        const storyResult = this.consolidateStory(storyFiles);
        const timer = setTimeout(() => {
            Promise.resolve().then(() => this.refreshMedicalLibrary({ root: ROOT })).catch(error =>
                console.error('[RecursiveConsolidation] Medical living-paper refresh failed:', error.message));
        }, 60_000);
        timer.unref?.();
        return { medResult, storyResult };
    }
}

export default new RecursiveConsolidationEngine();
