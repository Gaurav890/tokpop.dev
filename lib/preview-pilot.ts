import { z } from 'zod';

const dayMs = 86_400_000;
const timestamp = z.iso.datetime({ precision: 0 });
const reference = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const count = z.int().nonnegative();
const minutes = z.number().finite().min(0).max(10_000_000);
const evidence = z.enum(['fixture', 'participant']);
export const pilotTerms = z
  .discriminatedUnion('status', [
    z.strictObject({
      status: z.enum(['proposed', 'declined', 'withdrawn']),
      evidence,
      scope: reference.nullable(),
      termsRecord: reference.nullable(),
      acceptedAt: timestamp.nullable(),
      startsAt: timestamp.nullable(),
      expiresAt: timestamp.nullable(),
    }),
    z.strictObject({
      status: z.literal('accepted'),
      evidence,
      scope: reference,
      termsRecord: reference,
      acceptedAt: timestamp,
      startsAt: timestamp,
      expiresAt: timestamp,
    }),
  ])
  .superRefine((t, c) => {
    if (
      t.status === 'accepted' &&
      (t.acceptedAt > t.startsAt ||
        t.startsAt >= t.expiresAt ||
        (t.evidence === 'participant' && Date.parse(t.acceptedAt) > Date.now()))
    )
      c.addIssue({ code: 'custom', message: 'Invalid acceptance or approved window' });
  });
export const pilotBaseline = z.strictObject({
  scope: reference,
  recordedAt: timestamp,
  eligible: count.nullable(),
  reviewMinutes: minutes.nullable(),
  record: reference.nullable(),
});
const change = z
  .strictObject({
    id: reference,
    at: timestamp,
    decision: z.enum(['allow', 'block', 'unknown']),
    reviewOrder: z.int().positive().nullable(),
    blockLabel: z.enum(['necessary', 'unnecessary', 'unresolved']).nullable(),
    reviewMinutes: minutes.nullable(),
    exceptionMinutes: minutes.nullable(),
  })
  .superRefine((r, c) => {
    if (r.blockLabel !== null && (r.decision !== 'block' || r.reviewOrder === null))
      c.addIssue({ code: 'custom', message: 'Only a reviewed prospective block can carry a customer label' });
  });
export const pilotWindow = z.strictObject({
  scope: reference,
  through: timestamp,
  eligible: count.nullable(),
  changes: z.array(change),
  supportMinutes: minutes.nullable(),
  objections: count.nullable(),
  feedbackRecord: reference.nullable(),
  benefitRecord: reference.nullable(),
  unresolvedHardMisses: count.nullable(),
  unexplainedGreen: count.nullable(),
  tenantExposures: count.nullable(),
  openProvenanceCases: count.nullable(),
  voluntaryMeasurement: z.enum(['verified', 'declined', 'unavailable', 'pending']),
});

export type PilotTerms = z.infer<typeof pilotTerms>;
export const blankTerms: PilotTerms = {
  status: 'proposed',
  evidence: 'participant',
  scope: null,
  termsRecord: null,
  acceptedAt: null,
  startsAt: null,
  expiresAt: null,
};
export function inactivePilot(terms: PilotTerms) {
  return { state: terms.status, evidence: terms.evidence, release: 'pending' } as const;
}
export function reportPilot(t: unknown, b: unknown, w: unknown) {
  const terms = pilotTerms.parse(t);
  if (terms.status !== 'accepted') return inactivePilot(terms);
  const { scope, startsAt, expiresAt } = terms;
  const baseline = pilotBaseline.parse(b),
    window = pilotWindow.parse(w);
  if (
    scope !== baseline.scope ||
    scope !== window.scope ||
    baseline.recordedAt > startsAt ||
    window.through < startsAt ||
    window.through > expiresAt ||
    (terms.evidence === 'participant' && Date.parse(window.through) > Date.now())
  )
    throw Error('Report falls outside its approved scope or window');
  const changes = window.changes;
  if (
    changes.some((c) => c.at < startsAt || c.at >= window.through) ||
    new Set(changes.map((c) => c.id)).size !== changes.length
  )
    throw Error('Duplicate or out-of-window change');
  if (window.eligible !== null && changes.length > window.eligible)
    throw Error('More observed changes than eligible changes');
  const days = Math.floor((Date.parse(window.through) - Date.parse(startsAt)) / dayMs);
  const reviewed = changes.filter((c) => c.reviewOrder !== null);
  const positions = new Set(reviewed.map((c) => c.reviewOrder!));
  if (positions.size !== reviewed.length) throw Error('Duplicate customer review position');
  const incompleteSequence = reviewed.some((c) => c.reviewOrder! > reviewed.length);
  const firstTwenty = reviewed.filter((c) => c.reviewOrder! <= 20);
  const blocks = changes.filter((c) => c.decision === 'block');
  const unresolved = blocks.filter((c) => c.blockLabel === null || c.blockLabel === 'unresolved').length;
  const unnecessary = firstTwenty.filter((c) => c.blockLabel === 'unnecessary').length;
  const missing = window.eligible === null ? null : window.eligible - changes.length;
  const incidents = [
    window.unresolvedHardMisses,
    window.unexplainedGreen,
    window.tenantExposures,
    window.openProvenanceCases,
  ];
  const baselineComplete =
    baseline.record !== null &&
    baseline.eligible !== null &&
    baseline.eligible > 0 &&
    baseline.reviewMinutes !== null;
  const timingComplete =
    missing === 0 &&
    reviewed.length === changes.length &&
    window.supportMinutes !== null &&
    changes.every((c) => c.reviewMinutes !== null && c.exceptionMinutes !== null);
  const net =
    baselineComplete && timingComplete && changes.length > 0
      ? (baseline.reviewMinutes! / baseline.eligible!) * changes.length -
        changes.reduce((sum, c) => sum + c.reviewMinutes! + c.exceptionMinutes!, window.supportMinutes!)
      : null;
  const needs: string[] = [];
  if (days < 14) needs.push('14_elapsed_days');
  if (window.eligible === null || window.eligible < 20) needs.push('20_eligible_changes');
  if (missing !== 0) needs.push('complete_denominator');
  if (reviewed.length !== changes.length || unresolved > 0) needs.push('customer_annotations');
  if (incompleteSequence) needs.push('review_sequence');
  if (!baselineComplete) needs.push('measured_baseline');
  if (net === null) needs.push('comparable_time_including_exceptions_and_support');
  if (incidents.some((n) => n === null)) needs.push('trust_review');
  if (!window.benefitRecord) needs.push('documented_benefit');
  if (window.objections === null || !window.feedbackRecord) needs.push('reviewer_feedback');
  const state =
    incidents.some((n) => n !== null && n > 0) || unnecessary > 1
      ? 'stop_for_review'
      : days < 14 || (window.eligible !== null && window.eligible < 20)
        ? 'extend_window'
        : needs.length
          ? 'await_evidence'
          : 'ready_for_owner_review';
  return {
    state,
    evidence: terms.evidence,
    release: 'pending',
    days,
    eligible: window.eligible,
    observed: changes.length,
    missing,
    reviewed: reviewed.length,
    firstReviewed: firstTwenty.length,
    unnecessaryInFirstTwenty: unnecessary,
    blocks: blocks.length,
    necessary: blocks.filter((c) => c.blockLabel === 'necessary').length,
    unnecessary: blocks.filter((c) => c.blockLabel === 'unnecessary').length,
    unresolved,
    unknownDecisions: changes.filter((c) => c.decision === 'unknown').length,
    trust: {
      unresolvedHardMisses: window.unresolvedHardMisses,
      unexplainedGreen: window.unexplainedGreen,
      tenantExposures: window.tenantExposures,
      openProvenanceCases: window.openProvenanceCases,
    },
    estimatedNetMinutes: net === null ? null : Math.round(net * 100) / 100,
    objections: window.objections,
    voluntaryMeasurement: window.voluntaryMeasurement,
    needs,
  };
}
