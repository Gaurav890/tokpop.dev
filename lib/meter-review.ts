import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { z } from 'zod';
import fixture from '../packages/decision-contracts/fixtures/v1/meter-replay.json';
import decisions from '../packages/decision-contracts/fixtures/v1/decision-vectors.json';
import { replayMetering } from '../packages/decision-contracts/src/meter';
import { amountText, amountUnits, digest, normalizeStatement, statement } from './charge-import';

const money = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,14})(?:[.]\d{1,12})?$/)
  .nullable();
const judgement = z.strictObject({
  tokens: z.int().nonnegative().nullable(),
  estimate: money,
  actual: money,
  knownActual: money,
  outcome: z.enum(['verified', 'unknown', 'withheld']),
});
type Judgement = z.infer<typeof judgement>;
const expected = (
  tokens: Judgement['tokens'],
  estimate: Judgement['estimate'],
  actual: Judgement['actual'],
  knownActual: Judgement['knownActual'],
  outcome: Judgement['outcome'],
): Judgement => ({ tokens, estimate, actual, knownActual, outcome });
const canonicalAmount = (v: string | null) => (v === null ? null : amountText(amountUnits(v)));
function normalize(v: Judgement) {
  return {
    ...v,
    estimate: canonicalAmount(v.estimate),
    actual: canonicalAmount(v.actual),
    knownActual: canonicalAmount(v.knownActual),
  };
}
const choice = {
  ...decisions.envelope,
  action: 'select',
  selected_id: decisions.candidates.eligible.artifact_id,
  candidates: [decisions.candidates.eligible, decisions.candidates.excluded],
  candidate_set_complete: true,
  reasons: ['MANDATORY_PASS'],
};
const catalog = [{ source: 'claude' as const, adapter: 1, model: 'demo-a' }];

// Independently stated fixture charges differ from the estimate. Each source window balances separately.
function settledFixture() {
  const accounts = [
    {
      provider: 'organization_cost',
      component: 'model',
      values: ['0.41', '0.20'],
      total: '0.61',
      scope: 'request',
    },
    {
      provider: 'dedicated_ci',
      component: 'dedicated_ci',
      values: ['0.045', '0.035'],
      total: '0.08',
      scope: 'ci_job',
    },
  ];
  return accounts.map((account) => {
    const rows = account.values.map((amount, i) => ({
      id: account.component + '-' + (i + 1),
      amount,
      component: account.component,
      scope: { kind: account.scope, ref: 'fixture-' + (i + 1) },
      credit_for: null,
    }));
    const source = statement.parse({
      schema: 'charge-window.v1',
      tenant: '77',
      provider: account.provider,
      account: 'fixture',
      currency: 'USD',
      from: '2026-12-25T00:00:00Z',
      until: '2026-12-26T00:00:00Z',
      revision: 1,
      previous: null,
      basis: 'net',
      final: true,
      total: account.total,
      pages: [{ cursor: null, next: null, lines: rows }],
    });
    const normalized = normalizeStatement(source);
    const amounts = normalized.lines.map((line, i) => ({
      ...fixture.amounts.find((a) => a.component === account.component && a.attempt === i + 1)!,
      basis: 'matched',
      line: 'charge-' + rows[i].id,
      source_ref: line.id,
      source_revision: normalized.sourceDigest,
      value: amountText(BigInt(line.units)),
      settled: true,
      exclusive: true,
    }));
    assert.equal(
      amounts.reduce((n, a) => n + amountUnits(a.value), BigInt(0)),
      amountUnits(source.total),
    );
    return { source, amounts };
  });
}

export function reviewCases() {
  const cases: { input: unknown; reference: Judgement; sources: unknown[] }[] = [];
  function add(input: unknown, reference: Judgement, sources: unknown[] = []) {
    cases.push({ input, reference, sources });
  }
  const reference = expected(270000, '0.72', null, null, 'verified');
  add(fixture, reference);
  add({ ...fixture, batches: [...fixture.batches, fixture.batches[0]] }, reference);
  add({ ...fixture, proofs: [], amounts: [] }, expected(270000, null, null, null, 'unknown'));
  add(
    { ...fixture, proofs: [{ ...fixture.proofs[0], tested_head: 'c'.repeat(40) }] },
    { ...reference, outcome: 'unknown' },
  );
  const windows = settledFixture(),
    matched = windows.flatMap((w) => w.amounts);
  add(
    { ...fixture, amounts: [...fixture.amounts, ...matched] },
    expected(270000, '0.72', '0.69', '0.69', 'verified'),
    windows.map((w) => w.source),
  );
  const subscription = {
    ...fixture,
    spans: fixture.spans.map((s) => ({ ...s, basis: 'subscription' })),
    batches: fixture.batches.map((b) => ({
      ...b,
      events: b.events.map((e) => ({ ...e, basis: 'subscription' })),
    })),
    amounts: [...fixture.amounts, ...windows[1].amounts],
  };
  add(subscription, expected(270000, null, null, '0.08', 'verified'), [windows[1].source]);
  add(
    {
      ...fixture,
      spans: fixture.spans.map((s, i) => (i === 0 ? { ...s, gap_codes: ['MIXED_SESSION'] } : s)),
    },
    expected(null, null, null, null, 'verified'),
  );
  const batches = fixture.batches.map((b, i) =>
    i !== 0
      ? b
      : {
          ...b,
          events: b.events.map((e) => ({
            ...e,
            coverage: 'partial',
            gap_codes: ['MISSING_COUNTER'],
            units: { ...e.units, read: null },
          })),
        },
  );
  add({ ...fixture, batches }, expected(null, null, null, null, 'verified'));
  add(
    {
      ...fixture,
      amounts: [
        {
          ...fixture.amounts[0],
          basis: 'unknown',
          value: null,
          coverage: 'unknown',
          gap_code: 'UNASSIGNED_CHARGE',
        },
      ],
    },
    expected(270000, null, null, null, 'verified'),
  );
  add(
    {
      ...fixture,
      run: { ...fixture.run, consent: { ...fixture.run.consent, local_capture: false, workspace: null } },
    },
    expected(null, null, null, null, 'withheld'),
  );
  return cases.map((c) => {
    let result: Judgement;
    try {
      const receipt = replayMetering(c.input, catalog, [choice]);
      result = judgement.parse({
        tokens: receipt.tokens,
        estimate: receipt.estimate.total,
        actual: receipt.actual.total,
        knownActual: receipt.actual.knownSubtotal,
        outcome: receipt.outcome,
      });
    } catch (e) {
      if (!(e instanceof Error) || e.message !== 'NO_CONSENT') throw e;
      result = expected(null, null, null, null, 'withheld');
    }
    assert.deepEqual(
      normalize(result),
      normalize(c.reference),
      'Meter replay disagrees with the fixed reference',
    );
    const allowed = result.outcome !== 'withheld';
    return {
      evidence: {
        localCapture: allowed,
        input: allowed ? c.input : null,
        statements: allowed ? c.sources : [],
      },
      reference: normalize(c.reference),
    };
  });
}
const id = z.uuid(),
  hash = z.string().regex(/^[a-f0-9]{64}$/);
const ratings = z.array(z.strictObject({ id, judgement })).min(1);
const answers = z.strictObject({ packet: hash, ratings });
export function createMeterReview() {
  const cases = reviewCases().map((row) => ({ id: randomUUID(), ...row }));
  for (let i = cases.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [cases[i], cases[j]] = [cases[j], cases[i]];
  }
  const packet = {
    schema: 'meter-review.v1',
    provenance: 'synthetic' as const,
    catalog,
    decision: choice,
    instructions:
      'For every case report complete tokens, total estimate, total actual, known actual subtotal and delivery outcome. Use null for unknown money or counts. Report withheld if local capture lacks consent. Synthetic statement totals use USD.',
    cases: cases.map(({ id, evidence }) => ({ id, ...evidence })),
  };
  const fingerprint = digest(packet);
  return {
    packet,
    key: { packet: fingerprint, ratings: cases.map(({ id, reference }) => ({ id, judgement: reference })) },
    form: { packet: fingerprint, ratings: cases.map(({ id }) => ({ id, judgement: null })) },
  };
}
export function scoreMeterReview(
  packet: ReturnType<typeof createMeterReview>['packet'],
  privateKey: unknown,
  submission: unknown,
) {
  const fingerprint = digest(packet),
    key = answers.parse(privateKey),
    entry = answers.parse(submission);
  if (
    packet.schema !== 'meter-review.v1' ||
    packet.provenance !== 'synthetic' ||
    fingerprint !== key.packet ||
    fingerprint !== entry.packet
  )
    throw Error('Packet mismatch');
  const ids = new Set<string>(packet.cases.map((c) => c.id));
  if (
    ids.size !== packet.cases.length ||
    [key, entry].some(
      (r) =>
        r.ratings.length !== ids.size ||
        new Set(r.ratings.map((v) => v.id)).size !== ids.size ||
        r.ratings.some((v) => !ids.has(v.id)),
    )
  )
    throw Error('Every case needs exactly one judgement');
  const reference = new Map(key.ratings.map((v) => [v.id, normalize(v.judgement)]));
  const mismatches = entry.ratings
    .filter((row) => digest(normalize(row.judgement)) !== digest(reference.get(row.id)))
    .map((r) => r.id);
  return {
    provenance: 'synthetic',
    packet: fingerprint,
    reviewed: ids.size,
    matched: ids.size - mismatches.length,
    mismatches,
    independentReview: 'requires a separately recorded reviewer',
    release: 'pending',
  };
}
