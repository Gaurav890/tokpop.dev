import { expect, it } from 'vitest';
import { valueUsage, rateCatalog, catalogDigest, type RateCatalog } from './rates';
import type { Usage } from '@tokpop/decision-contracts/meter';
const start = '2026-12-01T01:00:00.000Z',
  end = '2026-12-01T02:00:00.000Z';
const dims = { tier: null, channel: null, region: null, context_band: null };
const adapters = [
  ['claude', 1],
  ['codex', 1],
  ['codex', 2],
] as const;
function catalog(source: Usage['source'], adapter: number): RateCatalog {
  return {
    schema: 'rates.v1',
    revision: 'fixture-one',
    tenant: '77',
    basis: 'customer_estimate',
    currency: 'USD',
    source_reference: 'fixture-contract',
    cards: [
      {
        id: 'fixture-card',
        source,
        adapter,
        model: 'test-model',
        from: '2026-01-01T00:00:00Z',
        until: '2027-01-01T00:00:00Z',
        dimensions: dims,
        per_million: { uncached: '2', read: '0.50', write_5m: '2.50', write_1h: '4', output: '10' },
      },
    ],
  };
}
function events(source: Usage['source'], adapter: number): Usage[] {
  return [1, 2].map((n) => ({
    seq: n,
    rev: 1,
    supersedes: null,
    event: 'e' + n,
    kind: 'usage.final',
    attempt: n,
    segment: n,
    span: 's' + n,
    source,
    adapter,
    model: 'test-model',
    basis: 'api',
    rate_key: null,
    duration_ms: null,
    time_bucket_utc: start,
    coverage: 'complete',
    gap_codes: [],
    units: {
      uncached: n === 1 ? 100000 : 60000,
      read: 40000,
      write_5m: 0,
      write_1h: 0,
      output: n === 1 ? 20000 : 10000,
      reasoning_subset: 40,
    },
  }));
}
const windows = { s1: { from: start, until: end }, s2: { from: start, until: end } },
  opts = { tenant: '77', complete: true };
it.each(adapters)(
  'prices the R-42 two-attempt repair with exact decimals for %s adapter %s',
  (source, adapter) => {
    const c = catalog(source, adapter),
      e = events(source, adapter);
    const result = valueUsage(c, [...e, e[0]], windows, opts);
    expect(result.lines.map((l) => l.amount)).toEqual(['0.42', '0.24']);
    expect(result).toMatchObject({
      amount: '0.66',
      actual: null,
      coverage: 'complete',
      catalog_digest: catalogDigest(c),
    });
    const correction = { ...e[0], seq: 3, rev: 2, supersedes: 1, units: { ...e[0].units, output: 21000 } };
    expect(valueUsage(c, [correction, ...e], windows, opts).amount).toBe('0.67');
    expect(() =>
      valueUsage(c, [e[0], { ...e[0], units: { ...e[0].units, output: 170 } }], windows, opts),
    ).toThrow('EVENT_CONFLICT');
  },
);
it.each(adapters)(
  'withholds missing or shared billing basis and prices an explicit reference card separately on %s %s',
  (source, adapter) => {
    const c = catalog(source, adapter),
      e = events(source, adapter);
    for (const basis of ['unknown', 'subscription'] as const) {
      const rows = e.map((v) => ({ ...v, basis }));
      expect(valueUsage(c, rows, windows, opts)).toMatchObject({
        amount: null,
        known_amount: null,
        actual: null,
      });
      expect(valueUsage({ ...c, tenant: null, basis: 'standardized' }, rows, windows, opts)).toMatchObject({
        amount: '0.66',
        basis: 'standardized',
        actual: null,
      });
    }
    expect(valueUsage(c, e, {}, opts).amount).toBeNull();
    expect(
      valueUsage(
        c,
        [
          {
            ...e[0],
            coverage: 'partial',
            gap_codes: ['MISSING_COUNTER'],
            units: { ...e[0].units, write_5m: null, write_1h: null },
          },
          e[1],
        ],
        windows,
        opts,
      ),
    ).toMatchObject({ amount: null, known_amount: '0.66', coverage: 'partial' });
  },
);
it('never fills a missing region or a tariff transition with a nearby rate, and keeps fractional cache prices', () => {
  const c = catalog('claude', 1),
    e = events('claude', 1);
  const changed = { ...c.cards[0], id: 'regional', dimensions: { ...dims, region: 'eu' } };
  expect(valueUsage({ ...c, cards: [...c.cards, changed] }, e, windows, opts).amount).toBeNull();
  expect(
    valueUsage({ ...c, cards: [changed] }, e, windows, { ...opts, dimensions: { region: 'eu' } }).amount,
  ).toBe('0.66');
  expect(valueUsage({ ...c, cards: [{ ...c.cards[0], until: end }] }, e, windows, opts).amount).toBeNull();
  const row = {
    ...e[0],
    units: { uncached: 0, read: 0, write_5m: 1, write_1h: 2, output: 0, reasoning_subset: 0 },
  };
  expect(valueUsage(c, [row], windows, opts).amount).toBe('0.0000105');
  expect(
    valueUsage(c, [{ ...row, units: { ...row.units, write_5m: 0, write_1h: 0 } }], windows, opts).amount,
  ).toBe('0.00');
  expect(() => valueUsage(c, e, windows, { ...opts, tenant: '99' })).toThrow('RATE_SCOPE_MISMATCH');
  expect(rateCatalog.safeParse({ ...c, cards: [{ ...c.cards[0], adapter: 3 }] }).success).toBe(false);
});
