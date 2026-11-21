import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import Rea from '../arbiters/ReverseEngineeringArbiter.js';

// Inspects already-fetched references. Does not install or run either project.
const root = path.resolve('workspace/vendor-references/table-vision');
const evidenceDir = path.resolve('data/knowledge/evidence/tabletop-vision');
const rea = new Rea({ evidenceDir, logger: { log() {}, warn() {} } });
const sources = [
    { project: 'TalkNet-ASD', url: 'https://github.com/TaoRuijie/TalkNet-ASD',
        files: ['LICENSE.md', 'model/talkNetModel.py', 'model/attentionLayer.py', 'requirement.txt'] },
    { project: 'CompreFace', url: 'https://github.com/exadel-inc/CompreFace',
        files: ['LICENSE', 'ui/src/app/core/face-recognition/face-recognition.service.ts'] }
];
const references = [];
for (const source of sources) {
    const cwd = path.join(root, source.project);
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', windowsHide: true }).trim();
    const files = [];
    for (const name of source.files) {
        const content = await fs.readFile(path.join(cwd, name));
        files.push({ path: name, bytes: content.length,
            sha256: createHash('sha256').update(content).digest('hex') });
    }
    references.push({ project: source.project, url: source.url, revision, files,
        inspection: 'direct_source_review', runtimeDependency: false });
}
const appTarget = path.join(root, 'CompreFace', 'ui', 'src', 'app', 'core', 'face-recognition');
const appResult = await rea.analyzeApplication({ targetPath: appTarget });
const receipt = {
    at: new Date().toISOString(), references,
    rea: { available: Boolean(rea.cliPath), success: appResult.success,
        target: appTarget, evidenceId: appResult.evidenceId || null,
        evidencePath: appResult.evidencePath || null, error: appResult.error || null,
        statistics: appResult.data?.normalized_result?.statistics || null,
        scope: 'CompreFace face-recognition frontend service; not the recognition model or its weights',
        limitations: [
            'REA import-reference-source returned unsupported_host on Windows: safe no-follow source opens unavailable.',
            'A broader CompreFace frontend analysis exceeded the 32 MB evidence cap and was not accepted.',
            'TalkNet Python architecture was inspected directly; no REA algorithm reconstruction is claimed.'
        ] },
    implementation: { ownership: 'Original SOMA orchestration, enrollment, local descriptors and correlation heuristic',
        thirdPartyRuntime: ['Installed OpenCV and its Haar face cascade', 'Installed NumPy',
            'Installed Whisper base model for optional local introduction transcription'],
        copiedTalkNetOrCompreFaceImplementation: false, trainedModelCreated: false,
        realRoomAccuracyMeasured: false, rawDevicesActivated: false }
};
await fs.mkdir(evidenceDir, { recursive: true });
const output = path.join(evidenceDir, 'source-audit.json');
await fs.writeFile(output, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(JSON.stringify({ output, rea: receipt.rea, revisions: references.map(({ project, revision }) => ({ project, revision })) }, null, 2));
if (!appResult.success) process.exitCode = 1;
