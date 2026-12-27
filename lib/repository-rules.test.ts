import { it, expect } from 'vitest';
import { effectiveRule, ruleFresh } from './repository-rules';
import { ServiceError } from './staged-api';
const appRule = {
  type: 'required_status_checks',
  parameters: {
    strict_required_status_checks_policy: true,
    required_status_checks: [{ context: 'Tokpop / admission', integration_id: 8 }],
  },
};
it('verifies an exact App source and strict base across pages while preserving unknown bypass visibility', async () => {
  const rules = await effectiveRule(
    {
      read: async (path) =>
        path.endsWith('=1') ? [...Array(99).fill({ type: 'creation' }), { type: 'pull_request' }] : [appRule],
    },
    'staging',
    '8',
  );
  expect(rules).toMatchObject({ status: 'verified', bypass: 'unknown' });
  expect(ruleFresh(new Date(0), 1800000)).toBe(true);
  expect(ruleFresh(new Date(0), 1800001)).toBe(false);
});
it('rejects a matching name from a different App, queue-only rules and partial rule inventories', async () => {
  for (const scenario of [
    [
      {
        ...appRule,
        parameters: {
          ...appRule.parameters,
          required_status_checks: [{ context: 'Tokpop / admission', integration_id: 9 }],
        },
      },
    ],
    [{ type: 'merge_queue' }],
    [],
  ]) {
    expect(
      (await effectiveRule({ read: async () => [{ type: 'pull_request' }, ...scenario] }, 'main', '8'))
        .status,
    ).toBe('unverified');
  }
  expect(
    (
      await effectiveRule(
        {
          read: async () => {
            throw new ServiceError(403, 'NO_RULE_VISIBILITY');
          },
        },
        'main',
        '8',
      )
    ).status,
  ).toBe('unknown');
});
