import './phase1-isolation.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SOMArbiterV2_QuadBrain } from '../arbiters/SOMArbiterV2_QuadBrain.js';
import { SOMArbiterV3 } from '../arbiters/SOMArbiterV3.js';
import toolRegistry from '../core/ToolRegistry.js';

test('public callBrain cannot read narrative, mood, life history, retrieval, or private provider settings', async () => {
  const brain = Object.create(SOMArbiterV3.prototype);
  for (const key of ['systemWeather', 'internalNarrative', 'limbicPolicy', 'lobeModels', 'ollamaModel', 'deepseekApiKey']) {
    Object.defineProperty(brain, key, { get() { throw new Error(`private field accessed: ${key}`); } });
  }
  brain._getRecentLifeBlock = brain._retrieveLobeContext = () => { throw new Error('private context accessed'); };
  brain._getAvailableOllamaModels = async () => ['public-fixture'];
  brain._isLobeModelTrusted = async () => true;
  let seen;
  brain._callOllama = async (...args) => { seen = args; return { text: 'Public reply' }; };
  const result = await brain.callBrain('LOGOS', 'Hello public.', {
    publicContextOnly: true, publicModel: 'public-fixture', systemPrompt: 'PUBLIC',
    systemContext: 'PRIVATE', history: [{ role: 'user', content: 'PRIVATE HISTORY' }],
    images: ['C:\\private.png'], localEndpoint: 'http://untrusted', tools: [{ name: 'read_file' }],
    maxTokens: 9999, forceMultiLobe: true, largeCouncil: true
  });
  assert.equal(result.text, 'Public reply');
  assert.equal(result.groundedFromRepo, false);
  assert.equal(seen[0], 'Hello public.');
  assert.equal(seen[3], 160);
  assert.equal(seen[4], 'PUBLIC');
  assert.deepEqual(seen[5], []);
  assert.deepEqual(seen[7], []);
  assert.equal(seen[10], null);
  assert.deepEqual(seen[11], []);
  assert.deepEqual(seen[12], { publicContextOnly: true });
});

test('unsolicited public Ollama tool calls are rejected before any registry dispatch', async t => {
  let executions = 0;
  t.mock.method(toolRegistry, 'execute', async () => { executions++; return 'PRIVATE'; });
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, json: async () => ({
    message: { content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: '.env' } } }] }
  }) }));
  const brain = Object.create(SOMArbiterV2_QuadBrain.prototype);
  brain.ollamaEndpoint = 'http://127.0.0.1:11434';
  await assert.rejects(brain._callOllama('hello', 'public-fixture', 0.5, 32, 'PUBLIC',
    [], null, [], null, 'human', null, [], { publicContextOnly: true }), error => error.code === 'PUBLIC_TOOL_CALL_BLOCKED');
  assert.equal(executions, 0);
});

test('public provider never leaks internal provider errors or returns model tool instructions', async () => {
  const brain = Object.create(SOMArbiterV2_QuadBrain.prototype);
  brain._getAvailableOllamaModels = async () => ['public-fixture'];
  brain._isLobeModelTrusted = async () => true;
  brain._callOllama = async () => { throw new Error('SECRET PROVIDER DETAILS'); };
  const result = await brain._callProviderCascade('hello', { publicContextOnly: true, publicModel: 'public-fixture' });
  assert.equal(result.errorCode, 'PUBLIC_INFERENCE_FAILED');
  assert.equal(JSON.stringify(result).includes('SECRET'), false);
  brain._callOllama = async () => ({ text: 'Executing.', toolCall: { tool: 'read_file' } });
  const blocked = await brain._callProviderCascade('hello', { publicContextOnly: true, publicModel: 'public-fixture' });
  assert.equal(blocked.errorCode, 'PUBLIC_TOOL_CALL_BLOCKED');
  assert.equal(blocked.text, '');
});
