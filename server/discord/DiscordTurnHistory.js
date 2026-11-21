export async function captureDiscordTurnHistory(message, { client, botMention, limit = 20 } = {}) {
    try {
        const channel = message.channel?.messages?.fetch ? message.channel : await client?.channels?.fetch?.(message.channelId);
        if (!channel?.messages?.fetch) return { messages: [], status: 'unavailable', error: 'channel_history_unavailable' };
        // Fetch before this exact turn, not whichever message is newest when REST returns.
        const fetched = await channel.messages.fetch({ limit, ...(message.id ? { before: message.id } : {}) });
        const messages = [...fetched.values()].filter(item => item.id !== message.id)
            .sort((a, b) => (a.createdTimestamp || 0) - (b.createdTimestamp || 0))
            .slice(-limit).map(item => ({
                id: item.id,
                author: item.author?.username || 'user', authorId: item.author?.id,
                bot: Boolean(item.author?.bot),
                content: String(item.content || '').replace(botMention || /$^/, '').trim(),
                createdAt: item.createdTimestamp, isSelf: item.author?.id === client?.user?.id
            })).filter(item => item.content);
        return { messages, status: messages.length ? 'captured' : 'empty' };
    } catch (error) { return { messages: [], status: 'failed', error: error.code || error.name || 'history_fetch_failed' }; }
}
