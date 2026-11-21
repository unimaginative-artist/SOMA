import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from '@babel/parser';
import { inspectArbiterCard, arbiterSourceHash } from './ArbiterToolbelt.js';
import { resolveWithinRoot } from './PathSafety.js';

const MAX_SOURCE_BYTES = 256 * 1024;

export function isArbiterReviewQuestion(item) {
    return item?.type === 'arbiter_democking' || item?.type === 'arbiter_synthesis';
}

async function inspectSource(directory, card) {
    const absolute = resolveWithinRoot(directory,
        await fs.realpath(path.join(directory, path.basename(card.source))), 'Arbiter source');
    const handle = await fs.open(absolute, 'r');
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) throw new Error('Arbiter source is not a bounded regular file');
        const buffer = Buffer.alloc(stat.size + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
            const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
            if (!chunk.bytesRead) break;
            bytesRead += chunk.bytesRead;
        }
        if (bytesRead !== stat.size) throw new Error('Arbiter source size changed while reading');
        const source = buffer.subarray(0, bytesRead).toString('utf8');
        const result = { file: card.source, sourceHash: arbiterSourceHash(source), bytes: bytesRead,
            syntax: 'parsed', methods: [], sourceMarkers: [] };
        try {
            const ast = parse(source, { sourceType: 'unambiguous' });
            for (const entry of ast.program.body) {
                const node = entry.declaration || entry;
                if (node.type !== 'ClassDeclaration') continue;
                for (const method of node.body.body) {
                    if (method.type === 'ClassMethod' && method.kind !== 'constructor'
                        && !method.computed && method.key.type === 'Identifier') {
                        result.methods.push({ name: method.key.name, line: method.loc.start.line });
                    }
                }
            }
            result.methods = result.methods.slice(0, 80);
            result.sourceMarkers = ast.comments.filter(comment =>
                /\b(?:mock(?:ed)?|simulat(?:e|ed|ion)|stub|placeholder|not implemented)\b/i.test(comment.value))
                .slice(0, 12).map(comment => ({ line: comment.loc.start.line,
                    marker: comment.value.trim().split(/\r?\n/)[0].slice(0, 160) }));
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            result.syntax = 'parse_error';
            result.parseError = { line: error.loc?.line ?? null, reason: error.reasonCode || 'SyntaxError' };
        }
        return result;
    } finally {
        await handle.close();
    }
}

export async function reviewArbiterSource(root, item) {
    const base = { type: item?.type, verified: false, testsRun: false, runtimeVerified: false, repairApplied: false };
    const pair = item?.type === 'arbiter_synthesis';
    const names = pair ? item.arbiters : [item?.arbiter];
    if (!isArbiterReviewQuestion(item) || !Array.isArray(names) || names.length !== (pair ? 2 : 1)
        || names.some(name => typeof name !== 'string') || new Set(names).size !== names.length) {
        return { ...base, status: 'deferred', reason: 'invalid_review_target' };
    }
    try {
        const workspace = await fs.realpath(root);
        const cards = await Promise.all(names.map(name => inspectArbiterCard(workspace, name)));
        const shared = pair ? cards[0].capabilities?.find(cap => cards[1].capabilities?.includes(cap)) : null;
        if (cards.some((card, i) => !card.source || card.name !== names[i]) || (pair ? !shared : !cards[0].flagged)) {
            return { ...base, status: 'deferred', reason: 'catalog_no_longer_supports_review' };
        }
        const directory = resolveWithinRoot(workspace, await fs.realpath(path.join(workspace, 'arbiters')), 'Arbiter source directory');
        const sources = await Promise.all(cards.map(card => inspectSource(directory, card)));
        const rightMethods = new Set(sources[1]?.methods.map(method => method.name));
        return { ...base, status: 'source_inspected', evidence: 'bounded_static_source_read', sources,
            sharedDeclaredCapability: shared, sharedMethodNames: pair
                ? [...new Set(sources[0].methods.map(method => method.name).filter(name => rightMethods.has(name)))] : [],
            conclusion: sources.some(row => row.syntax === 'parse_error')
                ? 'Static parser reported an error; runtime behavior was not tested.'
                : 'Source was read and parsed; comments and method names do not establish behavior.' };
    } catch (error) {
        return { ...base, status: 'deferred', reason: 'source_review_unavailable', errorCode: error.code || null };
    }
}
