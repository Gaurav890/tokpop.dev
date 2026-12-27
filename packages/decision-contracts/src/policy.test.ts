import { expect, it } from 'vitest';
import { baseline, evaluatePolicy, intersect, weakens, type PolicyInput } from './policy';
import pins from '../../csv-evidence/fixtures/candidate-inputs.json';
const pin = pins.artifacts[1],
  hash = 'a'.repeat(64),
  now = Date.UTC(2026, 11, 26);
const { name, version, registry, integrity, closure } = pin;
const artifact = {
  name,
  version,
  registry,
  integrity,
  source: 'registry' as const,
  closure_digest: closure,
  peer_context: null,
  patch_digest: null,
};
const scope = {
  tenant: 'org',
  installation: 'i',
  generation: 1,
  repository: 'repo',
  target: 'main',
  importer: '.',
  base_oid: '3'.repeat(40),
  task: 'csv.parse@1',
  profile: 'p',
  constraints_digest: hash,
  policy_digest: hash,
  policy_rev: 1,
  actor: 'a',
};
const binding = {
  name,
  target: 'main',
  importer: '.',
  task: scope.task,
  profile: 'p',
  constraints_digest: hash,
};
const approval = {
  artifact,
  repository: 'repo',
  target: 'main',
  importer: '.',
  expires_at: new Date(now + 86300000).toISOString(),
};
const item: PolicyInput['items'][number] = {
  artifact,
  importer: '.',
  license: 'MIT',
  integrity: 'pass',
  mandatory: 'pass',
  security: 'pass',
  selection: null,
};
const input: PolicyInput = { scope, authority: 'pass', installation: 'pass', complete: true, items: [item] };
const policy = { ...baseline, approvals: [approval], bindings: [binding] };
it('retains hard reasons on incomplete evaluations and distinguishes a verified empty change', () => {
  const p = { ...policy, deny_names: [name], deny_licenses: ['MIT'] };
  const result = evaluatePolicy(
    p,
    { ...input, items: [{ ...item, integrity: 'fail', security: 'unknown' }] },
    now,
  );
  expect(result.result).toBe('incomplete');
  expect(result.reasons).toEqual(['DENIED_PACKAGE', 'INTEGRITY_FAILURE', 'DENIED_LICENSE', 'NEEDS_INPUT']);
  expect(evaluatePolicy(p, { ...input, items: [] }, now).result).toBe('verified_noop');
  expect(evaluatePolicy(p, { ...input, items: [], complete: false }, now).result).toBe('incomplete');
});
it('requires an exact fresh selection for mapped tasks and a scoped standing approval for other tasks', () => {
  expect(evaluatePolicy(policy, input, now).reasons).toEqual(['DECISION_REQUIRED']);
  expect(evaluatePolicy({ ...policy, bindings: [] }, input, now).reasons).toEqual(['STANDING_APPROVAL']);
  expect(
    evaluatePolicy({ ...policy, bindings: [] }, { ...input, scope: { ...scope, repository: 'other' } }, now)
      .result,
  ).toBe('review');
  const selection = {
    scope,
    artifact,
    action: 'select' as const,
    expires_at: approval.expires_at,
    evidence: 'current' as const,
    observed_at: new Date(now - 3600000).toISOString(),
    lower_bound: 0.95,
  };
  const use = (s: typeof item.selection) =>
    evaluatePolicy(policy, { ...input, items: [{ ...item, selection: s }] }, now);
  expect(use(selection).result).toBe('allow');
  expect(use({ ...selection, scope: { ...scope, generation: 2 } }).reasons).toContain('SELECTION_MISMATCH');
  expect(use({ ...selection, evidence: 'withdrawn' }).reasons).toContain('EVIDENCE_WITHDRAWN');
  expect(use({ ...selection, observed_at: new Date(now - 16 * 86400000).toISOString() }).reasons).toContain(
    'EVIDENCE_STALE',
  );
});
it('intersects active parent restrictions and rejects drafts that widen them', () => {
  const parent = { ...policy, registries: [registry], max_age_days: 5 };
  expect(() => intersect(parent, { ...baseline, registries: ['https://other.invalid/'] }, true)).toThrow(
    'PARENT_CONSTRAINT',
  );
  expect(intersect(parent, { ...baseline, registries: ['https://other.invalid/'] }).registries).toEqual([]);
  expect(intersect(parent, baseline).max_age_days).toBe(5);
  expect(() => intersect(parent, { ...baseline, bindings: [{ ...binding, task: 'other@1' }] }, true)).toThrow(
    'PARENT_BINDING',
  );
  expect(weakens(parent, baseline)).toBe(true);
  const shorter = { ...approval, expires_at: new Date(now + 1000).toISOString() };
  expect(intersect(parent, { ...baseline, approvals: [shorter] }, true).approvals).toEqual([shorter]);
});
