import { mkdtemp, writeFile, appendFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDedicatedSource } from './dedicated-readers.mjs';
let dir, file;
const session = 'private-session-id',
  model = 'private-provider-model';
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'usage-fixture-'));
  file = join(dir, 'selected');
  await writeFile(file, 'old ignored text\n');
});
afterEach(() => rm(dir, { recursive: true, force: true }));
const options = (protocol, extra = {}) => ({
  file,
  protocol,
  session,
  model,
  span: 'span1',
  attempt: 1,
  segment: 1,
  basis: 'subscription',
  catalog: [
    {
      model,
      alias: 'model-a',
      source: protocol === 'claude-session-v1' ? 'claude' : 'codex',
      adapter: protocol === 'app-server-v2' ? 2 : 1,
    },
  ],
  ...extra,
});
const claude = (id, usage = {}, extra = {}) => ({
  type: 'assistant',
  sessionId: session,
  message: {
    id,
    model,
    stop_reason: 'end_turn',
    usage: {
      input_tokens: 10,
      output_tokens: 3,
      cache_read_input_tokens: 5,
      cache_creation_input_tokens: 6,
      cache_creation: { ephemeral_5m_input_tokens: 2, ephemeral_1h_input_tokens: 4 },
      ...usage,
    },
    content: 'sensitive body',
  },
  ...extra,
});
async function replay(protocol, rows, extra = {}) {
  const handle = await openDedicatedSource(options(protocol, extra));
  await appendFile(file, rows.map((r) => JSON.stringify(r) + '\n').join(''));
  return handle.finish({ complete: true });
}
it('reads only new bytes, deduplicates sealed requests, retains retries and cache tiers, and drops source identities', async () => {
  const a = claude('private-message-1');
  const result = await replay('claude-session-v1', [a, a, claude('private-message-2')]);
  expect(result.coverage).toBe('complete');
  expect(result.events).toHaveLength(2);
  expect(result.known_cache_write_tokens).toBe(12);
  expect(result.events[0].units).toEqual({
    uncached: 10,
    read: 5,
    write_5m: 2,
    write_1h: 4,
    output: 3,
    reasoning_subset: null,
  });
  expect(result.events[0].rate_key).toBeNull();
  expect(result.events[0].basis).toBe('subscription');
  for (const value of [session, model, 'sensitive body', 'private-message', dir])
    expect(JSON.stringify(result)).not.toContain(value);
});
it('ignores pinned session metadata, including its cost summary, and flags unknown attachment types', async () => {
  const rows = [
    { type: 'atis-latch', atis: 'private' },
    { type: 'attachment', attachment: { type: 'date', text: 'private' } },
    { type: 'attachment', attachment: { type: 'session_context', text: 'private' } },
    { type: 'cost-state', totalCostUSD: 9999, modelUsage: { sensitive: true } },
    { type: 'api-request', request: 'private' },
    { type: 'api-request-shape', shape: 'private' },
    claude('sealed'),
  ];
  const complete = await replay('claude-session-v1', rows);
  expect(complete.coverage).toBe('complete');
  expect(complete.events).toHaveLength(1);
  expect(JSON.stringify(complete)).not.toMatch(/sensitive|private|9999/);
  const future = await replay('claude-session-v1', [...rows, { type: 'attachment', attachment: { type: 'new' } }]);
  expect(future.gap_codes).toContain('UNSUPPORTED_SOURCE');
  const retry = await replay('claude-session-v1', [...rows, { type: 'system', subtype: 'api_error', error: 'private' }]);
  expect(retry.gap_codes).toEqual(['MISSING_RANGE']);
  expect(retry.coverage).toBe('partial');
  const mixed = await replay('claude-session-v1', [...rows, { type: 'cost-state', sessionId: 'other' }]);
  expect(mixed.events).toEqual([]);
});
it('marks missing write tiers, children and plan limits partial and suppresses mixed sessions', async () => {
  const r = await replay('claude-session-v1', [
    claude('one', { cache_creation: undefined }),
    claude('child', {}, { isSidechain: true }),
    { type: 'rate_limit_event', sessionId: session },
  ]);
  expect(r.gap_codes).toEqual(['CHILD_OVERLAP', 'MISSING_COUNTER', 'MISSING_RANGE']);
  expect(r.events).toHaveLength(1);
  expect(r.known_cache_write_tokens).toBe(6);
  expect(r.events[0].units.write_1h).toBeNull();
  const mixed = await replay('claude-session-v1', [
    claude('one'),
    claude('other', {}, { sessionId: 'different' }),
  ]);
  expect(mixed.events).toEqual([]);
  expect(mixed.gap_codes).toContain('MIXED_SESSION');
});
it('does not add conflicting or truncated records or follow a symlink', async () => {
  const r = await replay('claude-session-v1', [claude('one'), claude('one', { input_tokens: 2 })]);
  expect(r.gap_codes).toContain('SOURCE_RESET');
  expect(r.events).toHaveLength(0);
  const handle = await openDedicatedSource(options('claude-session-v1'));
  await appendFile(file, '{"type":');
  expect((await handle.finish({ complete: true })).gap_codes).toContain('MISSING_RANGE');
  await expect(handle.finish()).rejects.toThrow('SOURCE_CLOSED');
  const link = join(dir, 'link');
  await symlink(file, link);
  await expect(openDedicatedSource(options('claude-session-v1', { file: link }))).rejects.toThrow();
});
const thread = { type: 'thread.started', thread_id: session },
  start = { type: 'turn.started' };
const completed = {
  type: 'turn.completed',
  usage: {
    input_tokens: 100,
    cached_input_tokens: 40,
    output_tokens: 20,
    reasoning_output_tokens: 3,
    cache_write_input_tokens: 0,
    total_tokens: 120,
  },
};
it('counts each dedicated turn once and preserves inclusive-cache and reasoning semantics', async () => {
  const r = await replay('exec-json-v1', [thread, start, completed, completed, start, completed]);
  expect(r.events).toHaveLength(2);
  expect(r.coverage).toBe('complete');
  expect(r.events[0].units).toMatchObject({ uncached: 60, read: 40, output: 20, reasoning_subset: 3 });
  const partial = await replay('exec-json-v1', [
    thread,
    start,
    { ...completed, usage: { ...completed.usage, cache_write_input_tokens: undefined } },
  ]);
  expect(partial.gap_codes).toContain('MISSING_COUNTER');
  const stop = await replay('exec-json-v1', [thread, start, { type: 'turn.failed' }]);
  expect(stop.coverage).toBe('partial');
});
const appRows = (input) => [
  { method: 'thread/started', params: { thread: { id: session } } },
  { method: 'turn/started', params: { threadId: session, turn: { id: 't1' } } },
  {
    method: 'thread/tokenUsage/updated',
    params: {
      threadId: session,
      turnId: 't1',
      tokenUsage: {
        total: {
          inputTokens: input,
          cachedInputTokens: 2,
          outputTokens: 4,
          reasoningOutputTokens: 1,
          cacheWriteInputTokens: 0,
        },
        last: { inputTokens: 999999 },
      },
    },
  },
  { method: 'turn/completed', params: { threadId: session, turn: { id: 't1', status: 'completed' } } },
];
it('subtracts only a bound cumulative start vector and handles missing starts and counter resets', async () => {
  const baseline = {
    uncached_input: 4,
    cache_read: 1,
    output: 2,
    cache_write_5m: 0,
    cache_write_1h: 0,
    reasoning: 0,
  };
  const r = await replay('app-server-v2', appRows(12), { baseline });
  expect(r.coverage).toBe('complete');
  expect(r.events[0].units).toMatchObject({ uncached: 6, read: 1, output: 2, reasoning_subset: 1 });
  expect((await replay('app-server-v2', appRows(12))).events).toHaveLength(0);
  const reset = await replay('app-server-v2', appRows(3), { baseline });
  expect(reset.gap_codes).toContain('SOURCE_RESET');
  expect(reset.events).toHaveLength(0);
});
it('keeps native service notices out of usage while preserving scoped warnings, child and foreign threads',async()=>{
  const baseline={uncached_input:0,cache_read:0,output:0,cache_write_5m:0,cache_write_1h:0,reasoning:0};
  const pre=['configWarning','remoteControl/status/changed','account/rateLimits/updated'].map(method=>({method,params:{}}));
  const input=appRows(12),status={method:'thread/status/changed',params:{threadId:session}};
  const clean=await replay('app-server-v2',[...pre,input[0],status,...input.slice(1)],{baseline});
  expect(clean.coverage).toBe('complete');
  const warning=await replay('app-server-v2',[...input,{method:'warning',params:{threadId:session,message:'private'}}],{baseline});
  expect(warning.gap_codes).toContain('UNSUPPORTED_SOURCE');expect(JSON.stringify(warning)).not.toContain('private');
  const foreign=await replay('app-server-v2',[...input,{method:'account/rateLimits/updated',params:{threadId:'other'}}],{baseline});
  expect(foreign.events).toHaveLength(0);
});
it('rejects unknown models, oversized scopes, replacement files and an incomplete start boundary', async () => {
  await expect(openDedicatedSource(options('exec-json-v1', { catalog: [] }))).rejects.toThrow(
    'UNSUPPORTED_SOURCE',
  );
  const handle = await openDedicatedSource(options('exec-json-v1'));
  await rm(file);
  await writeFile(file, 'unrelated');
  await expect(handle.finish()).rejects.toThrow('SOURCE_CHANGED');
  await expect(openDedicatedSource(options('exec-json-v1'))).rejects.toThrow('INCOMPLETE_START');
  await writeFile(file, '');
  const limited = await openDedicatedSource(options('exec-json-v1'));
  await appendFile(file, Buffer.alloc(4 * 1024 * 1024 + 1));
  await expect(limited.finish()).rejects.toThrow('OVERSIZE');
});

it('binds the App Server model, ignores unverified tier fields, and retains counted untiered writes', async () => {
  const baseline = {
    uncached_input: 0,
    cache_read: 0,
    output: 0,
    cache_write_5m: 0,
    cache_write_1h: 0,
    reasoning: 0,
  };
  const rows = appRows(12);
  rows[2].params.tokenUsage.total.cacheWriteInputTokens = 7;
  rows[2].params.tokenUsage.total.cacheWrite5mInputTokens = 7;
  const read = await replay('app-server-v2', rows, { baseline });
  expect(read.coverage).toBe('partial');
  expect(read.known_cache_write_tokens).toBe(7);
  expect(read.events[0].units.write_5m).toBeNull();
  rows[0].params.thread.model = 'different-model';
  expect((await replay('app-server-v2', rows, { baseline })).events).toEqual([]);
});
