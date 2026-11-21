import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatRuntimeAdapter } from '../core/ChatRuntimeAdapter.js';

test('chat transports preserve original intent while excluding unscoped legacy context', async () => {
    const calls = [];
    const adapter = new ChatRuntimeAdapter({
        system: { cognitiveRuntime: { run: async input => { calls.push(input); return { text: 'done', cognitiveTransaction: { id: 'tx-1', lane: 'agentic' } }; } } }
    });
    const result = await adapter.handle({ channel: 'discord', message: 'fix the failing test', prompt: '[context] fix the failing test', sessionId: 'discord:1', trustedActionAuthority: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].message, 'fix the failing test');
    // Personal continuity deliberately strips transport-supplied context that has
    // not passed the identity/source boundary; the human request stays intact.
    assert.equal(calls[0].prompt, 'fix the failing test');
    assert.equal(calls[0].options.sourceChannel, 'discord');
    assert.equal(calls[0].options.source, 'discord');
    assert.equal(calls[0].options.rawMessage, 'fix the failing test');
    assert.equal(result.adapter.lane, 'agentic');
});

test('web and voice ingress retain human provenance without relabeling explicit background utilities', async () => {
    const calls = [];
    const adapter = new ChatRuntimeAdapter({ system: { cognitiveRuntime: { run: async input => {
        calls.push(input); return { text: 'done' };
    } } } });
    await adapter.handle({ channel: 'web_chat', message: 'debug code', options: { conversationQualityManaged: true } });
    await adapter.handle({ channel: 'voice', message: 'debug code', options: { conversationQualityManaged: true } });
    await adapter.handle({ channel: 'web_chat', message: 'debug code', options: { source: 'studio-utility', origin: 'background', conversationQualityManaged: true } });
    assert.equal(calls[0].options.source, 'chat');
    assert.equal(calls[1].options.source, 'voice_chat');
    assert.equal(calls[2].options.source, 'studio-utility');
    assert.equal(calls[2].options.origin, 'background');
});

test('chat adapter refuses to silently fall back to a language model', async () => {
    const adapter = new ChatRuntimeAdapter({ system: { quadBrain: { reason: async () => 'wrapper response' } } });
    await assert.rejects(() => adapter.handle({ message: 'do work' }), /CognitiveRuntime is unavailable/);
});
