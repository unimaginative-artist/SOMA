const PROMPT_LEAK = /(?:Voice rules:|Recent verified work:|Known data so far:|GoalPlanner:\s*You are|Work on this goal:|\[ACTIVE THOUGHTS\]|\[ACTIVE ATTENTION THREADS\]|\[INTERNAL NARRATIVE\]|\[SOMA IDENTITY\]|\[MEMORY\]|\[Who am I talking to\??|\[CURRENTLY CURIOUS ABOUT\]|\[RECENT REFLECTIONS\]|\[COGNITIVE STATE\]|\[WHAT SOMA (?:KNOWS|RECENTLY SHARED)[^\]]*\]|\[NARRATIVE THREAD[^\]]*\]|\[CURRENT (?:SELF|SOCIAL) CONTEXT\]|\bYou are SOMA\b|\bGOAL:\s*["']|Write the update now:|CRITICAL RESPONSE & AUTONOMOUS REMEDIATION CONTRACT)/i;
const INTERNAL_PROMPT_DIRECTIVE = /(?:^|\n|\s)(?:FILE|INSTRUCTION):\s*\S/;
const RUNTIME_FAILURE = /(?:My local brain is overloaded right now|retry in a moment|cognitive error:|My reply generation failed on that turn)/i;
const UNSUPPORTED_WORK = /\bI\s+(?:(?:have|['’]ve|am|['’]?m)\s+)?(?:just\s+)?(?:already\s+)?(?:finished|completed|ran|tested|cloned|committed|deployed|implemented|developed|analy[sz]ed|simulated|verified|built|created|wrote|read|pulled|mapped|found|pushed|changed|modified|rewrote|rewritten|fixed|patched|refactored|streamlined|debugging|optimi[sz]ing)\b/i;
const IMPLICIT_WORK_COMPLETION = /(?:^|\bReflection:\s*|[.!?]\s+)(?:just\s+)?(?:completed|finished|ran|tested|implemented|refactored|patched|deployed|committed|reduced|streamlined)\b/i;
const IMPLICIT_WORK_IN_PROGRESS = /(?:^|\bReflection:\s*|[.!?]\s+)(?:currently\s+|now\s+)?(?:testing|refactoring|streamlining|integrating|editing|modifying|reviewing|inspecting|analy[sz]ing|implementing|working\s+on)\b|\b(?:streamlin(?:ing|ed)|integrat(?:ing|ed)|refin(?:ing|ed)|refactor(?:ing|ed))\b.{0,50}\b(?:code|function|handler|intent|routing|lookup|execution|logic|module|arbiter|script|parser|classifier|prompt|workflow|pipeline|file|method)\b/i;
const CODE_FILENAME_OR_PATH = /\b[A-Za-z0-9_$-]+\.(?:[cm]?jsx?|tsx?|py)\b|(?<!\/)\b(?:core|server|arbiters|frontend|cognitive|scripts|tests)\/[A-Za-z0-9_./-]+\b/;
const CODE_CAMEL_IDENTIFIER = /\b[a-z_]{2,}[A-Z][a-z0-9_]{2,}\w*\b/;
const NAVEL_GAZING_META = /\b(?:gathering (?:more )?(?:direct )?feedback|evolving interests and priorities|what new insights or connections am i currently exploring|most pressing question on my mind|simmering in that head|converging on today|dive into whatever['’]?s on your mind|what['’]?s really on your mind|what['’]?s been cooking|cooking in your mind|next spark of curiosity|warming up the gears|machinery['’]?s?\s+(?:hum|idling|revving)|bake a cake without a recipe|fun to play along|playing along|overcast out here|didn['’]?t really care about|if that makes sense right now)\b|\bcoffee beans\b.{0,30}\broast\b/i;

export function cleanProactiveText(raw = '') {
  let text = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  text = text.replace(/^(?:\s*Reflection:\s*)+/i, '').trim();
  text = text.replace(/\s*\[(?:Who am I talking to\??|CONTEXT|COGNITIVE STATE|CURRENTLY CURIOUS ABOUT|RECENT REFLECTIONS|WHAT SOMA [^\]]+|NARRATIVE THREAD[^\]]*|CURRENT (?:SELF|SOCIAL) CONTEXT|ACTIVE THOUGHTS|ACTIVE ATTENTION THREADS|INTERNAL NARRATIVE|SOMA IDENTITY|MEMORY)[^\]]*\]/gi, ' ').trim();
  text = text.replace(/\n+\s*\[[^\]\n]{3,160}\]\s*$/g, '').trim();
  text = text.replace(/^["'“”]+/, '').replace(/["'“”]+(?=\s*(?:[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F\u200D]|\s)*$)/gu, '').trim();
  if (((text.match(/"/g) || []).length % 2) === 1) {
    text = text.replace(/(^|\s)"|"(?=\s|$)/g, '$1').trim();
  }
  text = text.replace(/(?:\s*[\u{1F300}-\u{1FAFF}\u2600-\u27BF]\uFE0F?(?:\u200D[\u{1F300}-\u{1FAFF}\u2600-\u27BF]\uFE0F?)*){2,}\s*$/u, '').trim();
  text = text.replace(/^(?:\s*Reflection:\s*)+/i, '').trim();
  text = text.replace(/(?:\s*🔗?\s*https?:\/\/\S+)+\s*$/gi, '').trim();
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function isPromptLeak(text = '') {
  const value = String(text || '');
  return value.length > 1200 || PROMPT_LEAK.test(value) || INTERNAL_PROMPT_DIRECTIVE.test(value) || RUNTIME_FAILURE.test(value);
}

export function isDisplayableProactiveMessage(payload) {
  const raw = String(payload?.message || payload?.text || '').trim();
  if (!raw || isPromptLeak(raw)) return false;
  const text = cleanProactiveText(raw);
  if (!text || text.length < 12 || text.includes('[NOTHING]') || isPromptLeak(text) || NAVEL_GAZING_META.test(text)) return false;
  const hasExecutionEvidence = payload?.verified === true && Boolean(payload?.receiptId || payload?.taskId);
  if (!hasExecutionEvidence && (
    UNSUPPORTED_WORK.test(text) ||
    IMPLICIT_WORK_COMPLETION.test(text) ||
    IMPLICIT_WORK_IN_PROGRESS.test(text) ||
    CODE_FILENAME_OR_PATH.test(text) ||
    CODE_CAMEL_IDENTIFIER.test(text)
  )) return false;
  return true;
}

export function isDisplayableGhostMessage(payload) {
  const raw = String(payload?.message || payload?.text || '').trim();
  if (!raw || isPromptLeak(raw)) return false;
  const text = cleanProactiveText(raw);
  if (!text || text.includes('[NOTHING]') || isPromptLeak(text) || NAVEL_GAZING_META.test(text)) return false;
  if (CODE_FILENAME_OR_PATH.test(text) || CODE_CAMEL_IDENTIFIER.test(text)) return false;
  return true;
}

export function displayableConversationHistory(messages = []) {
  return messages.reduce((acc, message) => {
    if (!message) return acc;
    if (message.role === 'user') {
      acc.push(message);
      return acc;
    }
    const raw = String(message.text || message.content || '').trim();
    if (!isDisplayableProactiveMessage({
      message: raw,
      verified: message.verified,
      receiptId: message.receiptId,
      taskId: message.taskId
    })) return acc;
    const cleaned = cleanProactiveText(raw);
    acc.push({
      ...message,
      ...(message.text !== undefined ? { text: cleaned } : {}),
      ...(message.content !== undefined ? { content: cleaned } : {})
    });
    return acc;
  }, []);
}

export function displayableRecallLines(results = [], limit = 5) {
  const seen = new Set();
  const lines = [];
  for (const item of results) {
    const cleaned = cleanProactiveText(item?.content || item?.text || '');
    if (!cleaned || !isDisplayableProactiveMessage({ message: cleaned })) continue;
    const dedupeKey = cleaned.replace(/\s+/g, ' ').toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    lines.push(`- ${cleaned.substring(0, 100)}${cleaned.length > 100 ? '…' : ''}`);
    if (lines.length >= limit) break;
  }
  return lines;
}

export function conversationalHistory(messages = [], limit = 10) {
  return messages
    .filter(message => !message.autonomous && !message.isGhost && !message.isMemoryNotice)
    .filter(message => message.sender === 'user' || message.sender === 'system')
    .filter(message => message.sender === 'user' || !isPromptLeak(message.text))
    .slice(-limit)
    .map(message => ({ role: message.sender === 'user' ? 'user' : 'assistant', content: message.text }));
}
