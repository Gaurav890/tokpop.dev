import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  classifyCounters,
  meterUnits,
  delta,
  deduplicate,
  projectClaude,
  projectCodex,
  valueAtRate,
} from './index.mjs';
import { units } from '../../decision-contracts/src/meter/contracts';
import { dailyClaudeUsage, dailyCodexDelta, dailyCodexSample } from './activity-v1.mjs';

const make = (id, usage, more = {}) => ({
  type: 'assistant',
  sessionId: 'session-1',
  message: {
    id,
    model: 'local-model',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'private fixture text' }],
    usage,
    ...more,
  },
});
const usage = {
  input_tokens: 100000,
  cache_read_input_tokens: 40000,
  cache_creation_input_tokens: 0,
  output_tokens: 20000,
};
const card = {
  source: 'claude',
  model: 'local-model',
  revision: 'illustrative',
  currency: 'USD',
  per_million: {
    uncached_input: '2',
    cache_read: '0.5',
    cache_write_5m: '1.25',
    cache_write_1h: '2.50',
    output: '10',
  },
};
it('extracts finalized local counters, keeps retry requests distinct and values exact decimals', () => {
  const first = projectClaude(make('a', usage)),
    second = projectClaude(make('b', { ...usage, input_tokens: 60000, output_tokens: 10000 }));
  const draft = projectClaude(make('a', { ...usage, input_tokens: 8 }, { stop_reason: null }));
  const deduped = deduplicate([draft, first, first, second]);
  expect(JSON.stringify(deduped)).not.toContain('private fixture text');
  expect(deduped.events).toEqual([first, second]);
  expect(deduped.events.map(classifyCounters)).toEqual([
    { coverage: 'complete', tokens: 160000 },
    { coverage: 'complete', tokens: 110000 },
  ]);
  expect(deduped.events.map((e) => valueAtRate(e, card, 'api').amount)).toEqual(['0.42', '0.24']);
  expect(units.parse(meterUnits(first))).toEqual({
    uncached: 100000,
    read: 40000,
    write_5m: 0,
    write_1h: 0,
    output: 20000,
    reasoning_subset: null,
  });
  expect(
    deduplicate([projectClaude(make('a', { ...usage, input_tokens: 200000 }, { stop_reason: null })), first])
      .conflicts,
  ).toBe(1);
  expect(valueAtRate(first, card, 'subscription')).toBeNull();
  expect(valueAtRate(first, { ...card, model: 'other' }, 'api')).toBeNull();
  expect(deduplicate([first, { ...first, counters: { ...first.counters, output: 20001 } }])).toEqual({
    events: [],
    conflicts: 1,
  });
});
it('retains missing, true zero and unsplit cache writes without assigning unknown dollars', () => {
  const missing = projectClaude(make('p', { input_tokens: 9, output_tokens: 0 }));
  expect(missing.counters.cache_read).toBeNull();
  expect(classifyCounters(missing)).toEqual({ coverage: 'partial', tokens: null });
  expect(dailyClaudeUsage({ input_tokens: '9', output_tokens: 0 })).toMatchObject({
    inputTokens: 9,
    outputTokens: 0,
    cacheReadInputTokens: 0,
  });
  const partial = projectClaude(make('p', { ...usage, cache_creation_input_tokens: 7 }));
  expect(classifyCounters(partial)).toEqual({ coverage: 'partial', tokens: 160007 });
  expect(valueAtRate(partial, card, 'api')).toBeNull();
  const valid = projectClaude(
    make('p', {
      ...usage,
      cache_creation_input_tokens: 7,
      cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 2 },
    }),
  );
  expect(valueAtRate(valid, card, 'api').amount).toBe('0.42001125');
  expect(projectClaude({ ...make('child', usage), isSidechain: true })).toBeNull();
  expect(projectClaude({ type: 'unrecognized' })).toBeNull();
});
it('subtracts inclusive cache reads and keeps reasoning inside output under a dedicated turn binding', () => {
  const record = {
    type: 'turn.completed',
    usage: {
      input_tokens: 140000,
      cached_input_tokens: 40000,
      cache_write_input_tokens: 0,
      output_tokens: 20000,
      reasoning_output_tokens: 1000,
    },
  };
  const ctx = { session: 'thread', turn: '1', model: 'local-model' };
  const sample = projectCodex(record, ctx);
  expect(classifyCounters(sample)).toEqual({ coverage: 'complete', tokens: 160000 });
  expect(sample.counters).toMatchObject({
    uncached_input: 100000,
    cache_read: 40000,
    output: 20000,
    reasoning: 1000,
  });
  expect(projectCodex({ ...record, thread_id: 'another' }, ctx)).toBeNull();
  expect(projectCodex({ type: 'turn.started' }, ctx)).toBeNull();
  expect(
    classifyCounters(
      projectCodex({ ...record, usage: { ...record.usage, cache_write_input_tokens: undefined } }, ctx),
    ).coverage,
  ).toBe('partial');
  expect(
    classifyCounters(projectCodex({ ...record, usage: { ...record.usage, reasoning_output_tokens: 30000 } }, ctx))
      .coverage,
  ).toBe('partial');
  expect(delta(sample.counters, { ...sample.counters, output: 19000 }).gap).toBe('SOURCE_RESET');
  expect(delta(null, sample.counters).gap).toBe('MISSING_RANGE');
  expect(delta(sample.counters, { ...sample.counters, output: 20005 })).toMatchObject({
    counters: { output: 5, uncached_input: 0 },
    gap: null,
  });
  expect(dailyCodexDelta(100, 30, 25)).toBe(25);
  expect(dailyCodexSample(record)).toBeNull();
});
it('ships only the daily compatibility module in the collector and leaves the frozen million-token total intact', () => {
  const bytes = readFileSync(new URL('./activity-v1.mjs', import.meta.url));
  for (const target of ['cli', 'adapters'])
    expect(readFileSync(new URL('../../' + target + '/src/activity-v1.mjs', import.meta.url))).toEqual(bytes);
  const daily = JSON.parse(
    readFileSync(new URL('../../cli/test-fixtures/parity/daily.json', import.meta.url), 'utf8'),
  );
  const total = daily.daily
    .flatMap((d) => d.metrics)
    .filter((m) => m.name === 'tokens')
    .reduce((n, m) => n + m.value, 0);
  expect(total).toBe(1000000);
  const overlay = [
    projectClaude(make('a', usage)),
    projectClaude(make('b', { ...usage, input_tokens: 60000, output_tokens: 10000 })),
  ];
  expect(overlay.reduce((n, s) => n + classifyCounters(s).tokens, 0)).toBe(270000);
  expect(JSON.stringify(daily)).not.toMatch(/"run"|"attempt"|"amount"/);
});
