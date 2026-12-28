import { createHash, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, digest, id } from '../packages/decision-contracts/src/shared';

const register = z
  .strictObject({
    cell: digest,
    baseline: digest,
    challenger: digest,
    environment: digest,
    rate: digest,
    protocol: digest,
    registered: z.iso.datetime(),
    pairTarget: z.int().min(30).max(10000),
  })
  .refine((r) => r.baseline !== r.challenger);
const arm = z.strictObject({
  micros: z.int().nonnegative().max(1e10),
  verified: z.boolean(),
  hardMiss: z.boolean(),
});
const pair = z.strictObject({ project: digest, started: z.iso.datetime(), a: arm, b: arm });
const decision = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('qualify'),
    registration: register,
    pairs: z.array(pair).min(30).max(10000),
    issued: z.iso.datetime(),
    expires: z.iso.datetime(),
  }),
  z.strictObject({
    action: z.literal('withdraw'),
    previous: digest,
    cell: digest,
    issued: z.iso.datetime(),
    reason: id,
  }),
]);
const signed = z.strictObject({
  record: decision,
  signatures: z.array(z.string().regex(/^[A-Za-z0-9_-]{86}$/)).length(2),
});
function checksum(v: unknown) {
  return createHash('sha256').update(canonicalJson(v)).digest('hex');
}
export type CostReplay = ReturnType<typeof replayEconomicRelease>;
export function replayEconomicRelease(
  chain: unknown[],
  keys: [string, string],
  preregistration: string,
  now: number,
  context: { environment: string; rate: string; cell: string },
) {
  if (!chain.length || chain.length > 2) throw Error('INVALID_RELEASE_CHAIN');
  const reviewers = keys.map((key) => createPublicKey(key));
  if (reviewers.some((k) => k.asymmetricKeyType !== 'ed25519') || reviewers[0].equals(reviewers[1]))
    throw Error('DISTINCT_REVIEWERS_REQUIRED');
  let current: string | null = null,
    cell: string | null = null,
    challenger: string | null = null,
    issued = 0,
    expires = 0;
  let ratio: number | null = null,
    upper: number | null = null,
    lower: number | null = null;
  for (const input of chain) {
    const entry = signed.parse(input),
      r = entry.record,
      bytes = Buffer.from(canonicalJson(r));
    if (!reviewers.every((key, i) => verify(null, bytes, key, Buffer.from(entry.signatures[i], 'base64url'))))
      throw Error('UNVERIFIED_RELEASE');
    if (Date.parse(r.issued) > now || Date.parse(r.issued) < issued) throw Error('INVALID_RELEASE_TIME');
    if (r.action === 'withdraw') {
      if (!current || r.previous !== current || r.cell !== cell) throw Error('WITHDRAWAL_SCOPE');
      current = checksum(r);
      challenger = null;
      continue;
    }
    const d = r.registration;
    issued = Date.parse(r.issued);
    expires = Date.parse(r.expires);
    if (
      current ||
      checksum(d) !== preregistration ||
      expires <= issued ||
      expires - issued > 30 * 86400000 ||
      r.pairs.length < d.pairTarget ||
      new Set(r.pairs.map((p) => p.project)).size !== r.pairs.length ||
      r.pairs.some(
        (p) =>
          Date.parse(p.started) <= Date.parse(d.registered) ||
          Date.parse(p.started) > issued ||
          p.a.hardMiss ||
          p.b.hardMiss,
      )
    )
      throw Error('INELIGIBLE_HOLDOUT');
    const pairs = [...r.pairs].sort((a, b) => a.project.localeCompare(b.project));
    const compare = (sample: typeof pairs) => {
      let a = 0,
        b = 0,
        passA = 0,
        passB = 0;
      for (const p of sample) {
        a += p.a.micros;
        b += p.b.micros;
        passA += Number(p.a.verified);
        passB += Number(p.b.verified);
      }
      return {
        ratio: a > 0 && passA > 0 && passB > 0 ? b / passB / (a / passA) : Infinity,
        diff: (passB - passA) / sample.length,
      };
    };
    const point = compare(pairs);
    if (!(point.ratio <= 0.9)) throw Error('COST_TARGET_MISSED');
    // The preregistration fixes the resampling seed. Each draw keeps both arms of one project together.
    let seed = parseInt(preregistration.slice(0, 8), 16) || 1;
    const draw = () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return Math.floor((seed / 4294967296) * pairs.length);
    };
    const rs: number[] = [],
      ds: number[] = [];
    for (let n = 0; n < 10000; n++) {
      const sample = Array.from({ length: pairs.length }, () => pairs[draw()]);
      const stats = compare(sample);
      rs.push(stats.ratio);
      ds.push(stats.diff);
    }
    rs.sort((a, b) => a - b);
    ds.sort((a, b) => a - b);
    upper = rs[9749];
    lower = ds[249];
    ratio = point.ratio;
    if (!(upper < 1 && lower > -0.02)) throw Error('UNCERTAINTY_THRESHOLD_MISSED');
    current = checksum(r);
    cell = d.cell;
    if (
      d.cell === context.cell &&
      d.environment === context.environment &&
      d.rate === context.rate &&
      now < expires
    )
      challenger = d.challenger;
  }
  return {
    revision: current,
    cell,
    eligibleForReplay: challenger,
    pointRatio: ratio,
    upperRatio: upper,
    lowerSuccessDifference: lower,
    defaultProfile: 'standard' as const,
  };
}
