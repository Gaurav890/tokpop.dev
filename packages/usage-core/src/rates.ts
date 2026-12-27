import { createHash } from 'node:crypto';
import { z } from 'zod';
import { usage, source, billable, type Usage } from '@tokpop/decision-contracts/meter';
import { canonicalJson, id, timestamp, revision } from '@tokpop/decision-contracts/shared';
import { componentCharge, decimalCharge } from './index.mjs';

const rate = z.string().regex(/^(0|[1-9]\d{0,11})(\.\d{1,12})?$/);
const dimensions = z.strictObject({
  tier: id.nullable(),
  channel: id.nullable(),
  region: id.nullable(),
  context_band: id.nullable(),
});
export const rateCard = z
  .strictObject({
    id,
    source,
    adapter: revision,
    model: id,
    from: timestamp,
    until: timestamp,
    dimensions,
    per_million: z.strictObject({
      uncached: rate.nullable(),
      read: rate.nullable(),
      write_5m: rate.nullable(),
      write_1h: rate.nullable(),
      output: rate.nullable(),
    }),
  })
  .refine(
    (c) =>
      Date.parse(c.from) < Date.parse(c.until) &&
      (c.adapter === 1 || (c.source === 'codex' && c.adapter === 2)),
  );
export const rateCatalog = z
  .strictObject({
    schema: z.literal('rates.v1'),
    revision: id,
    tenant: id.nullable(),
    basis: z.enum(['customer_estimate', 'standardized']),
    currency: z.string().regex(/^[A-Z]{3}$/),
    source_reference: id,
    cards: z.array(rateCard).min(1).max(512),
  })
  .refine((c) => (c.basis === 'standardized') === (c.tenant === null))
  .refine((c) => new Set(c.cards.map((v) => v.id)).size === c.cards.length);
export type RateCatalog = z.infer<typeof rateCatalog>;
export const catalogDigest = (catalog: RateCatalog) =>
  createHash('sha256')
    .update(canonicalJson(rateCatalog.parse(catalog)))
    .digest('hex');
type Window = { from: string; until: string | null };
type Context = Partial<Record<keyof z.infer<typeof dimensions>, string>>;
export function valueUsage(
  rawCatalog: unknown,
  events: Usage[],
  windows: Record<string, Window>,
  options: {
    tenant: string | null;
    dimensions?: Context;
    complete: boolean;
    bySpan?: Record<string, Context>;
  },
) {
  const catalog = rateCatalog.parse(rawCatalog);
  if (catalog.tenant !== null && options.tenant !== catalog.tenant) throw Error('RATE_SCOPE_MISMATCH');
  const history = new Map<string, Map<number, Usage>>(),
    sequences = new Map<string, string>();
  for (const raw of events) {
    const e = usage.parse(raw),
      key = canonicalJson([e.span, e.event]),
      sequence = canonicalJson([e.span, e.seq]);
    const chain = history.get(key) ?? new Map<number, Usage>();
    if (
      (chain.has(e.rev) && canonicalJson(chain.get(e.rev)) !== canonicalJson(e)) ||
      (sequences.has(sequence) && sequences.get(sequence) !== canonicalJson([key, e.rev]))
    )
      throw Error('EVENT_CONFLICT');
    chain.set(e.rev, e);
    history.set(key, chain);
    sequences.set(sequence, canonicalJson([key, e.rev]));
  }
  const lines: {
    span: string;
    event: string;
    revision: number;
    attempt: number;
    card: string | null;
    known: string | null;
    amount: string | null;
    gaps: string[];
    components: Record<string, string | null>;
  }[] = [];
  let total = BigInt(0),
    any = false,
    complete = options.complete && history.size > 0;
  for (const key of [...history.keys()].sort()) {
    const revisions = [...history.get(key)!.values()].sort((a, b) => a.rev - b.rev),
      e = revisions.at(-1)!;
    const identity = (v: Usage) =>
      canonicalJson([v.span, v.attempt, v.segment, v.model, v.source, v.adapter, v.basis, v.time_bucket_utc]);
    if (
      revisions.some(
        (v, i) =>
          v.rev !== i + 1 ||
          (i > 0 && (v.seq <= revisions[i - 1].seq || identity(v) !== identity(revisions[0]))),
      )
    )
      throw Error('REVISION_GAP');
    const gaps = new Set<string>(e.gap_codes),
      window = windows[e.span],
      start = Date.parse(window?.from ?? ''),
      end = Date.parse(window?.until ?? '');
    const dimensions = options.bySpan?.[e.span] ?? options.dimensions ?? {};
    const possible = catalog.cards.filter(
      (c) =>
        c.source === e.source &&
        c.model === e.model &&
        c.adapter === e.adapter &&
        Date.parse(c.from) <= start &&
        end < Date.parse(c.until) &&
        Object.entries(c.dimensions).every(
          ([k, v]) =>
            v === null ||
            dimensions[k as keyof Context] === undefined ||
            dimensions[k as keyof Context] === v,
        ),
    );
    const missingDimension = possible.some((c) =>
      Object.entries(c.dimensions).some(
        ([k, v]) => v !== null && dimensions[k as keyof Context] === undefined,
      ),
    );
    const card = possible.length === 1 && !missingDimension ? possible[0] : null;
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      end < start ||
      Date.parse(e.time_bucket_utc) < start ||
      Date.parse(e.time_bucket_utc) > end
    )
      gaps.add('UNKNOWN_TIME_WINDOW');
    if (!card)
      gaps.add(
        missingDimension ? 'UNKNOWN_TARIFF_DIMENSION' : possible.length ? 'AMBIGUOUS_RATE' : 'UNKNOWN_RATE',
      );
    if (catalog.basis === 'customer_estimate' && e.basis !== 'api')
      gaps.add(e.basis === 'subscription' ? 'SHARED_SUBSCRIPTION' : 'UNKNOWN_BILLING_BASIS');
    let known = false,
      sum = BigInt(0);
    const components: Record<string, string | null> = {};
    const usable = !!card && e.coverage !== 'unknown' && [...gaps].every((v) => v === 'MISSING_COUNTER');
    for (const unit of billable) {
      const cost = usable && card ? componentCharge(e.units[unit], card.per_million[unit]) : null;
      if (cost === null && usable) gaps.add(e.units[unit] === null ? 'MISSING_COUNTER' : 'UNKNOWN_RATE');
      components[unit] = cost === null ? null : decimalCharge(cost);
      if (cost !== null) {
        known = true;
        sum += cost;
      }
    }
    if (known && decimalCharge(sum) === null) throw Error('AMOUNT_OVERFLOW');
    if (known) {
      any = true;
      total += sum;
    }
    const full = known && e.coverage === 'complete' && !gaps.size;
    if (!full) complete = false;
    lines.push({
      span: e.span,
      event: e.event,
      revision: e.rev,
      attempt: e.attempt,
      card: card?.id ?? null,
      known: known ? decimalCharge(sum) : null,
      amount: full ? decimalCharge(sum) : null,
      gaps: [...gaps].sort(),
      components,
    });
  }
  if (any && decimalCharge(total) === null) throw Error('AMOUNT_OVERFLOW');
  return {
    schema: 'rate.valuation.v1',
    basis: catalog.basis,
    currency: catalog.currency,
    revision: catalog.revision,
    catalog_digest: catalogDigest(catalog),
    source_reference: catalog.source_reference,
    coverage: complete ? 'complete' : any ? 'partial' : 'unknown',
    known_amount: any ? decimalCharge(total) : null,
    amount: complete ? decimalCharge(total) : null,
    actual: null,
    lines,
  };
}
