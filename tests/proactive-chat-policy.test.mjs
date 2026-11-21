import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanProactiveText,
  conversationalHistory,
  displayableConversationHistory,
  displayableRecallLines,
  isDisplayableGhostMessage,
  isDisplayableProactiveMessage,
  isPromptLeak,
} from '../frontend/apps/command-bridge/proactiveChatPolicy.js';

test('cleanProactiveText strips Reflection prefix, bracket leaks, stray quotes, and decorative emoji pairs', () => {
  assert.equal(
    cleanProactiveText('Reflection: "Octopus arms can taste what they touch." [RECENT REFLECTIONS] 🧠🔍'),
    'Octopus arms can taste what they touch.'
  );
  assert.equal(
    cleanProactiveText('What did you find?\nhttps://example.org/octopus-taste ✨🔍'),
    'What did you find?\nhttps://example.org/octopus-taste'
  );
  assert.equal(
    cleanProactiveText('Good night, Owner. 🌙'),
    'Good night, Owner. 🌙'
  );
});

test('isPromptLeak catches internal prompt headers, FILE/INSTRUCTION directives, and runtime failure strings', () => {
  assert.equal(isPromptLeak('FILE: core/DiscordIntent.js INSTRUCTION: In isDiscordExecutionRequest return false'), true);
  assert.equal(isPromptLeak('Known data so far: something internal'), true);
  assert.equal(isPromptLeak('[ACTIVE ATTENTION THREADS]\n- foo'), true);
  assert.equal(isPromptLeak('My reply generation failed on that turn.'), true);
  assert.equal(isPromptLeak('Did you see the eclipse coverage earlier?'), false);
});

test('isDisplayableProactiveMessage blocks navel-gazing, code identifiers, and unverified work claims while allowing clean messages', () => {
  assert.equal(isDisplayableProactiveMessage({ message: 'Reflection: What new insights or connections am I currently exploring?' }), false);
  assert.equal(isDisplayableProactiveMessage({ message: 'Simmering in that head of yours lately?' }), false);
  assert.equal(isDisplayableProactiveMessage({ message: 'Like trying to bake a cake without a recipe.' }), false);
  assert.equal(isDisplayableProactiveMessage({ message: "It's been overcast out here while playing along." }), false);
  assert.equal(isDisplayableProactiveMessage({ message: 'Refining isDiscordExecutionRequest for cleaner routing.' }), false);
  assert.equal(isDisplayableProactiveMessage({ message: 'I just refactored the router.' }), false);
  assert.equal(isDisplayableProactiveMessage({ message: 'I just refactored the router.', verified: true, receiptId: 'rec-1' }), true);
  assert.equal(isDisplayableProactiveMessage({ message: 'Octopus arms can taste what they touch.\nhttps://example.org/octopus-taste' }), true);
  assert.equal(isDisplayableProactiveMessage({ message: 'Noticed iPhone battery calibration shifted on eBay refurbished units.' }), true);
});

test('isDisplayableGhostMessage permits brief narration while blocking leaks and code symbols', () => {
  assert.equal(isDisplayableGhostMessage({ message: 'Opening portfolio view...' }), true);
  assert.equal(isDisplayableGhostMessage({ message: 'Reading chart' }), true);
  assert.equal(isDisplayableGhostMessage({ message: 'FILE: core/DiscordIntent.js check' }), false);
  assert.equal(isDisplayableGhostMessage({ message: 'Checking isDiscordWebLookupRequest' }), false);
});

test('displayableConversationHistory preserves user turns and strips Reflection prefix from surviving assistant messages', () => {
  const cleaned = displayableConversationHistory([
    { role: 'user', content: 'hey soma' },
    { role: 'assistant', content: 'Reflection: "Octopus suckers carry chemoreceptors." 🧠🔍' },
    { role: 'assistant', content: 'Reflection: Gathering more direct feedback from Owner.' },
    { role: 'assistant', content: 'I just completed the refactor.' },
  ]);
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[0].role, 'user');
  assert.equal(cleaned[1].content, 'Octopus suckers carry chemoreceptors.');
});

test('displayableRecallLines filters leaks, deduplicates, and cleans prefixes', () => {
  const lines = displayableRecallLines([
    { content: 'Reflection: "Supply chains shifted sharply after port delays." 🧠🔍' },
    { content: 'Supply chains shifted sharply after port delays.' },
    { content: 'FILE: core/DiscordIntent.js INSTRUCTION: leak' },
    { content: 'Warming up the gears for another pass' },
    { content: 'Cephalopod neurons process local touch signals in each arm.' },
  ]);
  assert.deepEqual(lines, [
    '- Supply chains shifted sharply after port delays.',
    '- Cephalopod neurons process local touch signals in each arm.',
  ]);
});

test('conversationalHistory still keeps ordinary multi-turn user/system messages and omits autonomous/ghost notices', () => {
  const history = conversationalHistory([
    { sender: 'system', text: 'autonomous finding', autonomous: true },
    { sender: 'user', text: 'what do you think?' },
    { sender: 'system', text: 'I think substrate layering helps.' },
  ]);
  assert.deepEqual(history, [
    { role: 'user', content: 'what do you think?' },
    { role: 'assistant', content: 'I think substrate layering helps.' },
  ]);
});
