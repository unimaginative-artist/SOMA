import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const SteveArbiter = require('../arbiters/SteveArbiter.cjs');

test('SteveArbiter - _getBrain finds SOMArbiterV2_TriBrain in orchestrator population', () => {
  const mockMessageBroker = { publish: () => {} };
  const mockTriBrain = {
    constructor: { name: 'SOMArbiterV2_TriBrain' },
    callLogos: async () => ({ response: 'mock-logos' })
  };

  const mockOrchestrator = {
    population: new Map([
      ['tribrain', mockTriBrain]
    ])
  };

  const steve = new SteveArbiter(mockMessageBroker, { orchestrator: mockOrchestrator });
  const brain = steve._getBrain();
  assert.equal(brain, mockTriBrain, 'Steve should locate SOMArbiterV2_TriBrain');
});

test('SteveArbiter - _askBrain calls SOMArbiterV2_TriBrain.reason with { query, context, mode }', async () => {
  const mockMessageBroker = { publish: () => {} };
  let calledWith = null;

  const mockTriBrain = {
    reason: async (params) => {
      calledWith = params;
      return { response: '{"response": "Grumpy answer", "actions": []}' };
    }
  };

  const steve = new SteveArbiter(mockMessageBroker, {});
  const res = await steve._askBrain(mockTriBrain, 'Test prompt', { temperature: 0.2 });

  assert.ok(calledWith, 'reason should be called');
  assert.equal(calledWith.query, 'Test prompt');
  assert.equal(calledWith.mode, 'deep');
  assert.equal(calledWith.context.temperature, 0.2);
});

test('SteveArbiter - processChat executes actions and closes the loop with executionLogs', async () => {
  const mockMessageBroker = { publish: () => {} };
  let callCount = 0;
  let receivedFollowUpPrompt = null;

  const mockBrain = {
    constructor: { name: 'SOMArbiterV2_TriBrain' },
    callLogos: async (prompt) => {
      callCount++;
      if (callCount === 1) {
        // Turn 1: Steve requests a shell action
        return {
          response: JSON.stringify({
            response: 'Fine, checking directory...',
            actions: ['node -e "console.log(\'STEVE_DIR_OUTPUT_12345\')\"'],
            toolCalls: [],
            updatedFiles: []
          })
        };
      } else {
        // Turn 2: Follow-up synthesis with real execution results
        receivedFollowUpPrompt = prompt;
        return {
          response: JSON.stringify({
            response: 'Here is what was found in the directory. Stop bugging me.',
            actions: [],
            toolCalls: [],
            updatedFiles: []
          })
        };
      }
    }
  };

  const steve = new SteveArbiter(mockMessageBroker, {});
  steve.quadBrain = mockBrain;

  const result = await steve.processChat('List the directory');
  assert.equal(callCount, 2, 'Should call brain twice: first for plan, second for feedback synthesis');
  assert.ok(receivedFollowUpPrompt.includes('STEVE_DIR_OUTPUT_12345'), 'Follow-up prompt must contain real shell stdout');
  assert.equal(result.response, 'Here is what was found in the directory. Stop bugging me.');
  assert.ok(Array.isArray(result.executionResults), 'Should attach executionResults');
  assert.ok(result.executionResults[0].includes('STEVE_DIR_OUTPUT_12345'));
});

test('SteveArbiter - processChat executes registered tools and feeds output back', async () => {
  const mockMessageBroker = { publish: () => {} };
  let callCount = 0;
  let followUpPrompt = null;

  const mockBrain = {
    constructor: { name: 'SOMArbiterV2_TriBrain' },
    callLogos: async (prompt) => {
      callCount++;
      if (callCount === 1) {
        return {
          response: JSON.stringify({
            response: 'Running calculation...',
            actions: [],
            toolCalls: [{ name: 'add_numbers', args: { a: 5, b: 7 } }],
            updatedFiles: []
          })
        };
      } else {
        followUpPrompt = prompt;
        return {
          response: JSON.stringify({
            response: 'The sum is 12.',
            actions: [],
            toolCalls: [],
            updatedFiles: []
          })
        };
      }
    }
  };

  const steve = new SteveArbiter(mockMessageBroker, {});
  steve.quadBrain = mockBrain;

  // Register a mock tool
  steve.toolRegistry.registerTool({
    name: 'add_numbers',
    description: 'Adds two numbers',
    parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
    handler: async (args) => args.a + args.b
  });

  const result = await steve.processChat('What is 5 + 7?');
  assert.equal(callCount, 2, 'Should execute tool and run follow-up synthesis');
  assert.ok(followUpPrompt.includes('[TOOL add_numbers]'), 'Follow-up prompt must include tool output');
  assert.equal(result.response, 'The sum is 12.');
});
