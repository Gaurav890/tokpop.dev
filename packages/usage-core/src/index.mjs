import { claudeFields, count } from './activity-v1.mjs';

const billable = ['uncached_input', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'output'];
const fields = [...billable, 'reasoning'];
const localId = (id) => typeof id === 'string' && id.length > 0 && id.length <= 256;
const zeroOrNull = (n) => (n === 0 ? 0 : null);
const finiteSum = (values) =>
  values.every((n) => count(n) !== null) ? count(values.reduce((a, b) => a + b, 0)) : null;

function cacheWrites(total, short, long) {
  if (short === undefined && long === undefined) return [zeroOrNull(total), zeroOrNull(total)];
  const a = count(short),
    b = count(long);
  return a !== null && b !== null && finiteSum([a, b]) === total ? [a, b] : [null, null];
}

/** Local projection only. A reader must separately establish the final request boundary. */
export function projectClaude(event, { final = false } = {}) {
  const m = event?.message,
    session = event?.sessionId ?? event?.session_id;
  if (
    event?.type !== 'assistant' ||
    !localId(session) ||
    !localId(m?.id) ||
    !m.usage ||
    event.isSidechain ||
    event.agentId ||
    event.error ||
    event.is_error ||
    event.isApiErrorMessage
  )
    return null;
  const raw = claudeFields(m.usage),
    writes = count(raw.cacheCreationInputTokens),
    tiers = m.usage.cache_creation;
  const [short, long] = cacheWrites(
    writes,
    tiers?.ephemeral_5m_input_tokens,
    tiers?.ephemeral_1h_input_tokens,
  );
  return {
    source: 'claude',
    session,
    event: m.id,
    model: localId(m.model) ? m.model : null,
    final: final || ['end_turn', 'tool_use', 'max_tokens', 'stop_sequence'].includes(m.stop_reason),
    write_total: writes,
    counters: {
      uncached_input: count(raw.inputTokens),
      cache_read: count(raw.cacheReadInputTokens),
      cache_write_5m: short,
      cache_write_1h: long,
      output: count(raw.outputTokens),
      reasoning: null,
    },
  };
}

export function projectCodex(record, { session, turn, model } = {}) {
  if (
    record?.type !== 'turn.completed' ||
    !localId(session) ||
    !localId(turn) ||
    !record.usage ||
    (record.thread_id !== undefined && record.thread_id !== session) ||
    (record.turn_id !== undefined && record.turn_id !== turn) ||
    (record.model !== undefined && model !== undefined && record.model !== model) ||
    record.error
  )
    return null;
  const u = record.usage,
    input = count(u.input_tokens),
    cached = count(u.cached_input_tokens),
    output = count(u.output_tokens);
  const writes = count(u.cache_write_input_tokens);
  const [short, long] = cacheWrites(writes, u.cache_write_5m_input_tokens, u.cache_write_1h_input_tokens);
  const reasoning = count(u.reasoning_output_tokens);
  const valid = input !== null && cached !== null && cached <= input;
  const badReasoning =
    u.reasoning_output_tokens != null && (reasoning === null || output === null || reasoning > output);
  const badTotal =
    u.total_tokens != null &&
    (count(u.total_tokens) === null || u.total_tokens !== finiteSum([input, output]));
  const counters = {
    uncached_input: valid ? input - cached : null,
    cache_read: cached,
    cache_write_5m: short,
    cache_write_1h: long,
    output,
    reasoning: badReasoning ? null : reasoning,
  };
  return {
    source: 'codex',
    session,
    event: turn,
    model: localId(record.model ?? model) ? (record.model ?? model) : null,
    final: true,
    invalid: badReasoning || badTotal,
    write_total: writes,
    counters,
  };
}

export function classifyCounters(sample) {
  if (!sample) return { coverage: 'unsupported', tokens: null };
  const c = sample.counters;
  const tokens = finiteSum([c.uncached_input, c.cache_read, sample.write_total, c.output]);
  const split = finiteSum([c.cache_write_5m, c.cache_write_1h]);
  const coverage =
    !sample.invalid &&
    sample.final &&
    sample.model &&
    tokens !== null &&
    split === sample.write_total &&
    (c.reasoning === null || (count(c.reasoning) !== null && c.reasoning <= c.output))
      ? 'complete'
      : 'partial';
  return { coverage, tokens };
}

/** Subtract verified cumulative vectors. Any reset invalidates the interval. */
export function delta(baseline, final) {
  if (!baseline || !final) return { counters: null, gap: 'MISSING_RANGE' };
  if (fields.some((k) => count(baseline[k]) !== null && count(final[k]) !== null && final[k] < baseline[k]))
    return { counters: null, gap: 'SOURCE_RESET' };
  const counters = Object.fromEntries(
    fields.map((k) => [
      k,
      count(baseline[k]) !== null && count(final[k]) !== null ? final[k] - baseline[k] : null,
    ]),
  );
  return { counters, gap: billable.some((k) => counters[k] === null) ? 'MISSING_COUNTER' : null };
}

/** An inconsistent sealed request never contributes a second observation. */
export function deduplicate(samples) {
  const events = new Map(),
    peaks = new Map(),
    conflict = new Set();
  for (const sample of samples) {
    if (!sample) continue;
    const key = JSON.stringify([sample.source, sample.session, sample.event]);
    const prior = peaks.get(key);
    if (prior && prior.model && sample.model && prior.model !== sample.model) conflict.add(key);
    const maximum = Object.fromEntries(
      fields.map((k) => [k, Math.max(prior?.counters[k] ?? -1, sample.counters[k] ?? -1)]),
    );
    peaks.set(key, { model: prior?.model ?? sample.model, counters: maximum });
    if (!sample.final) continue;
    const sealed = events.get(key);
    if (
      sealed &&
      (sealed.model !== sample.model ||
        sealed.invalid !== sample.invalid ||
        sealed.write_total !== sample.write_total ||
        fields.some((k) => sealed.counters[k] !== sample.counters[k]))
    )
      conflict.add(key);
    else events.set(key, sample);
  }
  for (const [key, event] of events)
    if (fields.some((k) => peaks.get(key).counters[k] > (event.counters[k] ?? -1))) conflict.add(key);
  return {
    events: [...events].filter(([key]) => !conflict.has(key)).map(([, sample]) => sample),
    conflicts: conflict.size,
  };
}

export function meterUnits(sample) {
  const c = sample.counters;
  return {
    uncached: c.uncached_input,
    read: c.cache_read,
    write_5m: c.cache_write_5m,
    write_1h: c.cache_write_1h,
    output: c.output,
    reasoning_subset: c.reasoning,
  };
}

/** Decimal rates per million units. Source, model, currency and billing basis must be explicit. */
export function valueAtRate(sample, card, billing) {
  if (
    classifyCounters(sample).coverage !== 'complete' ||
    billing !== 'api' ||
    card?.model !== sample.model ||
    card?.source !== sample.source ||
    !localId(card.revision) ||
    !/^[A-Z]{3}$/.test(card.currency)
  )
    return null;
  let total = 0n;
  for (const key of billable) {
    const cost = componentCharge(sample.counters[key], card.per_million?.[key]);
    if (cost === null) return null;
    total += cost;
  }
  const amount = decimalCharge(total);
  if (amount === null) return null;
  return { amount, currency: card.currency, basis: 'modeled', rate_revision: card.revision };
}

/** Integers in 10^-18 currency units, from a decimal rate per million. */
export function componentCharge(units, rate) {
  if (!Number.isSafeInteger(units) || units < 0) return null;
  if (units === 0) return 0n;
  if (typeof rate !== 'string' || !/^(0|[1-9]\d{0,11})(\.\d{1,12})?$/.test(rate)) return null;
  const [whole, fraction = ''] = rate.split('.');
  return BigInt(units) * BigInt(whole + fraction.padEnd(12, '0'));
}
export function decimalCharge(total) {
  const digits = total.toString().padStart(19, '0');
  if (digits.length - 18 > 18) return null;
  return digits.slice(0, -18) + '.' + digits.slice(-18).replace(/0+$/, '').padEnd(2, '0');
}
