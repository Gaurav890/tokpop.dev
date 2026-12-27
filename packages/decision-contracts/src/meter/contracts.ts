import { z } from 'zod';
import { dependencyArtifact } from '../decision';
import { count, digest, gitOid, id, importer, revision, task, timestamp } from '../shared';

export const source = z.enum(['claude', 'codex']);
export const basis = z.enum(['api', 'subscription', 'unknown']);
const currency = z.string().regex(/^[A-Z]{3}$/);
const component = z.enum(['model', 'dedicated_ci', 'tool']);
const decimal = z.string().regex(/^(?:0|[1-9]\d{0,17})(?:\.\d{1,18})?$/);
export const gap = z.enum(['MISSING_COUNTER', 'MISSING_RANGE', 'OPEN_SPAN', 'SOURCE_RESET', 'MIXED_SESSION',
  'UNSUPPORTED_SOURCE', 'CHILD_OVERLAP']);
const gaps = z.array(gap).max(gap.options.length).refine((codes) => new Set(codes).size === codes.length);
const revisionFields = { rev: revision, supersedes: revision.nullable().default(null) };
const followsRevision = (row: { rev: number; supersedes: number | null }) => row.supersedes === (row.rev === 1 ? null : row.rev - 1);

export const consent = z.strictObject({
  local_capture: z.boolean(), grant_revision: revision,
  workspace: z.strictObject({ tenant: id, contributor: id, grant: id }).nullable(),
  research: z.strictObject({ organization_grant: id, contributor_grant: id }).nullable(),
}).refine((c) => (!c.workspace || c.local_capture) && (!c.research || c.workspace !== null));
export const run = z.strictObject({
  schema: z.literal('meter.run.v1'), run: id, owner: id, tenant: id.nullable(), repository: id,
  installation: id.nullable(), installation_generation: revision.nullable(), importer, target: z.string().min(1).max(255), decision: id,
  task, first_artifact: id, profile: id, state: z.enum(['created', 'active', 'waiting', 'stopped', 'abandoned', 'timed_out']), started_at: timestamp, final_head: gitOid.nullable(),
  verifier: id.nullable(), assertion_digest: digest.nullable(), currency, consent,
}).refine((r) => (r.tenant === null) === (r.installation === null) && (r.tenant === null) === (r.installation_generation === null) && (!r.consent.workspace ||
  (r.consent.workspace.tenant === r.tenant && r.consent.workspace.contributor === r.owner)));
export const attempt = z.strictObject({
  schema: z.literal('meter.attempt.v1'), run: id, attempt: revision, segment: revision,
  reason: z.enum(['start', 'repair', 'resume', 'switch']), state: z.enum(['active', 'failed', 'passed', 'abandoned', 'unknown']),
  components: z.array(component).min(1).max(3).refine((list) => new Set(list).size === list.length),
});
export const segment = z.strictObject({
  schema: z.literal('meter.segment.v1'), run: id, segment: revision, decision: id, artifact: id, identity: dependencyArtifact, started_at: timestamp,
});
export const span = z.strictObject({
  schema: z.literal('meter.span.v1'), run: id, span: id, attempt: revision, segment: revision,
  stream: id, first: revision, last: revision.nullable(), source, adapter: revision, model: id, basis, gap_codes: gaps,
}).refine((s) => s.last === null || s.last >= s.first);
export const units = z.strictObject({
  uncached: count.nullable(), read: count.nullable(), write_5m: count.nullable(), write_1h: count.nullable(),
  output: count.nullable(), reasoning_subset: count.nullable(),
}).refine((u) => u.reasoning_subset === null || (u.output !== null && u.reasoning_subset <= u.output));
export const billable = ['uncached', 'read', 'write_5m', 'write_1h', 'output'] as const;
export const usage = z.strictObject({
  seq: revision, event: id, ...revisionFields, kind: z.literal('usage.final'), attempt: revision, segment: revision, span: id,
  source, adapter: revision, model: id, basis, rate_key: id.nullable(), duration_ms: count.max(14 * 86400_000).nullable(),
  time_bucket_utc: timestamp, units, coverage: z.enum(['complete', 'partial', 'unknown']), gap_codes: gaps,
}).refine(followsRevision).refine((e) => {
  if (e.coverage === 'complete') return !e.gap_codes.length && billable.every((key) => e.units[key] !== null);
  return e.gap_codes.length > 0 && (e.coverage !== 'unknown' || billable.every((key) => e.units[key] === null));
});
export const batch = z.strictObject({
  schema: z.literal('meter.batch.v1'), run: id, grant_revision: revision, stream: id, batch: id,
  first: revision, last: revision, events: z.array(usage).min(1).max(100),
}).refine((b) => b.last - b.first + 1 === b.events.length && b.events.every((e, i) => e.seq === b.first + i));
export const proof = z.strictObject({
  schema: z.literal('meter.proof.v1'), proof: id, ...revisionFields, run: id, tenant: id, repository: id,
  installation: id, installation_generation: revision, target: z.string().min(1).max(255), importer, decision: id, task, artifact: id,
  issuer: id, assertion_digest: digest, workflow_run: id, tested_head: gitOid, concluded_at: timestamp,
  conclusion: z.enum(['pass', 'fail', 'unknown', 'skipped', 'neutral']),
  delivery: z.strictObject({ head: gitOid, artifact: id, landed_at: timestamp, lineage: z.enum(['exact', 'unknown']) }).nullable(),
}).refine(followsRevision);
export const amount = z.strictObject({
  schema: z.literal('meter.amount.v1'), run: id, line: id, ...revisionFields,
  attempt: revision.nullable(), component: z.enum([...component.options, 'labor', 'allocation']),
  basis: z.enum(['matched', 'customer_estimate', 'standardized', 'allocation', 'unknown']),
  usage_refs: z.array(z.strictObject({ stream: id, event: id, rev: revision })).max(10000).default([]),
  gap_code: z.enum(['UNKNOWN_RATE', 'UNASSIGNED_CHARGE', 'BILL_PENDING', 'SHARED_SUBSCRIPTION', 'INPUT_REVISED']).nullable().default(null),
  currency, value: decimal.nullable(), coverage: z.enum(['complete', 'partial', 'unknown']), source_ref: id, source_revision: id, settled: z.boolean(), exclusive: z.boolean(),
}).refine(followsRevision).refine((a) => (a.value === null) === (a.basis === 'unknown') && (a.value === null) === (a.coverage === 'unknown') &&
  (a.coverage === 'complete') === (a.gap_code === null) &&
  (a.component !== 'model' || !['customer_estimate', 'standardized'].includes(a.basis) || a.usage_refs.length > 0) &&
  (a.basis !== 'matched' || (a.settled && a.exclusive && component.safeParse(a.component).success)) &&
  (a.component !== 'allocation' || a.basis === 'allocation' || a.basis === 'unknown'));

export type MeterRun = z.infer<typeof run>;
export type Attempt = z.infer<typeof attempt>;
export type Segment = z.infer<typeof segment>;
export type Span = z.infer<typeof span>;
export type Usage = z.infer<typeof usage>;
export type Batch = z.infer<typeof batch>;
export type Proof = z.infer<typeof proof>;
export type Amount = z.infer<typeof amount>;
export type Gap = z.infer<typeof gap>;
export type MeterComponent = z.infer<typeof component>;

export const errors = {
  INVALID_SHAPE: 422, UNSUPPORTED_MODEL: 422, NO_CONSENT: 403, SCOPE_MISMATCH: 403, OVERSIZE: 413,
  EVENT_CONFLICT: 409, REVISION_GAP: 409, SEQUENCE_CONFLICT: 409, AMOUNT_CONFLICT: 409, OVERFLOW: 422,
  UNAUTHENTICATED: 401, INACCESSIBLE: 404, QUOTA: 429,
} as const;
export class MeterError extends Error {
  constructor(public readonly code: keyof typeof errors) { super(code); }
}
export function parseMeter<T>(schema: z.ZodType<T>, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new MeterError('INVALID_SHAPE');
  return parsed.data;
}
export function decodeBatch(json: string): Batch {
  if (new TextEncoder().encode(json).byteLength > 128 * 1024) throw new MeterError('OVERSIZE');
  let value: unknown;
  try { value = JSON.parse(json); } catch { throw new MeterError('INVALID_SHAPE'); }
  return parseMeter(batch, value);
}
export function meterJsonSchemas() {
  return Object.fromEntries(Object.entries({ 'meter.run.v1': run, 'meter.attempt.v1': attempt, 'meter.segment.v1': segment,
    'meter.span.v1': span, 'meter.batch.v1': batch, 'meter.proof.v1': proof, 'meter.amount.v1': amount }).map(([key, schema]) => [key, z.toJSONSchema(schema)]));
}
