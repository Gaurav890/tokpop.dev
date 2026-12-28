import { expect, it } from 'vitest';
import { generateKeyPairSync, sign } from 'node:crypto';
import { canonicalJson } from '../packages/decision-contracts/src/shared';
import { digest } from './charge-import';
import { cohortDefinition, summarizeCohort, type Start } from './cost-cohorts';
import { replayEconomicRelease } from './economic-release';
const artifacts = ['1'.repeat(64), '2'.repeat(64)];
const d = cohortDefinition.parse({
  task: 'csv.parse@1',
  runtime: 'node24',
  source: 'claude',
  adapter: 1,
  model: 'fixture',
  billing_basis: 'api',
  constraints_digest: '7'.repeat(64),
  complexity: 'small',
  currency: 'USD',
  basis: 'matched_net',
  components: ['model', 'dedicated_ci'],
  artifacts,
});
const starts = artifacts.flatMap((artifact) =>
  Array.from(
    { length: 10 },
    (_, i): Start => ({
      artifact,
      outcome: i < 8 ? 'verified' : 'abandoned',
      taskOutcome: i < 8 ? 'verified' : 'abandoned',
      original: '.72'.padStart(4, '0'),
      all: '0.72',
      known: '0.72',
      attempts: 1,
      switched: false,
      duration: 100,
      firstPass: i < 8,
    }),
  ),
);
it('counts failure spend, withholds immature, sparse and withdrawn cohorts and keeps rescue spend separate', () => {
  expect(summarizeCohort(d, starts, 20, true).options[0]).toMatchObject({
    originalPerSuccess: '0.9',
    failureSpend: '1.44',
    starts: 10,
    successes: 8,
    medianRun: '0.72',
  });
  for (const args of [
    [starts, 20, false],
    [starts.slice(1), 19, true],
    [starts, 21, true],
  ] as const)
    expect(summarizeCohort(d, args[0], args[1], args[2]).status).toBe('withheld');
  const switched = starts.map((s) => ({
    ...s,
    original: '0.4',
    all: '0.7',
    known: '0.7',
    outcome: 'switched',
    taskOutcome: 'verified',
    switched: true,
    attempts: 2,
  }));
  expect(summarizeCohort(d, switched, 20, true).options[0]).toMatchObject({
    originalPerSuccess: null,
    originalSpend: '4',
    taskPerDelivery: '0.7',
    switches: 10,
  });
  const missing = starts.map((s, i) => (i === 0 ? { ...s, original: null, outcome: 'unknown' } : s));
  const partial = summarizeCohort(d, missing, 20, true);
  expect(partial.options[0]).toMatchObject({
    originalPerSuccess: null,
    failureSpend: null,
    known: '7.2',
    unknown: 1,
  });
  expect(partial.options[1]).toMatchObject({
    originalPerSuccess: null,
    originalSpend: '7.2',
    taskPerDelivery: '0.9',
  });
  const unknownTask = starts.map((s, i) => (i === 0 ? { ...s, all: null, taskOutcome: 'unknown' } : s));
  expect(summarizeCohort(d, unknownTask, 20, true).options.map((o) => o.taskPerDelivery)).toEqual([
    null,
    null,
  ]);
});
it('replays the preregistered paired holdout and a separately signed rollback, leaving the standard profile selected', () => {
  const reviewers = [generateKeyPairSync('ed25519'), generateKeyPairSync('ed25519')];
  const keys = reviewers.map((p) => p.publicKey.export({ type: 'spki', format: 'pem' }).toString()) as [
    string,
    string,
  ];
  const signRecord = (record: unknown) => ({
    record,
    signatures: reviewers.map((p) =>
      sign(null, Buffer.from(canonicalJson(record)), p.privateKey).toString('base64url'),
    ),
  });
  const registration = {
    cell: digest('cell'),
    baseline: artifacts[0],
    challenger: artifacts[1],
    environment: digest('environment'),
    rate: digest('rate'),
    protocol: digest('protocol'),
    registered: '2026-01-01T00:00:00Z',
    pairTarget: 30,
  };
  const arm = { micros: 100, verified: true, hardMiss: false },
    pairs = Array.from({ length: 30 }, (_, i) => ({
      project: digest(i),
      started: '2026-01-03T00:00:00Z',
      a: arm,
      b: { ...arm, micros: 80 },
    }));
  const record = {
      action: 'qualify',
      registration,
      pairs,
      issued: '2026-02-01T00:00:00Z',
      expires: '2026-02-20T00:00:00Z',
    },
    signed = signRecord(record);
  const time = Date.parse('2026-02-05T00:00:00Z'),
    run = (chain: unknown[], ctx = registration, t = time) =>
      replayEconomicRelease(chain, keys, digest(registration), t, ctx);
  expect(run([signed])).toMatchObject({
    eligibleForReplay: artifacts[1],
    defaultProfile: 'standard',
    pointRatio: 0.8,
  });
  const withdrawal = signRecord({
    action: 'withdraw',
    previous: digest(record),
    cell: registration.cell,
    issued: '2026-02-02T00:00:00Z',
    reason: 'rate_changed',
  });
  expect(run([signed, withdrawal]).eligibleForReplay).toBeNull();
  expect(run([signed], { ...registration, rate: digest('other') }).eligibleForReplay).toBeNull();
  expect(run([signed], registration, Date.parse(record.expires)).eligibleForReplay).toBeNull();
  expect(() => run([{ ...signed, signatures: [signed.signatures[0], signed.signatures[0]] }])).toThrow(
    'UNVERIFIED_RELEASE',
  );
  expect(() =>
    run([signRecord({ ...record, pairs: pairs.map((p) => ({ ...p, b: { ...p.b, hardMiss: true } })) })]),
  ).toThrow('INELIGIBLE_HOLDOUT');
  expect(() =>
    run([signRecord({ ...record, pairs: pairs.map((p) => ({ ...p, b: { ...p.b, verified: false } })) })]),
  ).toThrow('COST_TARGET_MISSED');
});
