import { createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, digest as digestSchema } from '../packages/decision-contracts/src/shared';
import { digest } from './charge-import';

const time = z.iso.datetime();
const window = z
  .strictObject({ start: time, end: time })
  .refine((w) => Date.parse(w.start) < Date.parse(w.end));
const artifacts = z
  .array(digestSchema)
  .min(2)
  .max(5)
  .refine((a) => new Set(a).size === a.length);
const protocol = z.strictObject({
  cell: digestSchema,
  registered: time,
  window,
  publicArtifacts: artifacts,
  referenceRate: digestSchema,
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const sum = z
  .strictObject({
    organization: digestSchema,
    artifact: digestSchema,
    matureStarts: z.int().positive().max(1_000_000),
    successes: z.int().nonnegative(),
    referenceMicros: z.string().regex(/^(?:0|[1-9]\d{0,19})$/),
  })
  .refine((s) => s.successes <= s.matureStarts);
const snapshot = z.strictObject({
  protocol: digestSchema,
  issued: time,
  expires: time,
  consentingOrganizations: z.array(digestSchema).max(10000),
  priorPublications: z.array(z.strictObject({ window, artifacts })).max(10000),
  summaries: z.array(sum).max(50000),
});
const envelope = z.strictObject({ payload: z.unknown(), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/) });
function verified<T>(raw: unknown, schema: z.ZodType<T>, key: ReturnType<typeof createPublicKey>) {
  const e = envelope.parse(raw);
  const value = schema.parse(e.payload);
  if (!verify(null, Buffer.from(canonicalJson(value)), key, Buffer.from(e.signature, 'base64url'))) {
    throw Error('UNVERIFIED_RESEARCH_RECORD');
  }
  return value;
}

// Offline review accepts only approved fixed windows and organizational aggregates at a common reference rate.
export function reviewResearchAggregate(
  signedProtocol: unknown,
  signedSnapshot: unknown,
  trustedKeys: [string, string],
  approvedDigest: string,
  now: number,
) {
  const keys = trustedKeys.map((key) => createPublicKey(key));
  if (keys.some((key) => key.asymmetricKeyType !== 'ed25519') || keys[0].equals(keys[1]))
    throw Error('INDEPENDENT_RESEARCH_KEYS_REQUIRED');
  const p = verified(signedProtocol, protocol, keys[0]),
    s = verified(signedSnapshot, snapshot, keys[1]);
  if (digest(p) !== approvedDigest || s.protocol !== approvedDigest)
    throw Error('UNAPPROVED_RESEARCH_WINDOW');
  const start = Date.parse(p.window.start),
    end = Date.parse(p.window.end),
    issued = Date.parse(s.issued),
    expires = Date.parse(s.expires);
  const day = 86_400_000;
  if (
    Date.parse(p.registered) >= start ||
    issued < end + 14 * day ||
    now < issued ||
    now >= expires ||
    expires - issued > day
  ) {
    throw Error('RESEARCH_INPUT_NOT_CURRENT');
  }
  const held = (reason: string) => ({ status: 'withheld' as const, reason, options: [] });
  if (
    s.priorPublications.some(
      (a) =>
        Date.parse(a.window.start) < end &&
        start < Date.parse(a.window.end) &&
        a.artifacts.some((id) => p.publicArtifacts.includes(id)),
    )
  )
    return held('OVERLAPPING_PUBLICATION');
  const grants = new Set(s.consentingOrganizations),
    seen = new Set<string>();
  const rows = s.summaries.filter((r) => grants.has(r.organization));
  for (const row of rows) {
    const id = row.organization + '/' + row.artifact;
    if (!p.publicArtifacts.includes(row.artifact) || seen.has(id)) return held('INELIGIBLE_INPUT');
    seen.add(id);
  }
  const options = [];
  for (const artifact of p.publicArtifacts) {
    const arm = rows.filter((r) => r.artifact === artifact);
    const starts = arm.reduce((n, r) => n + r.matureStarts, 0);
    if (arm.length < 10 || starts < 100 || arm.some((r) => r.matureStarts * 5 > starts))
      return held('INSUFFICIENT_DIVERSITY');
    options.push({
      artifact,
      starts,
      successes: arm.reduce((n, r) => n + r.successes, 0),
      referenceMicros: arm.reduce((n, r) => n + BigInt(r.referenceMicros), BigInt(0)).toString(),
    });
  }
  return {
    status: 'descriptive' as const,
    window: p.window,
    currency: p.currency,
    referenceRate: p.referenceRate,
    options,
  };
}
