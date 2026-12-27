import { describe, expect, it } from 'vitest';
import { baseline } from '@tokpop/decision-contracts/policy';
import { canonicalJson } from '@tokpop/decision-contracts';
import vectors from '../../decision-contracts/fixtures/v1/decision-vectors.json';
import { select, replay, replayAdmission, pairedInterval, admit, resolutionInput, type Entry } from './index';
const { envelope, candidates } = vectors;
function row(c: typeof candidates.eligible, state = 'current') {
  return {
    artifact_id: c.artifact_id,
    artifact: c.artifact,
    availability: c.availability,
    approval_expires_at: c.approval_expires_at,
    license: 'MIT',
    hard_denial: false,
    cells: [{ evidence: c.evidence, state, times: {} }],
  };
}
const frame = {
  scope: envelope.scope,
  decision_id: envelope.decision_id,
  issued_at: envelope.issued_at,
  profiles: [envelope.scope.profile],
  policy: baseline,
  entries: [row(candidates.eligible), row(candidates.excluded)],
  set_complete: true,
  mapped: true,
  context_ready: true,
  context_expires_at: null,
};
describe('shared selection and admission', () => {
  it('selects or reuses the exact candidate and replays byte for byte independent of catalog order', () => {
    const result = select(frame);
    expect(result.receipt.selected_id).toBe(candidates.eligible.artifact_id);
    expect(
      result.receipt.candidates.find((c) => c.artifact_id === candidates.excluded.artifact_id)?.reasons,
    ).toEqual(['ID_COERCION', 'LOW_BOUND']);
    expect(replay(resolutionInput.parse({ ...frame, entries: frame.entries.toReversed() }), result)).toBe(
      true,
    );
    expect(
      select({
        ...frame,
        entries: [
          {
            ...row(candidates.eligible),
            availability: 'approved_direct',
            approval_expires_at: envelope.expires_at,
          },
        ],
      }).receipt.action,
    ).toBe('reuse');
  });
  it('requires every profile, current independent evidence and ordered hard rules', () => {
    expect(select({ ...frame, profiles: [...frame.profiles, 'other'] }).receipt.action).toBe('review');
    expect(select({ ...frame, entries: [row(candidates.excluded)] }).receipt.action).toBe('no_match');
    expect(
      select({ ...frame, entries: [row(candidates.excluded)], set_complete: false }).receipt.action,
    ).toBe('review');
    expect(select({ ...frame, entries: [row(candidates.eligible, 'withdrawn')] }).receipt.reasons).toEqual([
      'EVIDENCE_WITHDRAWN',
    ]);
    expect(select({ ...frame, issued_at: '2027-02-01T00:00:00Z' }).receipt.action).toBe('review');
    expect(select({ ...frame, policy: { ...baseline, deny_names: ['parser-a'] } }).receipt.action).toBe(
      'no_match',
    );
    expect(select({ ...frame, context_ready: false }).receipt.selected_id).toBeNull();
  });
  it('uses paired parents and makes an unresolved timing tie visible', () => {
    const sample = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['case' + i, 2]));
    expect(pairedInterval(sample, Object.fromEntries(Object.keys(sample).map((k) => [k, 7])))?.upper).toBe(
      -5,
    );
    expect(pairedInterval(sample, {})).toBeNull();
    const a = row(candidates.eligible);
    const b = { ...a, artifact_id: 'second', artifact: { ...a.artifact, name: 'another' } };
    expect(select({ ...frame, entries: [a, b] }).unresolved_tie).toBe(true);
  });
  it('binds exact artifact, head and releases and denies a substituted selection', () => {
    const scope = resolutionInput.parse(frame).scope,
      receipt = select(frame).receipt,
      artifact = receipt.candidates.find((c) => c.artifact_id === receipt.selected_id)!.artifact;
    const change = {
      schema: 'dependency.change.v1' as const,
      manager: 'npm-lock-v3' as const,
      importer: '.',
      name: artifact.name,
      kind: 'add' as const,
      before: null,
      after: { scope: 'dependencies' as const, specifier: '3.1.0', artifact },
    };
    const head = 'b'.repeat(40),
      facts = { license: 'MIT', integrity: 'pass', security: 'pass', mandatory: 'pass' } as const;
    const policy = {
      ...baseline,
      bindings: [
        {
          importer: '.',
          target: scope.target,
          name: artifact.name,
          task: scope.task,
          profile: scope.profile,
          constraints_digest: scope.constraints_digest,
        },
      ],
    };
    const input = {
      policy,
      scope,
      head_oid: head,
      diff: { status: 'complete' as const, changes: [change], issues: [] },
      authority: 'pass' as const,
      installation: 'pass' as const,
      now: Date.parse(envelope.issued_at),
      facts: { [canonicalJson(['.', artifact])]: facts },
      bindings: [{ receipt, head_oid: head, current_releases: ['r18'] }],
    };
    expect(admit(input).result).toBe('allow');
    expect(replayAdmission(input, admit(input))).toBe(true);
    expect(admit({ ...input, head_oid: 'c'.repeat(40) }).result).toBe('review');
    expect(admit({ ...input, bindings: [{ ...input.bindings[0], current_releases: [] }] }).result).toBe(
      'review',
    );
    const alt = (row(candidates.excluded) as Entry).artifact;
    expect(
      admit({
        ...input,
        policy: { ...policy, bindings: [{ ...policy.bindings[0], name: alt.name }] },
        facts: { [canonicalJson(['.', alt])]: facts },
        diff: {
          ...input.diff,
          changes: [{ ...change, name: alt.name, after: { ...change.after, artifact: alt } }],
        },
      }).reasons,
    ).toContain('SELECTION_MISMATCH');
    expect(admit({ ...input, diff: { status: 'complete', changes: [], issues: [] } }).result).toBe(
      'verified_noop',
    );
    expect(
      admit({ ...input, diff: { status: 'review', changes: [], issues: ['UNCLASSIFIED_LOCK_CHANGE'] } })
        .result,
    ).toBe('incomplete');
  });
});

it('identifies approved internal reuse separately from benchmarked public candidates', () => {
  const artifact = { source: 'internal', name: 'team-parser', reference_digest: 'e'.repeat(64) };
  const internal = {
    artifact_id: 'team-parser',
    artifact,
    availability: 'approved_internal',
    approval_expires_at: envelope.expires_at,
    license: 'MIT',
    hard_denial: false,
    cells: [],
  };
  const r = select({ ...frame, entries: [...frame.entries, internal] });
  expect(r.receipt.action).toBe('reuse');
  expect(r.receipt.selected_id).toBe('team-parser');
  expect(r.receipt.candidates.find((c) => c.artifact_id === 'team-parser')?.evidence).toBeNull();
  expect(
    select({ ...frame, entries: [{ ...internal, approval_expires_at: '2020-01-01T00:00:00Z' }] }).receipt
      .action,
  ).toBe('review');
});
