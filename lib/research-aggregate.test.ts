import { generateKeyPairSync, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { canonicalJson } from '../packages/decision-contracts/src/shared';
import { digest } from './charge-import';
import { reviewResearchAggregate } from './research-aggregate';

it('restricts pooled observations to a preregistered public window, fresh consent, diverse arms and undifferenced releases', () => {
  const pairs = [generateKeyPairSync('ed25519'), generateKeyPairSync('ed25519')];
  const keys = pairs.map((k) => k.publicKey.export({ type: 'spki', format: 'pem' }).toString()) as [
    string,
    string,
  ];
  const certify = (payload: unknown, n: number) => ({
    payload,
    signature: sign(null, Buffer.from(canonicalJson(payload)), pairs[n].privateKey).toString('base64url'),
  });
  const candidates = [digest('public-a'), digest('public-b')],
    orgs = Array.from({ length: 10 }, (_, i) => digest(i));
  const p = {
    cell: digest('cell'),
    registered: '2026-01-01T00:00:00Z',
    window: { start: '2026-01-02T00:00:00Z', end: '2026-01-16T00:00:00Z' },
    publicArtifacts: candidates,
    referenceRate: digest('dated rate'),
    currency: 'USD',
  };
  const s = {
    protocol: digest(p),
    issued: '2026-02-01T00:00:00Z',
    expires: '2026-02-02T00:00:00Z',
    consentingOrganizations: orgs,
    priorPublications: [],
    summaries: orgs.flatMap((organization) =>
      candidates.map((artifact) => ({
        organization,
        artifact,
        matureStarts: 10,
        successes: 7,
        referenceMicros: '900000',
      })),
    ),
  };
  const now = Date.parse(s.issued) + 1;
  const run = (snapshot: unknown, time = now) =>
    reviewResearchAggregate(certify(p, 0), certify(snapshot, 1), keys, digest(p), time);
  const result = run(s);
  expect(result.options[0]).toEqual({
    artifact: candidates[0],
    starts: 100,
    successes: 70,
    referenceMicros: '9000000',
  });
  expect(JSON.stringify(result)).not.toContain(orgs[0]);
  expect(run({ ...s, consentingOrganizations: orgs.slice(1) }).status).toBe('withheld');
  expect(
    run({ ...s, summaries: s.summaries.map((row, i) => (i === 0 ? { ...row, matureStarts: 40 } : row)) })
      .status,
  ).toBe('withheld');
  expect(run({ ...s, summaries: [...s.summaries, s.summaries[0]] }).status).toBe('withheld');
  expect(
    run({
      ...s,
      summaries: s.summaries.map((row, i) => (i === 0 ? { ...row, artifact: digest('private') } : row)),
    }).status,
  ).toBe('withheld');
  expect(run({ ...s, priorPublications: [{ window: p.window, artifacts: candidates }] }).status).toBe(
    'withheld',
  );
  expect(() => run(s, Date.parse(s.expires))).toThrow('RESEARCH_INPUT_NOT_CURRENT');
  expect(() => run({ ...s, summaries: [{ ...s.summaries[0], user: 'unpermitted' }] })).toThrow();
  expect(() => reviewResearchAggregate(certify(p, 0), certify(s, 0), keys, digest(p), now)).toThrow(
    'UNVERIFIED_RESEARCH_RECORD',
  );
});
