import { z } from 'zod';
import { basis, source, usage, gap } from './contracts';
import { digest, id, revision, timestamp } from '../shared';
export const transferSpan = z.strictObject({
  span: z.uuid(),
  attempt: revision,
  segment: revision,
  decision: id,
  artifact: id,
  source,
  adapter: revision,
  model: id,
  basis,
  reason: z.enum(['start', 'assertion_failed', 'build_failed', 'repair', 'resume', 'switch', 'interrupted']),
  started_at: timestamp,
  count: z.int().min(0).max(1000),
  digest,
  gaps: z.array(gap).max(32),
});
export const transferPlan = z
  .strictObject({
    schema: z.literal('run.transfer.v1'),
    timing: z.literal('local_only'),
    spans: z.array(transferSpan).min(1).max(64),
  })
  .refine(
    (p) =>
      new Set(p.spans.map((s) => s.span)).size === p.spans.length &&
      p.spans.reduce((n, s) => n + s.count, 0) <= 1000 &&
      p.spans[0].attempt === 1 &&
      p.spans[0].segment === 1 &&
      p.spans.every(
        (s, i) =>
          !i ||
          ((s.attempt === p.spans[i - 1].attempt || s.attempt === p.spans[i - 1].attempt + 1) &&
            (s.segment === p.spans[i - 1].segment || s.segment === p.spans[i - 1].segment + 1)),
      ),
  );
export const transferEvents = z.array(z.array(usage).max(1000)).min(1).max(64);
export type TransferPlan = z.infer<typeof transferPlan>;
