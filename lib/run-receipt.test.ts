import { expect, it } from 'vitest';
import { componentSpend, scopeSpend, safeCsv, summarizeUsage, type Charge } from './run-receipt';
import sample from '../packages/decision-contracts/fixtures/v1/meter-replay.json';
import { usage } from '../packages/decision-contracts/src/meter/contracts';
it('counts only the latest observation and distinguishes missing, explicit zero and reasoning already in output', () => {
  const e = usage.parse(sample.batches[0].events[0]);
  const zero = { ...e, rev: 2, supersedes: 1, seq: 2, units: { ...e.units, output: 0, reasoning_subset: 0 } };
  const s = summarizeUsage([e, zero]);
  expect(s.events).toBe(1);
  expect(s.revisions).toBe(2);
  expect(s.quantities.output.known).toBe('0');
  expect(summarizeUsage([]).quantities.output.known).toBeNull();
});
it('separates partial, disputed allocation, fractional currency, before-credit and run-wide amounts', () => {
  const base: Charge = {
    component: 'model',
    attempt: 1,
    amount: '0.00000000000001',
    basis: 'net',
    currency: 'USD',
    entire: true,
    binding: 'a',
    window: 'a',
    revision: 1,
  };
  const amounts = [
    base,
    { ...base, amount: '0.4', attempt: 2, binding: 'b' },
    { ...base, amount: '400', basis: 'before_credits' },
  ];
  expect(componentSpend(amounts, [1, 2], 'model', 'USD').total).toBe('0.40000000000001');
  expect(componentSpend(amounts, [1, 2, 3], 'model', 'USD').total).toBeNull();
  expect(componentSpend([...amounts, { ...base, attempt: null }], [1, 2], 'model', 'USD').known).toBeNull();
  expect(componentSpend(amounts, [1, 2], 'model', 'EUR').known).toBeNull();
  const original: Charge = { ...base, amount: '0.46' },
    repair: Charge = { ...base, attempt: 2, binding: 'b', amount: '0.20' };
  const ci: Charge = { ...base, attempt: null, component: 'dedicated_ci', binding: 'ci', amount: '0.06' };
  expect(scopeSpend([original, repair, ci], [1, 2], ['model', 'dedicated_ci'], 'USD', true)).toMatchObject({
    total: '0.72',
    known: '0.72',
  });
  expect(scopeSpend([repair, ci], [1, 2], ['model', 'dedicated_ci'], 'USD', true)).toMatchObject({
    total: null,
    known: '0.26',
    missing: ['model'],
  });
  expect(safeCsv([['=1+1', ' a"b', '\t=2', '+cmd']])).toBe('"\'=1+1"," a""b","\'\t=2","\'+cmd"\r\n');
});
