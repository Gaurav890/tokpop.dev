import { z } from 'zod';
import { canonicalJson, count, digest, gitOid, id, importer, revision, task, timestamp } from './shared';
export { canonicalJson } from './shared';

const npmName = z.string().max(214).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/);
const exactVersion = z.string().max(128).regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
const registry = z.url({ protocol: /^https$/ }).refine((origin) => {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return url.href === origin && url.pathname.endsWith('/') && !url.username && !url.password && !url.search && !url.hash;
});
export const registryArtifact = z.strictObject({
  source: z.literal('registry'), name: npmName, version: exactVersion, registry,
  integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/),
  peer_context: z.string().min(1).max(512).nullable(), patch_digest: digest.nullable(), closure_digest: digest,
});
export type RegistryArtifact = z.infer<typeof registryArtifact>;
const otherArtifact = z.strictObject({
  source: z.enum(['workspace', 'internal', 'git', 'file', 'tarball', 'alias', 'unknown']), name: npmName, reference_digest: digest,
});
export const dependencyArtifact = z.discriminatedUnion('source', [registryArtifact, otherArtifact]);
const endpoint = z.strictObject({
  scope: z.enum(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']),
  specifier: z.string().min(1).max(512), artifact: dependencyArtifact,
});
export const dependencyChange = z.strictObject({
  schema: z.literal('dependency.change.v1'), manager: z.enum(['npm-lock-v2', 'npm-lock-v3', 'pnpm-lock-9']),
  importer, name: npmName, kind: z.enum(['add', 'update', 'remove']), before: endpoint.nullable(), after: endpoint.nullable(),
}).refine((change) => {
  const { before, after, kind, name } = change;
  if ([before, after].some((item) => item && item.artifact.name !== name)) return false;
  if (kind === 'add') return before === null && after !== null;
  if (kind === 'remove') return before !== null && after === null;
  return before !== null && after !== null && canonicalJson(before) !== canonicalJson(after);
}, 'Inconsistent dependency change.');
export type DependencyChange = z.infer<typeof dependencyChange>;

export const selectionAction = z.enum(['reuse', 'select', 'review', 'no_match']);
export const admissionResult = z.enum(['allow', 'deny', 'review', 'incomplete', 'verified_noop']);
export const reason = z.enum(['MANDATORY_PASS', 'APPROVED_REUSE', 'ID_COERCION', 'LOW_BOUND', 'HARD_DENIAL',
  'EVIDENCE_MISSING', 'EVIDENCE_STALE', 'EVIDENCE_WITHDRAWN', 'NEEDS_INPUT', 'UNSUPPORTED_SOURCE', 'UNMAPPED_TASK',
  'DECISION_REQUIRED', 'SELECTION_MISMATCH', 'INCOMPLETE_DIFF', 'NO_ELIGIBLE_CANDIDATE', 'EXACT_MATCH', 'NO_DIRECT_CHANGE']);
const reasons = z.array(reason).min(1).max(20).refine((list) => new Set(list).size === list.length);
export const decisionScope = z.strictObject({
  tenant: id, installation: id, generation: revision, repository: id, target: z.string().min(1).max(255), importer,
  base_oid: gitOid, task, profile: id, constraints_digest: digest, policy_digest: digest, policy_rev: revision, actor: z.union([id, z.string().regex(/^github:[1-9]\d{0,15}$/)]),
});
export const evidence = z.strictObject({
  release: id, cell: id, profile: id, adapter: id, options: z.strictObject({ coerce: z.boolean() }),
  observed_at: timestamp, expires_at: timestamp, parents: count, passed: count, independent: z.boolean(), repetitions: count,
  keep_ids: z.enum(['pass', 'fail', 'unknown']),
}).refine((cell) => cell.passed <= cell.parents && Date.parse(cell.observed_at) < Date.parse(cell.expires_at));
function evidenceCovers(cell: z.infer<typeof evidence>, profile: string, issued: number, until: number) {
  const observed = Date.parse(cell.observed_at);
  return cell.profile === profile && observed <= issued && until <= Math.min(Date.parse(cell.expires_at), observed + 14 * 86400_000);
}

const candidate = z.strictObject({
  artifact_id: id, artifact: dependencyArtifact, availability: z.enum(['new', 'approved_direct', 'approved_internal']),
  approval_expires_at: timestamp.nullable(), status: z.enum(['eligible', 'excluded', 'untested', 'stale', 'withdrawn']),
  evidence: evidence.nullable(), reasons,
});
export const decisionReceipt = z.strictObject({
  schema: z.literal('decision.v1'), decision_id: id, scope: decisionScope, action: selectionAction,
  selected_id: id.nullable(), candidates: z.array(candidate).max(64), candidate_set_complete: z.boolean(), reasons,
  issued_at: timestamp, expires_at: timestamp,
  cost_evidence: z.strictObject({ status: z.literal('unqualified'), release: z.null() }),
}).superRefine((receipt, ctx) => {
  const reject = (message: string) => ctx.addIssue({ code: 'custom', message });
  const issued = Date.parse(receipt.issued_at);
  const expires = Date.parse(receipt.expires_at);
  if (expires <= issued || expires > issued + 15 * 60_000) reject('Invalid decision lifetime.');
  const seen = new Set<string>();
  const identities = new Set<string>();
  for (const item of receipt.candidates) {
    const key = canonicalJson(item.artifact);
    if (seen.has(item.artifact_id) || identities.has(key)) reject('Duplicate candidate.');
    seen.add(item.artifact_id);
    identities.add(key);
    const cell = item.evidence;
    if (cell?.keep_ids === 'fail' && (item.status !== 'excluded' || !item.reasons.includes('ID_COERCION'))) reject('Mandatory identifier failure.');
    if (item.status === 'excluded' && !item.reasons.some((r) => ['ID_COERCION', 'LOW_BOUND', 'HARD_DENIAL'].includes(r))) reject('Exclusion requires a tested failure or hard denial.');
    if (item.status !== 'eligible') continue;
    if (item.reasons.some((r) => r !== 'MANDATORY_PASS' && r !== 'APPROVED_REUSE')) reject('Ineligible reason on a qualified candidate.');
    if (item.availability !== 'new' && (!item.approval_expires_at || Date.parse(item.approval_expires_at) < expires)) reject('Approval is missing or expired.');
    if (item.availability === 'approved_internal') {
      if (item.artifact.source !== 'internal' || item.evidence || item.reasons.some((r) => r !== 'APPROVED_REUSE')) reject('Invalid internal approval.');
      continue;
    }
    if (item.artifact.source !== 'registry' || !cell || cell.profile !== receipt.scope.profile || cell.keep_ids !== 'pass' ||
        cell.parents < 100 || cell.repetitions < 3 || !cell.independent || lowerBound(cell.passed, cell.parents) < 0.90) {
      reject('Insufficient evidence for this cell.');
    } else if (!evidenceCovers(cell, receipt.scope.profile, issued, expires)) {
      reject('Evidence does not cover the decision lifetime.');
    }
  }
  const selected = receipt.candidates.find((item) => item.artifact_id === receipt.selected_id);
  if (receipt.action === 'select' || receipt.action === 'reuse') {
    if (selected?.status !== 'eligible' || (receipt.action === 'reuse') !== (selected.availability !== 'new')) reject('Invalid selected artifact.');
  } else if (receipt.selected_id !== null) reject('An abstention cannot select an artifact.');
  if (receipt.action === 'no_match') {
    const fullyTested = receipt.candidates.length > 0 && receipt.candidates.every((item) => {
      const cell = item.evidence;
      return item.status === 'excluded' && cell && cell.independent && cell.parents >= 100 && cell.repetitions >= 3 &&
        cell.keep_ids !== 'unknown' && evidenceCovers(cell, receipt.scope.profile, issued, expires);
    });
    if (!receipt.candidate_set_complete || !fullyTested) reject('Candidate set is incomplete or stale.');
  }
  const actionReasons = {
    reuse: ['APPROVED_REUSE'], select: ['MANDATORY_PASS'], no_match: ['NO_ELIGIBLE_CANDIDATE'],
    review: ['EVIDENCE_MISSING', 'EVIDENCE_STALE', 'EVIDENCE_WITHDRAWN', 'NEEDS_INPUT', 'UNMAPPED_TASK', 'UNSUPPORTED_SOURCE'],
  };
  if (!receipt.reasons.every((r) => actionReasons[receipt.action].includes(r))) reject('Reasons disagree with selection action.');
});
export type DecisionReceipt = z.infer<typeof decisionReceipt>;

export function lowerBound(passed: number, total: number) {
  const p = passed / total;
  const z = 1.96;
  return (p + z ** 2 / (2 * total) - z * Math.sqrt(p * (1 - p) / total + z ** 2 / (4 * total ** 2))) / (1 + z ** 2 / total);
}

const admissionReasons=z.array(z.union([reason,z.enum(['DENIED_SOURCE','DENIED_PACKAGE','INTEGRITY_FAILURE','DENIED_LICENSE','MANDATORY_FAILURE','SECURITY_DENIAL','STANDING_APPROVAL','AUTHORITY_UNVERIFIED','INSTALLATION_UNVERIFIED','REMOVAL_REVIEW'])])).min(1).max(40).refine(v=>new Set(v).size===v.length);
export const admissionReceipt = z.strictObject({
  schema: z.literal('admission.v1'), scope: decisionScope, head_oid: gitOid, result: admissionResult,
  decision_id: id.nullable(), matched_decisions:z.array(id).min(2).max(128).refine(v=>new Set(v).size===v.length).optional(), reasons:admissionReasons, changes: z.array(dependencyChange).max(128),
}).refine((r) => {
  if (r.result === 'verified_noop') return !r.changes.length && r.reasons.every((code) => code === 'NO_DIRECT_CHANGE');
  if (r.result === 'allow') return r.changes.length > 0 && r.reasons.every(code=>code==='EXACT_MATCH' || code==='STANDING_APPROVAL') && (!r.reasons.includes('EXACT_MATCH') || r.decision_id!==null || !!r.matched_decisions?.length);
  return true;
});
export type AdmissionReceipt = z.infer<typeof admissionReceipt>;

/** Exportable shape schemas. The parsers above also enforce cross-field invariants. */
export function decisionJsonSchemas() {
  return { 'dependency.change.v1': z.toJSONSchema(dependencyChange), 'decision.v1': z.toJSONSchema(decisionReceipt),
    'admission.v1': z.toJSONSchema(admissionReceipt) };
}
