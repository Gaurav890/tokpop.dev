import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { replayMetering } from '../packages/decision-contracts/src/meter';
import usage from '../packages/decision-contracts/fixtures/v1/meter-replay.json';
import { reviewCases } from '../lib/meter-review';
import decisions from '../packages/decision-contracts/fixtures/v1/decision-vectors.json';

const choice = {
  ...decisions.envelope,
  action: 'select',
  selected_id: decisions.candidates.eligible.artifact_id,
  candidates: [decisions.candidates.eligible, decisions.candidates.excluded],
  candidate_set_complete: true,
  reasons: ['MANDATORY_PASS'],
};
const replay = (v: unknown) =>
  replayMetering(v, [{ source: 'claude', adapter: 1, model: 'demo-a' }], [choice]);
const original = replay(usage),
  unknown = replay({ ...usage, proofs: [], amounts: [] });
assert.deepEqual(
  original.attempts.map((a) => a.estimate.total),
  ['0.46', '0.26'],
);
assert.equal(original.tokens, 270000);
assert.equal(original.estimate.total, '0.72');
assert.equal(original.actual.total, null);
assert.equal(unknown.actual.total, null);
assert.equal(unknown.estimate.total, null);
assert.equal(unknown.outcome, 'unknown');
const sources = [
  'packages/decision-contracts/fixtures/v1/meter-replay.json',
  'packages/decision-contracts/fixtures/v1/decision-vectors.json',
  'packages/decision-contracts/src/meter/replay.ts',
  'packages/usage-core/src/rates.ts',
  'lib/charge-import.ts',
  'db/charges.ts',
  'db/run-receipts.ts',
  'lib/cost-cohorts.ts',
  'lib/economic-release.ts',
  'db/release/history.json',
  'ops/drills/meter-pressure.ts',
  'packages/usage-core/src/dedicated-readers.mjs',
  'ops/drills/native-capture.mjs',
  'lib/meter-review.ts',
];
const files = Object.fromEntries(
  sources.map((s) => [
    s,
    createHash('sha256')
      .update(readFileSync(new URL('../' + s, import.meta.url)))
      .digest('hex'),
  ]),
);
console.log(
  JSON.stringify(
    {
      schema: 'meter-proof.v1',
      kind: 'synthetic replay',
      files,
      attempts: original.attempts.map((a) => ({
        state: a.state,
        tokens: a.tokens,
        estimated: a.estimate.total,
      })),
      currency: original.currency,
      knownTokens: original.tokens,
      blindReferenceCases: reviewCases().length,
      estimate: original.estimate.total,
      matched: original.actual.total,
      withheld: {
        verifiedOutcome: unknown.outcome,
        estimate: unknown.estimate.total,
        matched: unknown.actual.total,
      },
      release: 'pending',
      outstanding: [
        'consented live-source clean, retry and interrupted captures',
        'redacted finalized source windows',
        'blinded independent scoring',
        'hosted operating sign-off',
        'owner consent',
      ],
    },
    null,
    2,
  ),
);
