import { expect, it } from 'vitest';
import { amountText, amountUnits, normalizeStatement, statement } from './charge-import';
const row = { id: 'one', component: 'model', amount: '42.012345678901', scope: null, credit_for: null };
const frame = {
  schema: 'charge-window.v1',
  tenant: '77',
  provider: 'report_cents',
  account: 'finance_a',
  currency: 'USD',
  from: '2026-12-01T00:00:00Z',
  until: '2026-12-02T00:00:00Z',
  revision: 1,
  previous: null,
  basis: 'net',
  final: true,
  total: '40.012345678901',
  pages: [
    { cursor: null, next: 'page2', lines: [row] },
    { cursor: 'page2', next: null, lines: [{ ...row, id: 'credit', amount: '-2', credit_for: 'one' }] },
  ],
};
it('balances fractional cents and credits exactly across a complete page chain', () => {
  const parsed = statement.parse(frame);
  expect(normalizeStatement(parsed).total).toBe('0.40012345678901');
  expect(amountText(amountUnits('0'))).toBe('0');
  expect(() => normalizeStatement({ ...parsed, total: '40' })).toThrow('STATEMENT_IMBALANCE');
  expect(() => normalizeStatement({ ...parsed, currency: 'EUR' })).toThrow('INVALID_CHARGE_WINDOW');
  expect(() => normalizeStatement({ ...parsed, pages: parsed.pages.slice(0, 1) })).toThrow(
    'INCOMPLETE_CHARGE_PAGES',
  );
  expect(() =>
    normalizeStatement({ ...parsed, pages: [{ ...parsed.pages[0], cursor: 'missing' }, parsed.pages[1]] }),
  ).toThrow('INCOMPLETE_CHARGE_PAGES');
});
