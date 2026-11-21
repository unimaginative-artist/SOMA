/**
 * Transport-neutral ingress for human conversation. Web chat, Discord, voice,
 * and future robot interfaces may enrich context, but none may bypass the
 * authoritative CognitiveRuntime when deciding whether to speak or act.
 */
import { getConversationContext } from './ConversationContext.js';
import { conversationModel } from './ConversationVoice.js';
import { getLocalChatOllamaConfig } from './LocalChatOllamaSidecar.js';
import { guardConversationReply, privateConversationBoundary } from './ConversationReplyGuard.js';
import { sourceReadContext } from './ConversationEvidence.js';
import { randomUUID } from 'node:crypto';

// Only Discord ingress can supply this host-captured context, not a request-body field.
export const DISCORD_CHANNEL_CONTEXT = Symbol('Discord channel context');
export const DISCORD_OWNER_RESEARCH = Symbol('Discord private research excerpt');

export class ChatRuntimeAdapter {
    constructor({ system, logger = console } = {}) {
        this.system = system;
        this.logger = logger;
    }

    async handle({ channel = 'chat', message, prompt, sessionId, quickResponse = false, forceAgentic = false, trustedActionAuthority = false, options = {} } = {}) {
        const content = String(message || '').trim();
        if (!content) throw new TypeError('Chat message is required');
        if (!this.system?.cognitiveRuntime?.run) throw new Error('CognitiveRuntime is unavailable');

        const conversation = getConversationContext(this.system);
        const original = String(options.rawMessage || content);
        const sourceMessageId=options.sourceMessageId||randomUUID();
        const privacyReply = privateConversationBoundary(original, options.conversationActor);
        if (privacyReply) return { text: privacyReply, response: privacyReply,
            conversationQuality: { acceptable: true, issues: [] },
            adapter: { channel, transactionId: null, lane: 'conversation_privacy', conversation: { version: 'soma-conversation-v1', memoryStatus: 'private_context_excluded', memoryCount: 0, continuityTurns: 0, landmarks: 0, scoped: Boolean(options.conversationActor) } } };
        const prepared = await conversation.prepare({ channel, message: original, actor: options.conversationActor, history: options.history, skipRecall: options.conversationRecallManaged === true,
            conversationId: sessionId || `${channel}:private`, messageId: sourceMessageId });
        if (prepared.personal?.directReply && (prepared.personal.scope || prepared.personal.needsClarification || prepared.personal.status==='memory_unavailable')) {
            const text=conversation.personalContinuity.guardReply(prepared.personal,prepared.personal.directReply);
            conversation.personalContinuity.recordResponse(prepared.personal,text);
            return { text,response:text,adapter:{channel,lane:'personal_continuity',conversation:prepared.health},
                personalContinuity:{status:prepared.personal.status} };
        }
        const inferenceOptions = {
            ...options, sourceChannel: channel, quickResponse: quickResponse || options.quickResponse === true,
            source: options.source || ({ web_chat: 'chat', floating_chat: 'chat', mission_control: 'chat',
                aperture: 'chat', voice: 'voice_chat' }[channel] || channel),
            rawMessage: original,
            conversationVoice: prepared.health.version,
            history: prepared.history,
            // Provider paths consume different fields; both must carry the same identity/context.
            localPersona: [options.localPersona, prepared.context].filter(Boolean).join('\n\n'),
            systemPrompt: [options.systemPrompt, prepared.context].filter(Boolean).join('\n\n'),
            systemContext: [options.systemContext, prepared.context].filter(Boolean).join('\n\n'),
        };
        if (prepared.health.personalContinuity) {
            if(prepared.personal?.scope) inferenceOptions.conversationActor={...options.conversationActor,
                continuityUserId:prepared.personal.scope.userId,organizationId:prepared.personal.scope.organizationId,organizationVerified:true};
            // The legacy transport may have assembled unscoped/private recalled text.
            // Only the newly authorized context is supplied for governed conversation.
            const channelContext = channel === 'discord' ? options[DISCORD_CHANNEL_CONTEXT] : null;
            const research = channel === 'discord' ? options[DISCORD_OWNER_RESEARCH] : '';
            const scopedContext=[prepared.context,channelContext?.text,research,sourceReadContext(options.sourceReceipts)].filter(Boolean).join('\n');
            if (channelContext) prepared.health.channelHistoryCount = channelContext.count;
            inferenceOptions.localPersona=scopedContext;
            inferenceOptions.systemPrompt=scopedContext;
            inferenceOptions.systemContext=scopedContext;
            inferenceOptions.history=[];
            inferenceOptions.personalContinuity=true;
            inferenceOptions.skipGraphRetrieval=true;
        }
        if (quickResponse && options.localFirst !== false && !options.largeCouncil) {
            inferenceOptions.localFirst = true;
            inferenceOptions.localModel ||= conversationModel();
            inferenceOptions.localEndpoint ||= getLocalChatOllamaConfig().endpoint;
        }
        const runtimeInput = {
            message: content,
            // Rich transports may embed legacy recalled material in prompt as well as
            // systemPrompt. Current host-verified receipts already have their own channel;
            // host-constructed quality repair prompts are explicitly authorized via conversationRepair.
            prompt: prepared.health.personalContinuity && options.conversationRepair !== true ? content : prompt || content,
            sessionId: sessionId || `${channel}:anonymous`,
            quickResponse,
            forceAgentic,
            trustedActionAuthority,
            options: inferenceOptions
        };
        const guardPersonal=result=>{
            if(!prepared.personal) return result;
            if(!prepared.personal.scope) {
                const raw=String(result?.text||result?.response||'');
                if(/\b(?:I'll|I will|I've|I have) (?:remember|saved|stored)|\b(?:saved|stored) (?:that|it|this)\b/i.test(raw)) {
                    const text='I have not saved a personal memory. A resolved private identity and an available memory store are required.';
                    return {...result,text,response:text};
                }
                return result;
            }
            const text=conversation.personalContinuity.guardReply(prepared.personal,String(result?.text||result?.response||''));
            return {...result,text,response:text};
        };
        let result = guardPersonal(await this.system.cognitiveRuntime.run(runtimeInput));
        if (options.conversationQualityManaged !== true) {
            result = await guardConversationReply({ message: original, result, retry: async issues => guardPersonal(await this.system.cognitiveRuntime.run({
                ...runtimeInput, quickResponse: true, forceAgentic: false, trustedActionAuthority: false,
                prompt: `Respond to this message: ${JSON.stringify(original)}. The previous draft failed checks: ${issues.join(', ')}. Stay with the topic. Ideas and opinions are welcome; do not invent work, source contents or memories. Return only the reply.`,
                options: { ...inferenceOptions, temperature: 0.3, maxTokens: 384 }
            })) });
        }
        if (prepared.personal?.scope) {
            const text=conversation.personalContinuity.guardReply(prepared.personal,String(result?.text||result?.response||''));
            result={...result,text,response:text};
        }
        if (options.conversationRecordManaged !== true) {
            await conversation.record({ actor: options.conversationActor, channel, message: original,
                reply: result?.text || result?.response, accepted: result?.degraded !== true && !result?.error, personal: prepared.personal,
                conversationId: sessionId || `${channel}:private`, messageId: sourceMessageId });
        }
        return {
            ...result,
            ...(prepared.personal ? {
                preparedPersonal: prepared.personal,
                personalContinuity:{status:prepared.personal.status,
                    savedCount:prepared.personal.compilation?.saved.length||0,rejected:prepared.personal.compilation?.rejected||[]}
            } : {}),
            adapter: {
                channel,
                conversation: prepared.health,
                transactionId: result?.cognitiveTransaction?.id || null,
                lane: result?.cognitiveTransaction?.lane || null
            }
        };
    }
}

export default ChatRuntimeAdapter;
