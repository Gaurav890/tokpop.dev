import { z } from 'zod';
import {
  admissionReceipt,
  canonicalJson,
  decisionReceipt,
  decisionScope,
  dependencyArtifact,
  dependencyChange,
  evidence,
  lowerBound,
  type DecisionReceipt,
} from '@tokpop/decision-contracts';
import { id, timestamp, gitOid } from '@tokpop/decision-contracts/shared';
import { rules, evaluatePolicy, type PolicyInput, type Rules } from '@tokpop/decision-contracts/policy';

const day = 86_400_000;
const cell = z.strictObject({
  evidence,
  state: z.enum(['current', 'withdrawn', 'superseded']),
  // Only successful, common parents enter a paired comparison. Each parent has one median timing.
  times: z.record(id, z.number().nonnegative().finite()).refine((v) => Object.keys(v).length <= 100),
});
export const entry = z
  .strictObject({
    artifact_id: id,
    artifact: dependencyArtifact,
    availability: z.enum(['new', 'approved_direct', 'approved_internal']),
    approval_expires_at: timestamp.nullable(),
    cells: z.array(cell).max(8),
    license: id.nullable(),
    hard_denial: z.boolean(),
  })
  .refine((v) => new Set(v.cells.map((c) => c.evidence.profile)).size === v.cells.length);
export type Entry = z.infer<typeof entry>;
export const timingTable = z
  .array(
    z
      .strictObject({
        left: id,
        right: id,
        profile: id,
        parents: z.int().min(20).max(100),
        lower: z.number().finite(),
        upper: z.number().finite(),
      })
      .refine((i) => i.left !== i.right && i.lower <= i.upper),
  )
  .max(256);
export const resolutionInput = z
  .strictObject({
    scope: decisionScope,
    decision_id: id,
    issued_at: timestamp,
    profiles: z.array(id).min(1).max(8),
    policy: rules,
    entries: z.array(entry).max(64),
    set_complete: z.boolean(),
    mapped: z.boolean(),
    context_ready: z.boolean(),
    context_expires_at: timestamp.nullable(),
    timing: timingTable.optional(),
  })
  .refine(
    (i) =>
      i.profiles.includes(i.scope.profile) &&
      new Set(i.profiles).size === i.profiles.length &&
      new Set(i.entries.map((e) => e.artifact_id)).size === i.entries.length &&
      new Set(i.entries.map((e) => canonicalJson(e.artifact))).size === i.entries.length,
  );
export type Input = z.infer<typeof resolutionInput>;
type Candidate = DecisionReceipt['candidates'][number];
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export function evaluateCandidate(row: Entry, input: Input) {
  const now = Date.parse(input.issued_at),
    policy = input.policy;
  const approval = row.approval_expires_at ? Date.parse(row.approval_expires_at) : 0;
  const availability = approval > now ? row.availability : 'new';
  const chosen = input.profiles.map((p) => row.cells.find((c) => c.evidence.profile === p));
  const internal = row.artifact.source === 'internal' && availability === 'approved_internal';
  const reasons: Candidate['reasons'] = [];
  let status: Candidate['status'] = 'eligible';
  const hard =
    row.hard_denial ||
    policy.deny_names.includes(row.artifact.name) ||
    (row.license !== null && policy.deny_licenses.includes(row.license)) ||
    (row.artifact.source === 'registry' &&
      policy.registries !== null &&
      !policy.registries.includes(row.artifact.registry));
  const bounds = chosen.flatMap((c) => (c ? [lowerBound(c.evidence.passed, c.evidence.parents || 1)] : []));
  const weakest = bounds.length ? Math.min(...bounds) : 0;
  const expired = (c: NonNullable<(typeof chosen)[number]>) =>
    Math.min(
      Date.parse(c.evidence.expires_at),
      Date.parse(c.evidence.observed_at) + policy.max_age_days * day,
    );
  const fullyTested =
    !internal &&
    chosen.every(
      (c) =>
        c &&
        c.state === 'current' &&
        c.evidence.independent &&
        c.evidence.parents >= 100 &&
        c.evidence.repetitions === 3 &&
        c.evidence.keep_ids !== 'unknown' &&
        expired(c) > now &&
        Date.parse(c.evidence.observed_at) <= now,
    );
  if (hard) {
    status = 'excluded';
    reasons.push('HARD_DENIAL');
  }
  if (!internal) {
    if (chosen.some((c) => c?.state === 'withdrawn')) {
      if (!hard) status = 'withdrawn';
      reasons.push('EVIDENCE_WITHDRAWN');
    } else if (chosen.some((c) => c && (c.state === 'superseded' || expired(c) <= now))) {
      if (!hard) status = 'stale';
      reasons.push('EVIDENCE_STALE');
    } else if (row.artifact.source !== 'registry' || !fullyTested) {
      if (!hard) status = 'untested';
      reasons.push(row.artifact.source !== 'registry' ? 'UNSUPPORTED_SOURCE' : 'EVIDENCE_MISSING');
    }
    if (fullyTested && chosen.some((c) => c!.evidence.keep_ids === 'fail')) {
      status = 'excluded';
      reasons.push('ID_COERCION');
    }
    if (fullyTested && weakest < policy.minimum_lower_bound) {
      status = 'excluded';
      reasons.push('LOW_BOUND');
    }
  }
  if (!hard && status === 'eligible' && !row.license && policy.deny_licenses.length) {
    status = 'untested';
    reasons.push('NEEDS_INPUT');
  }
  if (status === 'eligible') reasons.push(availability === 'new' ? 'MANDATORY_PASS' : 'APPROVED_REUSE');
  const candidate: Candidate = {
    artifact_id: row.artifact_id,
    artifact: row.artifact,
    availability,
    approval_expires_at: availability === 'new' ? null : row.approval_expires_at,
    status,
    reasons,
    evidence: fullyTested ? chosen.find((c) => c?.evidence.profile === input.scope.profile)!.evidence : null,
  };
  const until = Math.min(
    ...chosen.flatMap((c) => (c ? [expired(c)] : [])),
    availability === 'new' ? Infinity : approval,
  );
  return { candidate, fullyTested, weakest, until, cells: chosen };
}
type Assessment = ReturnType<typeof evaluateCandidate>;
const p95 = (a: number[]) => a.sort((x, y) => x - y)[Math.ceil(a.length * 0.95) - 1];
// A paired bootstrap over independent parents. A confidence interval crossing zero leaves the tie unresolved.
export function pairedInterval(a: Record<string, number>, b: Record<string, number>) {
  const keys = Object.keys(a)
    .filter((k) => Object.hasOwn(b, k))
    .sort();
  if (keys.length < 20) return null;
  let seed = 314159;
  const deltas: number[] = [];
  for (let sample = 0; sample < 400; sample++) {
    const left = [],
      right = [];
    for (let j = 0; j < keys.length; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const key = keys[seed % keys.length];
      left.push(a[key]);
      right.push(b[key]);
    }
    deltas.push(p95(left) - p95(right));
  }
  deltas.sort((x, y) => x - y);
  return { parents: keys.length, lower: deltas[9], upper: deltas[389] };
}
function faster(a: Assessment, b: Assessment, timing: Input['timing']) {
  return a.cells.every((c, i) => {
    const other = b.cells[i];
    if (!c || !other) return false;
    const shared = timing?.find(
      (p) =>
        p.profile === c.evidence.profile &&
        ((p.left === a.candidate.artifact_id && p.right === b.candidate.artifact_id) ||
          (p.right === a.candidate.artifact_id && p.left === b.candidate.artifact_id)),
    );
    if (shared) return shared.left === a.candidate.artifact_id ? shared.upper < 0 : shared.lower > 0;
    const interval = pairedInterval(c.times, other.times);
    return interval !== null && interval.upper < 0;
  });
}
export function select(value: unknown) {
  const input = resolutionInput.parse(value);
  const now = Date.parse(input.issued_at);
  const assessments = input.entries
    .map((row) => evaluateCandidate(row, input))
    .sort((a, b) => order(canonicalJson(a.candidate.artifact), canonicalJson(b.candidate.artifact)));
  const eligible = assessments.filter((a) => a.candidate.status === 'eligible');
  const reusable = eligible.filter((a) => a.candidate.availability !== 'new');
  const pool = reusable.length ? reusable : eligible;
  const best = Math.max(...pool.map((a) => a.weakest));
  const tied = pool.filter((a) => a.weakest === best);
  const comparable = tied.filter((a) => !tied.some((b) => b !== a && faster(b, a, input.timing)));
  const contextExpiry = input.context_expires_at ? Date.parse(input.context_expires_at) : Infinity;
  const ready = input.mapped && input.context_ready && contextExpiry > now;
  const winner = ready ? comparable[0] : undefined;
  const noMatch =
    ready &&
    input.set_complete &&
    assessments.length > 0 &&
    assessments.every((a) => a.fullyTested && a.candidate.status === 'excluded');
  const action = winner ? (reusable.length ? 'reuse' : 'select') : noMatch ? 'no_match' : 'review';
  const gaps = assessments
    .flatMap((a) => a.candidate.reasons)
    .filter((r) =>
      [
        'EVIDENCE_MISSING',
        'EVIDENCE_WITHDRAWN',
        'EVIDENCE_STALE',
        'NEEDS_INPUT',
        'UNSUPPORTED_SOURCE',
      ].includes(r),
    );
  const reasons: DecisionReceipt['reasons'] =
    action === 'reuse'
      ? ['APPROVED_REUSE']
      : action === 'select'
        ? ['MANDATORY_PASS']
        : noMatch
          ? ['NO_ELIGIBLE_CANDIDATE']
          : !input.mapped
            ? ['UNMAPPED_TASK']
            : !ready
              ? ['NEEDS_INPUT']
              : gaps.length
                ? [...new Set(gaps)]
                : ['EVIDENCE_MISSING'];
  // Every eligible alternative in the receipt must cover its lifetime, including scoped reuse approvals.
  const expires = Math.min(
    now + 900_000,
    ...eligible.map((a) => a.until),
    ...(noMatch ? assessments.map((a) => a.until) : []),
    contextExpiry > now ? contextExpiry : Infinity,
  );
  const receipt = decisionReceipt.parse({
    schema: 'decision.v1',
    decision_id: input.decision_id,
    scope: input.scope,
    action,
    selected_id: winner?.candidate.artifact_id ?? null,
    candidates: assessments.map((a) => a.candidate),
    candidate_set_complete: input.set_complete,
    reasons,
    issued_at: input.issued_at,
    expires_at: new Date(expires).toISOString(),
    cost_evidence: { status: 'unqualified', release: null },
  });
  return {
    receipt,
    unresolved_tie: !!winner && comparable.length > 1,
    profiles: [...input.profiles].sort(),
    evidence: assessments.map((a) => ({
      artifact_id: a.candidate.artifact_id,
      weakest_lower_bound: a.fullyTested ? a.weakest : null,
      cells: a.cells.flatMap((c) =>
        c
          ? [
              {
                profile: c.evidence.profile,
                release: c.evidence.release,
                cell: c.evidence.cell,
                state: c.state,
                options: c.evidence.options,
                url: '/api/v2/public/evidence/' + c.evidence.release + '/' + c.evidence.cell,
                status_url:
                  '/api/v2/public/evidence/' + c.evidence.release + '/' + c.evidence.cell + '/status',
              },
            ]
          : [],
      ),
    })),
    next: {
      reuse: 'Use the approved component already present.',
      select: 'Verify the exact artifact and tested options.',
      review: 'Resolve the listed coverage or policy gaps.',
      no_match: 'Review the exclusions for the tested candidate set.',
    }[action],
  };
}
export type Resolution = ReturnType<typeof select>;
export function replay(input: Input, stored: Resolution) {
  return canonicalJson(select(input)) === canonicalJson(stored);
}
type Change = z.infer<typeof dependencyChange>;
type Facts = Pick<PolicyInput['items'][number], 'license' | 'security' | 'integrity' | 'mandatory'>;
export function admit(
  args: {
    policy: Rules;
    scope: Input['scope'];
    head_oid: string;
    diff: { status: 'complete' | 'incomplete' | 'review'; changes: Change[]; issues: string[] };
    authority: 'pass' | 'unknown' | 'fail';
    installation: 'pass' | 'unknown' | 'fail';
    facts: Record<string, Facts>;
    bindings: {
      receipt: DecisionReceipt;
      head_oid: string;
      current_releases: string[];
      required_releases?: string[];
    }[];
    now: number;
  },
  observe?: (input: PolicyInput) => void,
) {
  gitOid.parse(args.head_oid);
  const ids = new Set<string>();
  const items = args.diff.changes.map((raw) => {
    const change = dependencyChange.parse(raw);
    const artifact = (change.after ?? change.before)!.artifact;
    const managed = args.policy.bindings.find(
      (b) => b.target === args.scope.target && b.importer === change.importer && b.name === change.name,
    );
    const matches = args.bindings.filter(
      (b) =>
        b.head_oid === args.head_oid &&
        b.receipt.scope.importer === change.importer &&
        (managed
          ? b.receipt.scope.task === managed.task
          : b.receipt.candidates.some(
              (c) => c.artifact_id === b.receipt.selected_id && c.artifact.name === change.name,
            )),
    );
    const bound = matches.length === 1 ? matches[0] : undefined;
    const chosen = bound?.receipt.candidates.find((c) => c.artifact_id === bound.receipt.selected_id);
    const cell = chosen?.evidence;
    if (bound && chosen && canonicalJson(chosen.artifact) === canonicalJson(artifact))
      ids.add(bound.receipt.decision_id);
    const facts = args.facts[canonicalJson([change.importer, artifact])] ?? {
      license: null,
      security: 'unknown',
      integrity: 'unknown',
      mandatory: 'unknown',
    };
    return {
      artifact,
      importer: change.importer,
      ...facts,
      selection:
        bound && chosen?.artifact.source === 'registry' && cell && change.kind !== 'remove'
          ? {
              scope: bound.receipt.scope,
              action: bound.receipt.action,
              artifact: chosen.artifact,
              expires_at: bound.receipt.expires_at,
              evidence: [cell.release, ...(bound.required_releases ?? [])].every((r) =>
                bound.current_releases.includes(r),
              )
                ? ('current' as const)
                : ('withdrawn' as const),
              observed_at: cell.observed_at,
              lower_bound: lowerBound(cell.passed, cell.parents),
            }
          : null,
    };
  });
  const evaluation: PolicyInput = {
    scope: args.scope,
    authority: args.authority,
    installation: args.installation,
    complete: args.diff.status === 'complete' && !args.diff.issues.length,
    items,
  };
  observe?.(evaluation);
  const verdict = evaluatePolicy(args.policy, evaluation, args.now);
  const removal = args.diff.changes.some((c) => c.kind === 'remove') && verdict.result === 'allow';
  const matched = [...ids].sort();
  const receipt = admissionReceipt.parse({
    schema: 'admission.v1',
    scope: args.scope,
    head_oid: args.head_oid,
    result: removal ? 'review' : verdict.result,
    decision_id: matched.length === 1 ? matched[0] : null,
    ...(matched.length > 1 ? { matched_decisions: matched } : {}),
    changes: args.diff.changes,
    reasons: removal ? [...verdict.reasons, 'REMOVAL_REVIEW'] : verdict.reasons,
  });
  return { ...receipt, receipt, items: verdict.items, diff_issues: args.diff.issues };
}
export function replayAdmission(input: Parameters<typeof admit>[0], stored: ReturnType<typeof admit>) {
  return canonicalJson(admit(input)) === canonicalJson(stored);
}
