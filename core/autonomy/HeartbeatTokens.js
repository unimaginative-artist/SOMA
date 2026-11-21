// ════════════════════════════════════════════════════════════════════════════
// HeartbeatTokens.js — SOMA / OpenClaw Proactive Heartbeat Primitives
// Reverse-engineered from OpenClaw (Clawdbot) auto-reply/heartbeat architecture.
// ════════════════════════════════════════════════════════════════════════════

export const HEARTBEAT_TOKEN = "HEARTBEAT_OK";
export const SILENT_REPLY_TOKEN = "NO_REPLY";

export const DEFAULT_HEARTBEAT_FILENAME = "HEARTBEAT.md";
export const DEFAULT_HEARTBEAT_EVERY_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_HEARTBEAT_ACK_MAX_CHARS = 300;

export const HEARTBEAT_PROMPT =
  "Read HEARTBEAT.md if it exists (workspace context). Follow it strictly. Do not infer or repeat old tasks from prior chats.\n\n" +
  "CRITICAL RESPONSE & AUTONOMOUS REMEDIATION CONTRACT:\n" +
  "1. If all checklist items are healthy, queues are functioning, or only normal runtime state ledgers are active, reply with ONLY the exact token: HEARTBEAT_OK\n" +
  "2. You have autonomous remediation authority. Take action quietly rather than narrating attempts:\n" +
  "     * [ACTION: DISPATCH_STEVE: <task description>] to assign investigation or tool fixes to Steve.\n" +
  "     * [ACTION: TRIGGER_STEVE_TICK] to immediately force Steve to process pending queued tasks.\n" +
  "     * [ACTION: AUTO_CHECKPOINT: <summary>] to create a safe git commit checkpoint for tracked code modifications.\n" +
  "     * [ACTION: MARIONETTE_RESTART: <reason>] to request a supervisor restart if an arbiter is degraded or frozen.\n" +
  "3. ACT FIRST, VERIFY OUTCOME, DO NOT PERFORM NARRATIVE BUSYWORK:\n" +
  "   - Normal runtime state updates (ledgers, q-learning weights) are NOT faults; do not commit or report them as drift.\n" +
  "   - BUSY with 1 queued task is normal transition; do not report as stalled unless it persists across multiple ticks.\n" +
  "   - If you trigger an action, do not announce it as a completed remediation until the outcome is observed.\n" +
  "   - Routine self-healing is logged internally; only report to user when a verified outcome is achieved or an unrecoverable blocker requires operator decision.";

export const EXEC_EVENT_PROMPT =
  "Background events are unverified observations until execution receipts establish their outcome. " +
  "Never invent a completed command, measurements, a simulation, or a repair. " +
  "Keep inspections and delegated repairs internal; only report verified results or a blocker requiring an operator decision.";

/**
 * Check if HEARTBEAT.md content is "effectively empty" - meaning it has no actionable tasks.
 * This allows skipping heartbeat LLM calls when no tasks are configured (0 token spend).
 *
 * A file is considered effectively empty if it contains only:
 * - Whitespace
 * - Comment lines (lines starting with # followed by space or end-of-line)
 * - Empty lines
 */
export function isHeartbeatContentEffectivelyEmpty(content) {
  if (content === undefined || content === null) return false;
  if (typeof content !== "string") return false;

  const lines = content.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip markdown header lines (# followed by space or EOL, ## etc)
    if (/^#+(\s|$)/.test(trimmed)) continue;
    // Found a non-empty, non-header line - there's actionable content
    return false;
  }
  return true;
}

export function resolveHeartbeatPrompt(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  return trimmed || HEARTBEAT_PROMPT;
}

function stripTokenAtEdges(raw, token = HEARTBEAT_TOKEN) {
  let text = raw.trim();
  if (!text) return { text: "", didStrip: false };
  if (!text.includes(token)) return { text, didStrip: false };

  let didStrip = false;
  let changed = true;
  while (changed) {
    changed = false;
    const next = text.trim();
    if (next.startsWith(token)) {
      text = next.slice(token.length).trimStart();
      didStrip = true;
      changed = true;
      continue;
    }
    if (next.endsWith(token)) {
      text = next.slice(0, Math.max(0, next.length - token.length)).trimEnd();
      didStrip = true;
      changed = true;
    }
  }

  const collapsed = text.replace(/\s+/g, " ").trim();
  return { text: collapsed, didStrip };
}

/**
 * Strips HEARTBEAT_OK from model replies and determines if the message should be suppressed.
 * Also cleans meta-commentary like "Not HEARTBEAT_OK" or "HEARTBEAT_OK is not the right reply".
 */
export function stripHeartbeatToken(raw, opts = {}) {
  if (!raw) return { shouldSkip: true, text: "", didStrip: false };
  let trimmed = raw.trim();
  if (!trimmed) return { shouldSkip: true, text: "", didStrip: false };

  // Strip meta-commentary openers about the token
  trimmed = trimmed
    .replace(/^not\s+heartbeat_ok[.:,\s-]*/i, '')
    .replace(/^heartbeat_ok\s+(?:is\s+not|isn['’]t|does\s+not\s+apply|is\s+inappropriate)[^.\n]*[.\n]\s*/i, '')
    .trim();

  if (!trimmed) return { shouldSkip: true, text: "", didStrip: true };

  const mode = opts.mode || "heartbeat";
  const maxAckChars = Math.max(
    0,
    typeof opts.maxAckChars === "number" && Number.isFinite(opts.maxAckChars)
      ? opts.maxAckChars
      : DEFAULT_HEARTBEAT_ACK_MAX_CHARS
  );

  // Normalize lightweight markup so **HEARTBEAT_OK** or `HEARTBEAT_OK` or <b>HEARTBEAT_OK</b> still strips
  const stripMarkup = (text) =>
    text
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/^[*`~_]+/, "")
      .replace(/[*`~_]+$/, "");

  const trimmedNormalized = stripMarkup(trimmed);
  const hasToken = trimmed.includes(HEARTBEAT_TOKEN) || trimmedNormalized.includes(HEARTBEAT_TOKEN);
  if (!hasToken) {
    return { shouldSkip: false, text: trimmed, didStrip: false };
  }

  const strippedOriginal = stripTokenAtEdges(trimmed, HEARTBEAT_TOKEN);
  const strippedNormalized = stripTokenAtEdges(trimmedNormalized, HEARTBEAT_TOKEN);
  const picked =
    strippedOriginal.didStrip && strippedOriginal.text ? strippedOriginal : strippedNormalized;

  if (!picked.didStrip) {
    return { shouldSkip: false, text: trimmed, didStrip: false };
  }

  if (!picked.text) {
    return { shouldSkip: true, text: "", didStrip: true };
  }

  const rest = picked.text.trim();
  if (mode === "heartbeat" && rest.length <= maxAckChars) {
    return { shouldSkip: true, text: "", didStrip: true };
  }

  return { shouldSkip: false, text: rest, didStrip: true };
}
