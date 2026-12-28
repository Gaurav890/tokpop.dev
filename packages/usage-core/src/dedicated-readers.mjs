import { createHmac, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { open, lstat } from 'node:fs/promises';
import { classifyCounters, deduplicate, delta, meterUnits, projectClaude, projectCodex } from './index.mjs';

const maxBytes = 4 * 1024 * 1024,
  maxLine = 256 * 1024,
  maxRecords = 10000;
const localId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 256;
const alias = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(v);
const knownProtocols = ['claude-session-v1', 'exec-json-v1', 'app-server-v2'];
const silentClaude = new Set([
  'user',
  'progress',
  'system',
  'summary',
  'last-prompt',
  'file-history-snapshot',
  'queue-operation',
  'atis-latch',
  'cost-state',
  'api-request-shape',
  'api-request',
]);
const silentExec = new Set(['item.started', 'item.updated', 'item.completed']);
const appServiceNotices = new Set(['configWarning', 'remoteControl/status/changed', 'account/rateLimits/updated']);
const silentApp = new Set(['thread/status/changed', 'thread/started', 'item/started', 'item/completed', 'item/agentMessage/delta']);
const sum = (a, b) =>
  Number.isSafeInteger(a) && Number.isSafeInteger(b) && Number.isSafeInteger(a + b) ? a + b : null;

function readEvents(lines, opts, complete, started, key, initialGaps = []) {
  const { protocol, session, model, modelAlias, basis, span, attempt, segment } = opts;
  const gaps = new Set(initialGaps),
    diagnostics = new Set(),
    samples = [],
    pending = new Set();
  let thread,
    activeTurn,
    previousTurn,
    ordinal = 0,
    baseline = opts.baseline ?? null,
    update,
    terminal = false;
  let baselineWrites = baseline ? sum(baseline.cache_write_5m, baseline.cache_write_1h) : null;
  let modelChanged = false;
  const threads = new Set(),
    latest = new Map();
  const problem = (gap, reason) => {
    gaps.add(gap);
    if (reason) diagnostics.add(reason);
  };
  const sample = (s) => {
    if (!s) {
      problem('MISSING_COUNTER');
      return;
    }
    if (s.model !== model || modelChanged) {
      problem('UNSUPPORTED_SOURCE', 'MODEL_CHANGE');
      return;
    }
    const prior = latest.get(s.event);
    if (prior && delta(prior, s.counters).gap === 'SOURCE_RESET')
      problem('SOURCE_RESET', 'CONFLICTING_SNAPSHOT');
    latest.set(s.event, s.counters);
    samples.push(s);
    if (s.final) pending.delete(s.event);
    else pending.add(s.event);
  };
  function appUsage(raw, turn) {
    const v = raw?.total;
    if (!v) return null;
    return projectCodex(
      {
        type: 'turn.completed',
        usage: {
          input_tokens: v.inputTokens,
          cached_input_tokens: v.cachedInputTokens,
          output_tokens: v.outputTokens,
          reasoning_output_tokens: v.reasoningOutputTokens,
          total_tokens: v.totalTokens,
          cache_write_input_tokens: v.cacheWriteInputTokens,
        },
      },
      { session, turn, model },
    );
  }
  function consumeClaude(e) {
    const remote = e.sessionId ?? e.session_id;
    if (remote !== undefined && remote !== session) {
      problem('MIXED_SESSION');
      return;
    }
    if (remote) threads.add(remote);
    if (e.isSidechain || e.agentId || e.parent_tool_use_id) {
      problem('CHILD_OVERLAP');
      return;
    }
    if (
      e.type === 'rate_limit_event' ||
      e.isApiErrorMessage ||
      e.error ||
      e.is_error ||
      (e.type === 'result' && e.subtype !== 'success')
    ) {
      problem('MISSING_RANGE', 'LIMIT_OR_INTERRUPTION');
      return;
    }
    if (e.type === 'attachment' && ['date', 'session_context'].includes(e.attachment?.type)) return;
    if (e.type === 'assistant') sample(projectClaude(e));
    else if (!silentClaude.has(e.type) && e.type !== 'result') problem('UNSUPPORTED_SOURCE');
  }
  function consumeExec(e) {
    if (e.type === 'thread.started') {
      if (thread || e.thread_id !== session) problem('MIXED_SESSION');
      else thread = session;
      return;
    }
    if (!thread || (e.thread_id && e.thread_id !== thread)) {
      problem('MIXED_SESSION');
      return;
    }
    if (e.agent_id || e.parent_thread_id || e.item?.type === 'collab_tool_call') {
      problem('CHILD_OVERLAP');
      return;
    }
    if (e.type === 'turn.started') {
      if (activeTurn) problem('OPEN_SPAN');
      ordinal++;
      activeTurn = e.turn_id ?? 'ordinal-' + ordinal;
      if (!localId(activeTurn)) {
        activeTurn = null;
        problem('MISSING_RANGE');
      }
    } else if (e.type === 'turn.completed') {
      const turn = activeTurn ?? previousTurn;
      if (!turn || (e.turn_id && e.turn_id !== turn)) {
        problem('MISSING_RANGE');
        return;
      }
      sample(projectCodex(e, { session, turn, model }));
      previousTurn = turn;
      activeTurn = null;
      terminal = true;
    } else if (e.type === 'turn.failed' || e.type === 'error') {
      problem('MISSING_RANGE', 'LIMIT_OR_INTERRUPTION');
      activeTurn = null;
    } else if (!silentExec.has(e.type)) problem('UNSUPPORTED_SOURCE');
  }
  function consumeApp(e) {
    const p = e.params ?? {};
    if (appServiceNotices.has(e.method) && !p.threadId && !p.thread && !p.turnId && !p.parentThreadId && !p.error) return;
    if (e.method === 'thread/started') {
      if (thread || p.thread?.id !== session) problem('MIXED_SESSION');
      else thread = session;
      if (p.thread?.parentThreadId || p.thread?.forkedFromId || p.thread?.source?.subAgent)
        problem('CHILD_OVERLAP');
      if (p.thread?.model && p.thread.model !== model) {
        modelChanged = true;
        problem('UNSUPPORTED_SOURCE', 'MODEL_CHANGE');
      }
      return;
    }
    if (e.method === 'model/rerouted') {
      modelChanged = true;
      problem('UNSUPPORTED_SOURCE', 'MODEL_CHANGE');
      return;
    }
    if (!thread || (p.threadId && p.threadId !== session)) {
      problem('MIXED_SESSION');
      return;
    }
    if (!p.threadId && ['thread/status/changed', 'turn/started', 'turn/completed', 'thread/tokenUsage/updated'].includes(e.method)) {
      problem('MIXED_SESSION');
      return;
    }
    if (p.item?.type === 'collabAgentToolCall' || p.parentThreadId) {
      problem('CHILD_OVERLAP');
      return;
    }
    if (e.method === 'turn/started') {
      if (activeTurn || !localId(p.turn?.id)) problem('OPEN_SPAN');
      activeTurn = p.turn?.id;
      update = null;
    } else if (e.method === 'thread/tokenUsage/updated') {
      if (!activeTurn || p.turnId !== activeTurn) {
        problem('MISSING_RANGE');
        return;
      }
      const fresh = appUsage(p.tokenUsage, activeTurn);
      if (!fresh || fresh.invalid) {
        update = null;
        problem('MISSING_COUNTER');
        return;
      }
      if (update && delta(update.counters, fresh.counters).gap === 'SOURCE_RESET') problem('SOURCE_RESET');
      update = fresh;
    } else if (e.method === 'turn/completed') {
      if (!activeTurn || p.turn?.id !== activeTurn || p.turn.status !== 'completed') {
        problem('MISSING_RANGE');
        activeTurn = null;
        baseline = null;
        baselineWrites = null;
        return;
      }
      const d = delta(baseline, update?.counters);
      if (d.gap) problem(d.gap);
      const writes =
        Number.isSafeInteger(update?.write_total) && Number.isSafeInteger(baselineWrites)
          ? update.write_total - baselineWrites
          : null;
      if (writes !== null && writes < 0) problem('SOURCE_RESET');
      else if (update && d.counters)
        sample({
          ...update,
          counters: d.counters,
          write_total: writes,
        });
      baselineWrites = update?.write_total ?? null;
      baseline = update?.counters ?? null;
      activeTurn = null;
      terminal = true;
    } else if (!silentApp.has(e.method)) problem('UNSUPPORTED_SOURCE');
  }
  for (const line of lines) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      problem('MISSING_RANGE', 'INVALID_RECORD');
      continue;
    }
    if (!e || typeof e !== 'object' || Array.isArray(e)) {
      problem('MISSING_RANGE');
      continue;
    }
    if (protocol === 'claude-session-v1') consumeClaude(e);
    else if (protocol === 'exec-json-v1') consumeExec(e);
    else consumeApp(e);
  }
  if (!complete || activeTurn || pending.size || (protocol === 'claude-session-v1' ? !threads.size : !terminal))
    problem('OPEN_SPAN');
  const unique = deduplicate(samples);
  if (unique.conflicts) problem('SOURCE_RESET', 'CONFLICTING_FINAL');
  const mixed = gaps.has('MIXED_SESSION');
  const localEvents = mixed ? [] : unique.events;
  if (!localEvents.length) problem('MISSING_RANGE');
  const bucket = new Date(started);
  const scopeGaps = [...gaps];
  const events = localEvents.map((s, i) => {
    const eventGaps = new Set(scopeGaps);
    if (classifyCounters(s).coverage !== 'complete') {
      eventGaps.add('MISSING_COUNTER');
      gaps.add('MISSING_COUNTER');
    }
    return {
      seq: i + 1,
      event: createHmac('sha256', key)
        .update(JSON.stringify([s.source, session, s.event]))
        .digest('hex'),
      rev: 1,
      supersedes: null,
      kind: 'usage.final',
      attempt,
      segment,
      span,
      source: s.source,
      adapter: protocol === 'app-server-v2' ? 2 : 1,
      model: modelAlias,
      basis,
      rate_key: null,
      duration_ms: null,
      time_bucket_utc: bucket.toISOString(),
      units: meterUnits(s),
      coverage: eventGaps.size ? 'partial' : 'complete',
      gap_codes: [...eventGaps].sort(),
    };
  });
  return {
    scope: 'dedicated_local',
    coverage: gaps.size ? 'partial' : 'complete',
    events,
    gap_codes: [...gaps].sort(),
    diagnostics: [...diagnostics].sort(),
    known_cache_write_tokens: localEvents.length
      ? localEvents.reduce((n, e) => sum(n, e.write_total), 0)
      : null,
  };
}

/** Open one explicitly selected file at the current cursor. The handle reads once, at the caller's stop boundary. */
export async function openDedicatedSource(options) {
  const { file, protocol, session, model, basis, span, attempt, segment, catalog } = options;
  const source = protocol === 'claude-session-v1' ? 'claude' : 'codex',
    adapter = protocol === 'app-server-v2' ? 2 : 1;
  const entry = catalog?.find((e) => e.source === source && e.adapter === adapter && e.model === model);
  if (
    !knownProtocols.includes(protocol) ||
    !localId(session) ||
    !localId(model) ||
    !entry ||
    !alias(entry.alias) ||
    !alias(span) ||
    !['api', 'subscription', 'unknown'].includes(basis) ||
    ![attempt, segment].every((n) => Number.isSafeInteger(n) && n > 0) ||
    typeof file !== 'string' ||
    !file
  )
    throw Error('UNSUPPORTED_SOURCE');
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let used = false;
  try {
    const initial = await fd.stat();
    if (!initial.isFile()) throw Error('DEDICATED_FILE_REQUIRED');
    const prior = options.boundary;
    const cursor = prior?.cursor ?? initial.size,
      started = prior?.started ?? Date.now(),
      key = options.aliasKey === undefined ? randomBytes(32) : Buffer.from(options.aliasKey);
    if (key.length !== 32) throw Error('INVALID_LOCAL_BINDING');
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > initial.size || !Number.isFinite(started) || started > Date.now() ||
        (prior && (prior.dev !== initial.dev || prior.ino !== initial.ino || prior.birth !== initial.birthtimeMs))) throw Error('SOURCE_CHANGED_OR_OVERSIZE');
    // A keyed boundary marker detects replacement or truncation between foreground commands.
    const tail = Buffer.alloc(Math.min(64, cursor));
    if (tail.length && (await fd.read(tail, 0, tail.length, cursor-tail.length)).bytesRead !== tail.length) throw Error('SOURCE_CHANGED_OR_OVERSIZE');
    const witness = createHmac('sha256',key).update(tail).digest('hex');
    if(prior && prior.witness !== witness) throw Error('SOURCE_CHANGED_OR_OVERSIZE');
    const boundary = {cursor,started,dev:initial.dev,ino:initial.ino,birth:initial.birthtimeMs,witness};
    if (cursor) {
      const last = Buffer.alloc(1);
      await fd.read(last, 0, 1, cursor - 1);
      if (last[0] !== 10) throw Error('INCOMPLETE_START_BOUNDARY');
    }
    const config = {
      protocol,
      session,
      model,
      basis,
      span,
      attempt,
      segment,
      modelAlias: entry.alias,
      baseline: options.baseline ? { ...options.baseline } : null,
    };
    return {
      boundary,
      async finish({ complete = false } = {}) {
        if (used) throw Error('SOURCE_CLOSED');
        used = true;
        try {
          const end = await fd.stat(),
            path = await lstat(file);
          if (
            !path.isFile() ||
            end.dev !== path.dev ||
            end.ino !== path.ino ||
            end.size < cursor ||
            end.size - cursor > maxBytes
          )
            throw Error('SOURCE_CHANGED_OR_OVERSIZE');
          const bytes = Buffer.alloc(end.size - cursor);
          let n = 0;
          while (n < bytes.length) {
            const r = await fd.read(bytes, n, bytes.length - n, cursor + n);
            if (!r.bytesRead) throw Error('SOURCE_CHANGED_OR_OVERSIZE');
            n += r.bytesRead;
          }
          const after = await fd.stat(),
            finalPath = await lstat(file);
          if (
            end.size !== after.size ||
            end.ctimeMs !== after.ctimeMs ||
            finalPath.ino !== end.ino ||
            finalPath.dev !== end.dev
          )
            throw Error('SOURCE_CHANGED_OR_OVERSIZE');
          let lines;
          try {
            lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\n');
          } catch {
            throw Error('INVALID_SOURCE_ENCODING');
          }
          if (lines.length > maxRecords + 1 || lines.some((l) => Buffer.byteLength(l) > maxLine))
            throw Error('OVERSIZE');
          const truncated = lines.at(-1) !== '';
          lines.pop();
          return readEvents(lines, config, complete, started, key, truncated ? ['MISSING_RANGE'] : []);
        } finally {
          await fd.close();
        }
      },
      async close() {
        if (!used) {
          used = true;
          await fd.close();
        }
      },
    };
  } catch (error) {
    await fd.close();
    throw error;
  }
}
