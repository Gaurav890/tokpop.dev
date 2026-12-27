import { expect, it } from 'vitest';
import { publicRelease, hash } from './decision-catalog';
import { select, resolutionInput } from '../packages/resolver/src';
import { baseline } from '../packages/decision-contracts/src/policy';
import { canonicalJson } from '../packages/decision-contracts/src/decision';
import vectors from '../packages/decision-contracts/fixtures/v1/decision-vectors.json';
it('exports aggregate uncertainty that reproduces the server ordering without revealing restricted parent identities', () => {
  const c = vectors.candidates.eligible,
    time = (n: number) =>
      Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['private-parent-' + i, n]));
  const entry = (name: string, n: number) => ({
    artifact: { ...c.artifact, name },
    artifact_id: name,
    availability: 'new',
    approval_expires_at: null,
    cells: [{ state: 'current', evidence: c.evidence, times: time(n) }],
    hard_denial: false,
    license: 'MIT',
  });
  const frame = resolutionInput.parse({
    scope: vectors.envelope.scope,
    profiles: [vectors.envelope.scope.profile],
    decision_id: 'decision',
    issued_at: vectors.envelope.issued_at,
    context_expires_at: null,
    mapped: true,
    context_ready: true,
    set_complete: true,
    policy: baseline,
    entries: [entry('z', 1), entry('a', 25)],
  });
  const { release, content_digest } = publicRelease(frame.entries, new Date(frame.issued_at));
  expect(canonicalJson(release)).not.toContain('private-parent');
  expect(hash(canonicalJson(release))).toBe(content_digest);
  expect(select(frame).receipt.selected_id).toBe('z');
  expect(select({ ...frame, entries: release.entries, timing: release.timing })).toEqual(select(frame));
});
