import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveWithinRoot } from './PathSafety.js';

const MAX_CARD_BYTES = 64 * 1024;
const CARD_NAME = /^[a-zA-Z0-9_-]{1,120}$/;
const valuesSchema = { type: 'array', minItems: 1, maxItems: 1000, items: { type: 'number' } };
const idsSchema = { type: 'array', maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 200 } };
export const APPROVED_ARBITERS = Object.freeze([Object.freeze({
    file: 'AnalystArbiter.js',
    name: 'AnalystArbiter',
    capability: 'numeric-analysis',
    sourceHash: 'ff95135cac7621bc0892aa0e8049504d77f6d77914f76eb444dfca0603ad3697',
    method: 'summarize',
    schema: Object.freeze({ values: valuesSchema }),
    invoke: (instance, args) => instance.summarize(args.values),
    evidence: 'computed_from_supplied_values'
}), Object.freeze({
    file: 'EvidenceOverlapArbiter.js',
    name: 'EvidenceOverlapArbiter',
    capability: 'evidence-id-overlap',
    sourceHash: '90867f545518399f77454b607c21819f5e70fd888014974002ed6bd643253b26',
    method: 'compare',
    schema: Object.freeze({ left: idsSchema, right: idsSchema }),
    invoke: (instance, args) => instance.compare(args),
    evidence: 'compared_supplied_ids_only'
})]);

export function approvedArbiter(value) {
    if (typeof value !== 'string') return null;
    const key = value.toLowerCase();
    return APPROVED_ARBITERS.find(arbiter => [arbiter.file, arbiter.name, arbiter.capability]
        .some(name => name.toLowerCase() === key)) || null;
}

export const REVIEWED_ARBITER_LIFECYCLE = Symbol('reviewed arbiter lifecycle');

export function resolveArbiterLifecycleSelector(tool, args) {
    if (!isArbiterLifecycleTool(tool) || !args || typeof args !== 'object' || Array.isArray(args)) return null;
    const keys = Object.keys(args);
    const key = keys[0];
    if (keys.length !== 1 || !(tool === 'load_arbiter' ? ['file', 'name', 'capability'] : ['name']).includes(key)) return null;
    return APPROVED_ARBITERS.find(arbiter => typeof args[key] === 'string'
        && arbiter[key].toLowerCase() === args[key].toLowerCase()) || null;
}

export function arbiterSourceHash(text) {
    return createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

export function isArbiterLifecycleTool(name) {
    return name === 'load_arbiter' || name === 'unload_arbiter';
}

async function cardDirectory(root) {
    const workspace = await fs.realpath(root);
    return resolveWithinRoot(workspace, await fs.realpath(path.join(workspace, 'docs', 'arbiters')), 'Arbiter card directory');
}

async function readCard(directory, filename) {
    const resolved = resolveWithinRoot(directory, await fs.realpath(path.join(directory, filename)), 'Arbiter card');
    const stat = await fs.stat(resolved);
    if (!stat.isFile() || stat.size > MAX_CARD_BYTES) throw new Error('Arbiter card is not a bounded regular file');
    const text = await fs.readFile(resolved, 'utf8');
    if (Buffer.byteLength(text) > MAX_CARD_BYTES) throw new Error('Arbiter card exceeded the size limit');
    const source = text.match(/^\s*- \*\*File\*\*:\s*`(arbiters\/[a-zA-Z0-9_-]+\.(?:js|cjs))`/m)?.[1] || null;
    const marker = text.split(/\r?\n/).find(line => line.includes('Fakes / Stubs Detected')) || '';
    const capabilityLine = text.split(/\r?\n/).find(line => line.includes('**Capabilities**:')) || '';
    const capabilities = [...capabilityLine.matchAll(/`([a-zA-Z0-9_-]+)`/g)].map(match => match[1].toLowerCase());
    const name = filename.slice(0, -3);
    const approvedCapability = approvedArbiter(name)?.capability || null;
    const displayText = approvedCapability ? text : text.replace(/(## How SOMA Uses This Arbiter\r?\n)[\s\S]*?(?=\r?\n## |$)/,
        '$1Catalog only. Not approved for on-demand activation. Use a trusted service or an authorized engineering goal.');
    return { name, source, text: displayText, capabilities, flagged: marker.includes('\u26a0'), marker, approvedCapability };
}

export async function inspectArbiterCard(root, name) {
    const key = typeof name === 'string' ? name.replace(/\.(?:js|cjs|md)$/i, '') : '';
    if (!CARD_NAME.test(key)) throw new Error('Provide a plain arbiter name, not a path');
    const directory = await cardDirectory(root);
    const files = (await fs.readdir(directory)).filter(file => file.endsWith('.md') && CARD_NAME.test(file.slice(0, -3)));
    const exact = files.find(file => file.toLowerCase() === `${key.toLowerCase()}.md`);
    if (exact) return readCard(directory, exact);
    const matches = files.filter(file => file.toLowerCase().includes(key.toLowerCase())).sort();
    if (matches.length !== 1) return { candidates: matches.slice(0, 8).map(file => file.slice(0, -3)) };
    return readCard(directory, matches[0]);
}

export async function scanArbiterCards(root) {
    const directory = await cardDirectory(root);
    const cards = [];
    const unreadable = [];
    for (const file of (await fs.readdir(directory)).sort()) {
        if (file === 'INDEX.md' || !file.endsWith('.md') || !CARD_NAME.test(file.slice(0, -3))) continue;
        try {
            const { text, ...card } = await readCard(directory, file);
            cards.push(card);
        } catch {
            unreadable.push(file);
        }
    }
    return { cards, unreadable };
}
