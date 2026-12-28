import { expect, it } from 'vitest';
import { deliveryOutcome } from './delivery';
const start = Date.UTC(2026, 0, 1),
  end = start + 14 * 86400000;
it('uses the provider terminal and integration times across the fourteen-day boundary', () => {
  expect(deliveryOutcome(start, end, 'pass', end)).toBe('verified');
  expect(deliveryOutcome(start, end + 1, 'pass', end)).toBe('unknown');
  expect(deliveryOutcome(start, end, 'pass', end + 1)).toBe('late');
  expect(deliveryOutcome(start, start - 1, 'fail', end)).toBe('unknown');
  expect(deliveryOutcome(start, end, 'pass', null)).toBe('awaiting_merge');
  expect(deliveryOutcome(start, end, 'neutral', end)).toBe('unknown');
});
