import { expect, it } from 'vitest';
import { admissionReceipt, canonicalJson, decisionJsonSchemas, decisionReceipt, dependencyChange, registryArtifact } from './decision';
import fixture from '../fixtures/v1/decision-vectors.json';
import addition from '../fixtures/v1/change.json';
import lock from '../fixtures/workspace/package-lock.json';

const { envelope, candidates, vectors, assertion } = fixture;
const byKey: Record<string, typeof candidates[keyof typeof candidates]> = candidates;
for (const { label, candidates: keys, ...outcome } of vectors) {
  it(`accepts the frozen ${label} receipt`, () => {
    const wire = { ...envelope, ...outcome, candidates: keys.map((key) => byKey[key]) };
    expect(decisionReceipt.parse(wire)).toEqual(wire);
    expect(decisionReceipt.parse(JSON.parse(canonicalJson(wire)))).toEqual(wire);
  });
}

const selected = { ...envelope, ...vectors[1], candidates: [candidates.eligible] };
const { label: fixtureLabel, ...valid } = selected;
it('requires a string-preserving parser even when aggregate scores are high', () => {
  expect(fixtureLabel).toBe('new exact artifact');
  for (const key of ['eligible', 'excluded'] as const) {
    const passes = Object.is(assertion.expected_identifier, assertion.observed[key]);
    expect(candidates[key].evidence.keep_ids).toBe(passes ? 'pass' : 'fail');
  }
  const failed = { ...candidates.excluded, status: 'eligible', evidence: { ...candidates.excluded.evidence, passed: 100 } };
  expect(decisionReceipt.safeParse({ ...valid, selected_id: failed.artifact_id, candidates: [failed] }).success).toBe(false);
});

it('rejects a stale or mismatched cell, expired approval, oversized lifetime and incomplete no-match', () => {
  for (const diff of [{ expires_at: '2026-12-25T18:15:01Z' }, { candidates: [{ ...candidates.stale, status: 'eligible' }] },
    { candidates: [{ ...candidates.eligible, evidence: { ...candidates.eligible.evidence, profile: 'another-runtime' } }] },
    { candidates: [{ ...candidates.eligible, evidence: { ...candidates.eligible.evidence, passed: 80 } }] },
    { action: 'reuse', candidates: [{ ...candidates.existing, approval_expires_at: envelope.issued_at }] },
    { action: 'no_match', selected_id: null, candidates: [candidates.unsupported] },
    { action: 'no_match', selected_id: null, candidates: [candidates.excluded], candidate_set_complete: false },
    { reasons: ['HARD_DENIAL'] }, { candidates: [{ ...candidates.eligible, evidence: candidates.stale.evidence }] },
    { scope: { ...envelope.scope, untrusted: true } }]) expect(decisionReceipt.safeParse({ ...valid, ...diff }).success).toBe(false);
});

it('keys changes by the importer, specifier, source, exact lock artifact and dependency context', () => {
  const parsed = dependencyChange.parse(addition);
  const entry = lock.packages['node_modules/parser-a'];
  expect(parsed.after?.artifact).toMatchObject({ version: entry.version, integrity: entry.integrity });
  const endpoint = addition.after;
  for (const changed of [{ version: '3.1.1' }, { peer_context: 'peer@1.0.0' }, { patch_digest: 'b'.repeat(64) },
    { closure_digest: 'c'.repeat(64) }, { registry: 'https://elsewhere.invalid/' }]) {
    expect(dependencyChange.safeParse({ ...addition, kind: 'update', before: endpoint, after: { ...endpoint, artifact: { ...endpoint.artifact, ...changed } } }).success).toBe(true);
  }
  for (const artifact of [{ version: '^3.1.0' }, { version: '3.1.0-01' }, { registry: 'invalid' }, { registry: 'https://user:pw@example.invalid/' }, { integrity: 'sha512-short' }, { extra: 'field' }]) {
    expect(registryArtifact.safeParse({ ...endpoint.artifact, ...artifact }).success).toBe(false);
  }
  expect(dependencyChange.safeParse({ ...addition, kind: 'update', before: endpoint }).success).toBe(false);
  expect(dependencyChange.safeParse({ ...addition, importer: '../other' }).success).toBe(false);
  expect(dependencyChange.safeParse({ ...addition, kind: 'remove', before: endpoint, after: null }).success).toBe(true);
});

it('keeps commit admission distinct from the choice', () => {
  const receipt = { schema: 'admission.v1', scope: envelope.scope, head_oid: 'b'.repeat(40), result: 'allow',
    decision_id: envelope.decision_id, reasons: ['EXACT_MATCH'], changes: [addition] };
  expect(admissionReceipt.parse(receipt)).toEqual(receipt);
  expect(admissionReceipt.safeParse({ ...receipt, reasons: ['ID_COERCION'] }).success).toBe(false);
  expect(admissionReceipt.safeParse({ ...receipt, result: 'verified_noop' }).success).toBe(false);
  expect(Object.keys(decisionJsonSchemas()).sort()).toEqual(['admission.v1', 'decision.v1', 'dependency.change.v1']);
  expect(decisionJsonSchemas()['decision.v1'].additionalProperties).toBe(false);
});

it('canonicalizes JSON keys independently of insertion order and rejects sparse non-JSON input', () => {
  expect(canonicalJson({ z: 1, a: [3, 2] })).toBe('{"a":[3,2],"z":1}');
  expect(() => canonicalJson(Array(2))).toThrow('Expected JSON');
});
