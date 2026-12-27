// Pure daily-activity compatibility functions. Copied into the standalone collector archive.
export const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
export const instant = (value) =>
  typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

export function claudeFields(usage, preferCamel = false) {
  const field = (snake, camel) =>
    preferCamel ? (usage?.[camel] ?? usage?.[snake]) : (usage?.[snake] ?? usage?.[camel]);
  return {
    inputTokens: field('input_tokens', 'inputTokens'),
    outputTokens: field('output_tokens', 'outputTokens'),
    cacheCreationInputTokens: field('cache_creation_input_tokens', 'cacheCreationInputTokens'),
    cacheReadInputTokens: field('cache_read_input_tokens', 'cacheReadInputTokens'),
  };
}

export function legacyCount(value) {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function dailyClaudeUsage(usage) {
  return Object.fromEntries(Object.entries(claudeFields(usage)).map(([key, value]) => [key, legacyCount(value)]));
}
export function usageTotal(usage) {
  return usage.inputTokens + usage.outputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens;
}
export function dailyClaudeMessage(event, context = {}) {
  if (!event || typeof event !== 'object') return null;
  const session = String(event.sessionId ?? event.session_id ?? context.sessionId ?? '');
  const raw = event.timestamp ?? event.created_at ?? event.createdAt ?? event.message?.timestamp;
  const timestamp = typeof raw === 'string' ? raw : Number.isFinite(raw) ? new Date(raw).toISOString() : '';
  const date = timestamp.slice(0, 10);
  if (!session || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const message = event.message;
  const id = String(message?.id ?? event.requestId ?? event.request_id ?? event.uuid ?? context.recordId ?? '');
  const sample =
    message?.usage && id
      ? {
          date,
          timestamp,
          model: typeof message.model === 'string' && message.model ? message.model : 'unknown',
          toolCalls: Array.isArray(message.content)
            ? message.content.filter((block) => block?.type === 'tool_use').length
            : 0,
          usage: dailyClaudeUsage(message.usage),
        }
      : null;
  return { session, date, key: session + ':' + id, sample };
}
export function preferDailyRevision(previous, candidate) {
  return (
    !previous ||
    candidate.timestamp > previous.timestamp ||
    (candidate.timestamp === previous.timestamp && usageTotal(candidate.usage) > usageTotal(previous.usage))
  );
}
export function dailyCodexSample(event) {
  if (event?.type !== 'event_msg' || event.payload?.type !== 'token_count' || !event.payload.info) return null;
  const info = event.payload.info;
  return {
    time: instant(event.timestamp),
    total: count(info.total_token_usage?.total_tokens),
    last: count(info.last_token_usage?.total_tokens),
  };
}
export function dailyCodexDelta(previous, total, last) {
  if (previous === null || total < previous) return last;
  return total - previous;
}
