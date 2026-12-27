import { z } from 'zod';
import { canonicalJson, decisionScope, dependencyArtifact, registryArtifact } from './decision';
import { digest, id, importer, task, timestamp } from './shared';

const target = z.string().min(1).max(255);
const unique = <T extends z.ZodType>(schema: T) =>
  z
    .array(schema)
    .max(128)
    .refine((values) => new Set(values.map(canonicalJson)).size === values.length);
const binding = z.strictObject({
  importer,
  target,
  name: registryArtifact.shape.name,
  task,
  profile: id,
  constraints_digest: digest,
});
const approval = z
  .strictObject({
    repository: id,
    target,
    importer,
    artifact: z.union([
      registryArtifact,
      z.strictObject({
        source: z.literal('internal'),
        name: registryArtifact.shape.name,
        reference_digest: digest,
      }),
    ]),
    module_path: importer.refine((p) => p !== '.').optional(),
    expires_at: timestamp,
  })
  .refine((p) => (p.artifact.source === 'internal') === (p.module_path !== undefined));
export const rules = z.strictObject({
  registries: unique(registryArtifact.shape.registry).nullable(),
  deny_names: unique(registryArtifact.shape.name),
  deny_licenses: unique(id),
  bindings: unique(binding),
  approvals: unique(approval).nullable(),
  allow_exceptions: unique(z.literal('UNMAPPED_TASK')).nullable().optional(),
  max_age_days: z.int().min(1).max(14),
  minimum_lower_bound: z.number().min(0.9).max(1),
});
export type Rules = z.infer<typeof rules>;
export const baseline: Rules = {
  registries: null,
  deny_names: [],
  deny_licenses: [],
  bindings: [],
  approvals: null,
  max_age_days: 14,
  minimum_lower_bound: 0.9,
};
const bindingKey = (b: z.infer<typeof binding>) => canonicalJson([b.target, b.importer, b.name]);
const union = <T>(a: T[], b: T[]) => [...new Map([...a, ...b].map((v) => [canonicalJson(v), v])).values()];
function narrow<T>(
  parent: T[] | null,
  child: T[] | null,
  strict: boolean,
  covers: (parent: T, child: T) => boolean = (p, c) => canonicalJson(p) === canonicalJson(c),
) {
  if (child === null) return parent;
  if (!parent) return child;
  const allowed = child.filter((item) => parent.some((entry) => covers(entry, item)));
  if (strict && allowed.length !== child.length) throw Error('PARENT_CONSTRAINT');
  return allowed;
}
function coversApproval(parent: z.infer<typeof approval>, child: z.infer<typeof approval>) {
  return (
    parent.repository === child.repository &&
    parent.target === child.target &&
    parent.importer === child.importer &&
    parent.module_path === child.module_path &&
    canonicalJson(parent.artifact) === canonicalJson(child.artifact) &&
    Date.parse(parent.expires_at) >= Date.parse(child.expires_at)
  );
}
export function intersect(parent: Rules, child: Rules, strict = false): Rules {
  const bindings = [...parent.bindings];
  for (const b of child.bindings) {
    const inherited = bindings.find((v) => bindingKey(v) === bindingKey(b));
    if (!inherited) bindings.push(b);
    else if (strict && canonicalJson(inherited) !== canonicalJson(b)) throw Error('PARENT_BINDING');
  }
  return {
    registries: narrow(parent.registries, child.registries, strict),
    approvals: narrow(parent.approvals, child.approvals, strict, coversApproval),
    ...(parent.allow_exceptions !== undefined || child.allow_exceptions !== undefined
      ? { allow_exceptions: narrow(parent.allow_exceptions ?? null, child.allow_exceptions ?? null, strict) }
      : {}),
    deny_names: union(parent.deny_names, child.deny_names),
    deny_licenses: union(parent.deny_licenses, child.deny_licenses),
    bindings,
    max_age_days: Math.min(parent.max_age_days, child.max_age_days),
    minimum_lower_bound: Math.max(parent.minimum_lower_bound, child.minimum_lower_bound),
  };
}
const fact = z.enum(['pass', 'fail', 'unknown']);
const item = z.strictObject({
  artifact: dependencyArtifact,
  importer,
  integrity: fact,
  mandatory: fact,
  security: fact,
  license: id.nullable(),
  selection: z
    .strictObject({
      scope: decisionScope,
      action: z.enum(['select', 'reuse', 'no_match', 'review']),
      artifact: registryArtifact,
      expires_at: timestamp,
      evidence: z.enum(['current', 'missing', 'withdrawn']),
      observed_at: timestamp,
      lower_bound: z.number().min(0).max(1),
    })
    .nullable(),
});
export const policyInput = z.strictObject({
  authority: fact,
  installation: fact,
  complete: z.boolean(),
  scope: decisionScope,
  items: z.array(item).max(128),
});
export type PolicyInput = z.infer<typeof policyInput>;
type Result = 'allow' | 'deny' | 'review' | 'incomplete';
type Finding = { result: Result; reasons: string[] };
function evaluateItem(
  policy: Rules,
  scope: PolicyInput['scope'],
  i: z.infer<typeof item>,
  now: number,
): Finding {
  const a = i.artifact,
    reasons: string[] = [];
  if (a.source !== 'registry' || (policy.registries && !policy.registries.includes(a.registry)))
    reasons.push('DENIED_SOURCE');
  if (policy.deny_names.includes(a.name)) reasons.push('DENIED_PACKAGE');
  if (i.integrity === 'fail') reasons.push('INTEGRITY_FAILURE');
  if (i.license && policy.deny_licenses.includes(i.license)) reasons.push('DENIED_LICENSE');
  if (i.mandatory === 'fail') reasons.push('MANDATORY_FAILURE');
  if (i.security === 'fail') reasons.push('SECURITY_DENIAL');
  if ([i.integrity, i.mandatory, i.security].includes('unknown') || i.license === null)
    return { result: 'incomplete', reasons: [...reasons, 'NEEDS_INPUT'] };
  if (reasons.length) return { result: 'deny', reasons };
  const managed = policy.bindings.find(
    (b) => b.name === a.name && b.target === scope.target && b.importer === i.importer,
  );
  if (managed) {
    const s = i.selection;
    if (!s || s.action !== 'select' || Date.parse(s.expires_at) <= now)
      return { result: 'review', reasons: ['DECISION_REQUIRED'] };
    const expected = {
      ...scope,
      importer: i.importer,
      task: managed.task,
      profile: managed.profile,
      constraints_digest: managed.constraints_digest,
    };
    if (canonicalJson(s.scope) !== canonicalJson(expected) || canonicalJson(s.artifact) !== canonicalJson(a))
      return { result: 'deny', reasons: ['SELECTION_MISMATCH'] };
    if (s.evidence !== 'current')
      return {
        result: 'review',
        reasons: [s.evidence === 'withdrawn' ? 'EVIDENCE_WITHDRAWN' : 'EVIDENCE_MISSING'],
      };
    if (Date.parse(s.observed_at) > now || Date.parse(s.observed_at) + policy.max_age_days * 86400000 <= now)
      return { result: 'review', reasons: ['EVIDENCE_STALE'] };
    if (s.lower_bound < policy.minimum_lower_bound) return { result: 'review', reasons: ['LOW_BOUND'] };
    return { result: 'allow', reasons: ['EXACT_MATCH'] };
  }
  const approved = policy.approvals?.some(
    (p) =>
      p.target === scope.target &&
      p.repository === scope.repository &&
      p.importer === i.importer &&
      Date.parse(p.expires_at) > now &&
      canonicalJson(p.artifact) === canonicalJson(a),
  );
  return approved
    ? { result: 'allow', reasons: ['STANDING_APPROVAL'] }
    : { result: 'review', reasons: ['UNMAPPED_TASK'] };
}
export function evaluatePolicy(policy: Rules, input: PolicyInput, now = Date.now()) {
  const findings = input.items.map((i) => evaluateItem(policy, input.scope, i, now));
  const reasons = [...new Set(findings.flatMap((f) => f.reasons))];
  if (input.authority !== 'pass' || input.installation !== 'pass' || !input.complete) {
    if (input.authority !== 'pass') reasons.push('AUTHORITY_UNVERIFIED');
    if (input.installation !== 'pass') reasons.push('INSTALLATION_UNVERIFIED');
    if (!input.complete) reasons.push('INCOMPLETE_DIFF');
    return { result: 'incomplete', reasons, items: findings };
  }
  const result =
    (['incomplete', 'deny', 'review'] as const).find((s) => findings.some((f) => f.result === s)) ??
    (findings.length ? 'allow' : 'verified_noop');
  return { result, reasons: findings.length ? reasons : ['NO_DIRECT_CHANGE'], items: findings };
}
export const policyCommand = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('draft'), repository: id.nullable(), rules }),
  z.strictObject({
    op: z.literal('publish'),
    repository: id.nullable(),
    draft: z.uuid(),
    expected_revision: z.int().nonnegative(),
  }),
  z.strictObject({
    op: z.literal('simulate'),
    repository: id.nullable(),
    draft: z.uuid().nullable(),
    input: policyInput.optional(),
  }),
]);

// Changing an existing binding or permitting a previously unavailable artifact requires a second publisher.
export function weakens(previous: Rules, next: Rules) {
  const contains = <T>(list: T[], v: T) => list.some((x) => canonicalJson(x) === canonicalJson(v));
  return (
    (next.allow_exceptions ?? []).some((v) => !previous.allow_exceptions?.includes(v)) ||
    previous.max_age_days < next.max_age_days ||
    previous.minimum_lower_bound > next.minimum_lower_bound ||
    previous.deny_names.some((v) => !next.deny_names.includes(v)) ||
    previous.deny_licenses.some((v) => !next.deny_licenses.includes(v)) ||
    previous.bindings.some((v) => !contains(next.bindings, v)) ||
    (previous.registries !== null &&
      (next.registries === null || next.registries.some((v) => !previous.registries!.includes(v)))) ||
    (next.approvals ?? []).some((v) => !(previous.approvals ?? []).some((p) => coversApproval(p, v)))
  );
}
