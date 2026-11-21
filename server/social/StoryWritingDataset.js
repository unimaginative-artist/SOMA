import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { digest, readEditorialJson as read, writeEditorialJson as write } from './StoryEditorialPolicy.js';

export const writingLabDir = root => path.join(root, 'SOMA/stories/writing-lab');
export function excludeWritingCandidate(root, { contentHash, operator, reason }) {
    if (!/^[a-f0-9]{64}$/.test(contentHash || '') || !operator || String(reason || '').length < 12) throw new Error('Candidate hash, editor and reason required');
    const file = path.join(writingLabDir(root), 'exclusions', `${contentHash}.json`);
    if (!fs.existsSync(file)) write(file, { contentHash, operator, reason, source: 'editorial_exclusion', at: new Date().toISOString() }, true);
    return read(file);
}
export function storySplit(storyGroup) {
    return parseInt(digest(storyGroup).slice(0, 8), 16) % 5 === 0 ? 'validation' : 'train';
}
const jsonFiles = dir => fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => read(path.join(dir, f))).filter(Boolean) : [];

export function captureWritingExamples(root, { storyGroup, holdout = false, assignment, plan, rounds, runId }) {
    if (typeof storyGroup !== 'string' || !storyGroup.trim()) throw new Error('A complete-story grouping key is required');
    const dir = writingLabDir(root), split = holdout ? 'holdout' : storySplit(storyGroup), ids = [];
    const groupFile = path.join(dir, 'story-groups', `${digest(storyGroup)}.json`), group = read(groupFile);
    if (group && (group.storyGroup !== storyGroup || group.split !== split)) throw new Error('A story cannot cross training and held-out partitions');
    if (!group) write(groupFile, { storyGroup, split }, true);
    const save = example => {
        const record = { schemaVersion: 1, id: randomUUID(), storyGroup, split, runId,
            labelStatus: 'awaiting_human_review', createdAt: new Date().toISOString(), ...example };
        write(path.join(dir, 'examples', `${record.id}.json`), record, true); ids.push(record.id);
    };
    for (const round of rounds) for (const scene of round.scenes) {
        save({ type: 'sft_scene', input: scene.prompt, output: JSON.stringify({ text: scene.text, summary: scene.summary }),
            candidateHash: round.candidate.contentHash, qualityPassed: round.review?.passed === true && scene.lengthPassed,
            provenance: { source: 'Aurora model output; no Codex prose replacement', plan, scene: scene.n,
                round: round.round, model: scene.model || 'unreported', provider: scene.provider || 'unreported' } });
    }
    const first = rounds[0];
    for (let i = 1; i < rounds.length; i++) {
        const previous = rounds[i - 1], revised = rounds[i];
        save({ type: 'sft_revision', input: JSON.stringify({ assignment, draft: previous.candidate.text,
            critique: previous.review || previous.failure }), output: revised.candidate.text,
            candidateHash: revised.candidate.contentHash, qualityPassed: revised.review?.passed === true,
            provenance: { previousHash: previous.candidate.contentHash, round: revised.round } });
        if (first.candidate.contentHash !== revised.candidate.contentHash) save({ type: 'dpo_preference',
            input: assignment, assignmentHash: digest(assignment), qualityPassed: revised.review?.passed === true,
            responses: [first, revised].map(r => ({ text: r.candidate.text, contentHash: r.candidate.contentHash,
                qualityPassed: r.review?.passed === true })), provenance: { sameAssignment: true, round: revised.round } });
    }
    return ids;
}

export function labelWritingExample(root, { id, operator, reason, accepted, preferredHash } = {}) {
    if (!/^[a-f0-9-]{36}$/.test(id || '') || !String(operator || '').trim() || String(reason || '').trim().length < 12
        || typeof accepted !== 'boolean') throw new Error('Example ID, human reviewer, explicit acceptance and reason required');
    const dir = writingLabDir(root), example = read(path.join(dir, 'examples', `${id}.json`));
    if (!example) throw new Error('Writing example not found');
    if (accepted) {
        if (example.type === 'dpo_preference') {
            if (!example.responses.some(r => r.contentHash === preferredHash && r.qualityPassed)) throw new Error('Preferred response must have passed its audits');
        } else if (!example.qualityPassed) throw new Error('Failed model outputs cannot become positive training examples');
    }
    const label = { id: randomUUID(), exampleId: id, exampleHash: digest(example), operator, reason,
        accepted, preferredHash, source: 'explicit_human_review', createdAt: new Date().toISOString() };
    write(path.join(dir, 'labels', `${label.id}.json`), label, true);
    return label;
}

export function exportWritingDataset(root, { split = 'train', baseModel, maxContextTokens = 8192 } = {}) {
    if (!['train', 'validation', 'holdout'].includes(split) || !String(baseModel || '').trim()) throw new Error('Choose a split and the exact intended trainable base model');
    if (/:cloud$|-cloud$/.test(baseModel)) throw new Error('A hosted cloud model name is not a trainable local base checkpoint');
    if (!Number.isSafeInteger(maxContextTokens) || maxContextTokens < 1024 || maxContextTokens > 131072) throw new Error('Choose a bounded training context window');
    const dir = writingLabDir(root), examples = jsonFiles(path.join(dir, 'examples'));
    const labels = jsonFiles(path.join(dir, 'labels')).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const latest = new Map(labels.map(l => [l.exampleId, l]));
    const sft = [], dpo = [], groups = new Set(), included = [], overContext = [];
    for (const e of examples) {
        const label = latest.get(e.id);
        const group = read(path.join(dir, 'story-groups', `${digest(e.storyGroup)}.json`));
        if (e.split !== split || group?.split !== split || !label?.accepted || label.source !== 'explicit_human_review' || label.exampleHash !== digest(e)) continue;
        const preferred = e.type === 'dpo_preference' ? label.preferredHash : e.candidateHash;
        if (read(path.join(dir, 'exclusions', `${preferred}.json`))) continue;
        const longestOutput = e.responses ? Math.max(...e.responses.map(r => r.text.length)) : e.output.length;
        if (Math.ceil((e.input.length + longestOutput) / 3) + 200 > maxContextTokens) { overContext.push(e.id); continue; }
        if (e.type === 'dpo_preference') {
            const chosen = e.responses.find(r => r.contentHash === label.preferredHash && r.qualityPassed);
            const rejected = e.responses.find(r => r.contentHash !== label.preferredHash);
            if (!chosen || !rejected || e.assignmentHash !== digest(e.input)) continue;
            dpo.push({ prompt: e.input, chosen: chosen.text, rejected: rejected.text });
        } else if (e.qualityPassed) sft.push({ messages: [{ role: 'user', content: e.input }, { role: 'assistant', content: e.output }] });
        else continue;
        groups.add(e.storyGroup); included.push(e.id);
    }
    const output = path.join(dir, 'dataset-exports', randomUUID());
    fs.mkdirSync(output, { recursive: true });
    for (const [name, rows] of [['sft.jsonl', sft], ['dpo.jsonl', dpo]]) fs.writeFileSync(path.join(output, name), rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), { flag: 'wx' });
    const manifest = { split, baseModel, maxContextTokens, excludedOverContext: overContext, sftExamples: sft.length, preferencePairs: dpo.length,
        storyGroups: [...groups], includedExamples: included, trainingStarted: false,
        policy: 'Explicit human labels only; entire stories share one partition; holdout never included in train exports. Verify source permissions and held-out quality before any adapter promotion.' };
    write(path.join(output, 'manifest.json'), manifest, true);
    return { ...manifest, directory: output };
}

export function writingDatasetStatus(root) {
    const dir = writingLabDir(root), examples = jsonFiles(path.join(dir, 'examples')), labels = jsonFiles(path.join(dir, 'labels'));
    return { examples: examples.length, labels: labels.length, unlabelled: examples.filter(e => !labels.some(l => l.exampleId === e.id)).length,
        holdoutExamples: examples.filter(e => e.split === 'holdout').length, trainingStarted: false };
}
