/**
 * tests/discord-action-first-execution.test.mjs
 * 
 * Verifies the Action-First Discord policy:
 * 1. Natural operational authorizations trigger real execution, not conversational stalling.
 * 2. Conversational stalling phrases are rejected by the quality gate.
 * 3. Prior engineering proposals in conversation history are extracted to ground the task.
 * 4. Codebase write paths and local-first grounding directives are applied to synthesized goals.
 * 5. Brain-emitted [QUEUE_GOAL: ...] tags are parsed for immediate execution dispatch.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { isExplicitGoalAuthorization } from '../server/discord/DiscordTaskRouter.js';
import { isContextualFollowup } from '../server/discord/TypedGoalWorkflow.js';
import { InteractiveAgenticBridge } from '../core/InteractiveAgenticBridge.js';
import { evaluateDiscordReply } from '../server/discord/DiscordReplyQuality.js';
import { hasConversationContamination } from '../server/discord/DiscordConversationAdapter.js';

test('isExplicitGoalAuthorization detects direct action requests and followups', () => {
    assert.equal(isExplicitGoalAuthorization('can you make those edits'), true, 'can you make those edits');
    assert.equal(isExplicitGoalAuthorization('I mean you think you can make those edits?!'), true, 'I mean you think you can make those edits?!');
    assert.equal(isExplicitGoalAuthorization('Now that is good information armed with what you just said can you fix all of these issues!?'), true, 'armed with what you said fix issues');
    assert.equal(isExplicitGoalAuthorization('yes implement the foiur fixes make sure we dont nuter her I just dont need you to tell me shit i need you to act and do shit then we can maybe talk about it hahahha'), true, 'implement fixes act and do');
    assert.equal(isExplicitGoalAuthorization('she needs to just do the work and not speak about doing it thats all'), true, 'just do the work');
    assert.equal(isExplicitGoalAuthorization('can you fix the discord adapter'), true, 'can you fix adapter');
    
    // Casual chit-chat should NOT be authorized as a goal
    assert.equal(isExplicitGoalAuthorization('how was your day soma?'), false, 'casual chat');
    assert.equal(isExplicitGoalAuthorization('what do you think about AI in 2026?'), false, 'brainstorming question');
});

test('isContextualFollowup recognizes imperatives to apply changes or do the work', () => {
    assert.equal(isContextualFollowup('can you make those edits'), true);
    assert.equal(isContextualFollowup('implement the four fixes'), true);
    assert.equal(isContextualFollowup('just do the work'), true);
    assert.equal(isContextualFollowup('act and do it'), true);
    assert.equal(isContextualFollowup('make those changes'), true);
    assert.equal(isContextualFollowup('proceed'), true);
});

test('DiscordReplyQuality flags conversational stalling phrases', () => {
    const stallingReply = 'I can guide you through the process, but the actual edits would need to be made by you or someone with access to the codebase.';
    const evaluation = evaluateDiscordReply({ input: 'can you make those edits', reply: stallingReply });
    assert.equal(evaluation.acceptable, false, 'Stalling reply should not be acceptable');
    assert.ok(evaluation.issues.includes('conversational_stalling'), 'Should flag conversational_stalling');
    assert.equal(hasConversationContamination(stallingReply), true, 'Should be flagged as contaminated');

    const stallingPlan = 'Great! Let\'s implement those changes. Would you like me to make these changes now, or should we discuss further?';
    const evalPlan = evaluateDiscordReply({ input: 'fix it', reply: stallingPlan });
    assert.equal(evalPlan.acceptable, false);
    assert.ok(evalPlan.issues.includes('conversational_stalling'));

    const goodReply = 'I have started the refactor in a git worktree and will report the verified test outcome.';
    const evalGood = evaluateDiscordReply({ input: 'can you make those edits', reply: goodReply });
    assert.equal(evalGood.issues.includes('conversational_stalling'), false);
});

test('InteractiveAgenticBridge extracts prior engineering proposals to ground tasks', () => {
    const bridge = new InteractiveAgenticBridge();
    const historyWithAttachmentProposal = [
        { author: 'Owner', content: 'The image was just of my dog i just wanted to see if you could ingest it from discord', bot: false },
        { 
            author: 'SOMA', 
            content: 'The fix is upstream: pull attachments[0].url off the message event, download it, and hand it to whatever multimodal or captioning call you want to route to me. And no, I can\'t browse GitHub from here or confirm what\'s already in the repo without a read path — but if MAX can grep the adapter for attachment handling, that\'ll tell us in about a minute whether the gap is ingestion or inference.', 
            bot: true 
        }
    ];

    assert.equal(bridge.isDirective('can you make those edits', { runningHistory: historyWithAttachmentProposal }), true);
    
    const resolved = bridge.resolveTask('can you make those edits', { runningHistory: historyWithAttachmentProposal });
    assert.ok(resolved, 'Task should resolve');
    assert.equal(resolved.kind, 'engineering');
    assert.ok(resolved.description.includes('pull attachments[0].url'), 'Description should inherit prior context');

    const goal = bridge.createGoal(resolved, { isAdmin: true, author: 'Owner' });
    assert.ok(goal.description.includes('[ACTION FIRST DIRECTIVE]: Ground locally first'), 'Goal should enforce local recon first');
    assert.ok(goal.metadata.goalContract.allowedTools.includes('enter_worktree'), 'Should include enter_worktree');
    assert.ok(goal.metadata.goalContract.allowedTools.includes('todo_write'), 'Should include todo_write');
    assert.ok(goal.metadata.goalContract.allowedWritePaths.includes('core/**'), 'Admin engineering should include core/**');
    assert.ok(goal.metadata.goalContract.allowedWritePaths.includes('server/**'), 'Admin engineering should include server/**');
});

test('InteractiveAgenticBridge grounds direct authorization without prior proposal using recent context', () => {
    const bridge = new InteractiveAgenticBridge();
    const historyWithDiscussion = [
        { author: 'Owner', content: 'We need to fix the discord adapter and increase step budget governor', bot: false },
        { author: 'SOMA', content: 'Yes, the discord adapter and step budget governor are causing the issues.', bot: true }
    ];

    const resolved = bridge.resolveTask('Now that is good information armed with what you just said can you fix all of these issues!?', { runningHistory: historyWithDiscussion });
    assert.ok(resolved, 'Task should resolve');
    assert.ok(resolved.description.includes('[Context from conversation]'), 'Should enrich description with conversation context');
    assert.ok(resolved.description.includes('discord adapter'), 'Should capture discussion of discord adapter');
});
