import { z } from 'zod';
import { digest, id, task } from '../packages/decision-contracts/src/shared';
import { amountText } from './charge-import';
import { decimalUnits } from './run-receipt';

export const cohortDefinition = z
  .strictObject({
    task,
    runtime: id,
    source: z.enum(['claude', 'codex']),
    adapter: z.int().positive(),
    model: id,
    billing_basis: z.enum(['api', 'subscription', 'unknown']),
    constraints_digest: digest,
    complexity: z.enum(['small', 'medium', 'large']),
    currency: z.string().regex(/^[A-Z]{3}$/),
    basis: z.literal('matched_net'),
    components: z
      .array(z.enum(['model', 'tool', 'dedicated_ci']))
      .min(1)
      .max(3),
    artifacts: z.array(digest).min(2).max(5),
  })
  .refine(
    (d) =>
      new Set(d.components).size === d.components.length && new Set(d.artifacts).size === d.artifacts.length,
  );
export type CohortDefinition = z.infer<typeof cohortDefinition>;
export type Start = {
  artifact: string;
  outcome: string;
  taskOutcome: string;
  attempts: number;
  switched: boolean;
  original: string | null;
  all: string | null;
  known: string | null;
  duration: number | null;
  firstPass: boolean | null;
};
function ratio(n: bigint, denominator: number) {
  if (!denominator) return null;
  const count = BigInt(denominator);
  return amountText((n + (n < BigInt(0) ? -count : count) / BigInt(2)) / count);
}
const failures = ['abandoned', 'timed_out', 'assertion_failed', 'no_delivery', 'late', 'switched'];
const known = (s: string) => s === 'verified' || failures.includes(s);
export function summarizeCohort(def: CohortDefinition, starts: Start[], expected: number, mature: boolean) {
  const hold = (reason: string) => ({ status: 'withheld' as const, reason, options: [] });
  if (!mature) return hold('WAITING_FOR_14_DAY_OUTCOMES');
  if (expected !== starts.length || starts.some((s) => !def.artifacts.includes(s.artifact)))
    return hold('INPUTS_WITHDRAWN_OR_UNAVAILABLE');
  if (def.artifacts.some((a) => starts.filter((s) => s.artifact === a).length < 10))
    return hold('MINIMUM_TEN_STARTS_PER_OPTION');
  const options = def.artifacts.map((artifact) => {
    const rows = starts.filter((s) => s.artifact === artifact),
      successes = rows.filter((s) => s.outcome === 'verified').length,
      deliveries = rows.filter((s) => s.taskOutcome === 'verified').length;
    const sum = (money: string[]) => money.reduce((v, n) => v + decimalUnits(n), BigInt(0));
    const amounts = (field: 'all' | 'original' | 'known') =>
      rows.flatMap((s) => (s[field] === null ? [] : [s[field]!]));
    const original = amounts('original'),
      all = amounts('all'),
      knownSpend = amounts('known');
    const unknown = rows.filter((s) => !known(s.outcome)).length,
      taskUnknown = rows.filter((s) => !known(s.taskOutcome)).length;
    const complete = !unknown && original.length === rows.length;
    const completeTask = !taskUnknown && all.length === rows.length;
    const sorted = all.map(decimalUnits).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const q = (p: number) =>
      sorted.length === rows.length ? amountText(sorted[Math.ceil(p * sorted.length) - 1]) : null;
    const failed = rows.filter((s) => failures.includes(s.outcome)),
      dur = rows.flatMap((s) => (s.duration === null ? [] : [s.duration])).sort((a, b) => a - b);
    return {
      artifact,
      starts: rows.length,
      successes,
      deliveries,
      unknown,
      taskUnknown,
      pricedOriginal: original.length,
      pricedTasks: all.length,
      known: knownSpend.length ? amountText(sum(knownSpend)) : null,
      firstPass: rows.filter((s) => s.firstPass === true).length,
      unknownFirstPass: rows.filter((s) => s.firstPass === null).length,
      retries: rows.reduce((n, s) => n + Math.max(0, s.attempts - 1), 0),
      switches: rows.filter((s) => s.switched).length,
      failureSpend:
        !unknown && failed.every((s) => s.original !== null)
          ? amountText(sum(failed.map((s) => s.original!)))
          : null,
      originalPerSuccess: complete ? ratio(sum(original), successes) : null,
      taskPerDelivery: completeTask ? ratio(sum(all), deliveries) : null,
      originalSpend: complete ? amountText(sum(original)) : null,
      taskSpend: completeTask ? amountText(sum(all)) : null,
      medianRun: q(0.5),
      p90Run: q(0.9),
      medianDurationMs: dur.length === rows.length ? dur[Math.ceil(dur.length * 0.5) - 1] : null,
    };
  });
  // Withhold each comparative ratio across all candidates when any candidate lacks a required input.
  const originalComplete = options.every((o) => o.unknown === 0 && o.pricedOriginal === o.starts);
  const taskComplete = options.every((o) => o.taskUnknown === 0 && o.pricedTasks === o.starts);
  return {
    status: 'descriptive' as const,
    reason: null,
    options: options.map((o) => ({
      ...o,
      originalPerSuccess: originalComplete ? o.originalPerSuccess : null,
      taskPerDelivery: taskComplete ? o.taskPerDelivery : null,
    })),
  };
}
