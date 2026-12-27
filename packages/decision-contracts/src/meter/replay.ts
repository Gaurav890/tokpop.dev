import { z } from 'zod';
import { canonicalJson } from '../shared';
import { decisionReceipt } from '../decision';
import { amount, attempt, batch, billable, MeterError, parseMeter, proof, run, segment, span,
  type Amount, type Attempt, type Gap, type MeterRun, type Proof, type Segment, type Span, type Usage } from './contracts';

const replayInput = z.strictObject({
  schema: z.literal('meter.replay.v1'), run, attempts: z.array(attempt).max(1000), segments: z.array(segment).max(1000),
  spans: z.array(span).max(10000), batches: z.array(batch).max(10000), amounts: z.array(amount).max(10000), proofs: z.array(proof).max(1000),
});
export type SourceCatalog = ReadonlyArray<Pick<Usage, 'source' | 'adapter' | 'model'>>;

function uniqueIndex<T, K>(rows: T[], key: (row: T) => K) {
  const byKey = new Map<K, T>();
  for (const row of rows) {
    if (byKey.has(key(row))) throw new MeterError('SCOPE_MISMATCH');
    byKey.set(key(row), row);
  }
  return byKey;
}

/** Revisions may arrive out of order. Conflicts and broken predecessor chains have no active total. */
function effective<T extends { rev: number }>(rows: T[], key: (row: T) => string, binding: (row: T) => string,
  conflict: 'EVENT_CONFLICT' | 'AMOUNT_CONFLICT', sequence?: (row: T) => number) {
  const history = new Map<string, Map<number, T>>();
  for (const row of rows) {
    const chain = history.get(key(row)) ?? new Map<number, T>();
    const prior = chain.get(row.rev);
    if (prior && canonicalJson(prior) !== canonicalJson(row)) throw new MeterError(conflict);
    chain.set(row.rev, row);
    history.set(key(row), chain);
  }
  return [...history.keys()].sort().map((identity) => {
    const chain = history.get(identity)!;
    const revisions = [...chain.values()].sort((a, b) => a.rev - b.rev);
    if (revisions.some((row, index) => row.rev !== index + 1)) throw new MeterError('REVISION_GAP');
    if (revisions.some((row) => binding(row) !== binding(revisions[0]))) throw new MeterError(conflict);
    if (sequence && revisions.some((row, i) => i > 0 && sequence(row) <= sequence(revisions[i - 1]))) throw new MeterError('SEQUENCE_CONFLICT');
    return revisions[revisions.length - 1];
  });
}

function safeSum(values: number[]) {
  const sum = values.reduce((total, value) => total + value, 0);
  if (!Number.isSafeInteger(sum)) throw new MeterError('OVERFLOW');
  return sum;
}

function moneySum(values: string[]) {
  if (!values.length) return null;
  const parts = values.map((value) => value.split('.'));
  const scale = Math.max(2, ...parts.map(([, fraction = '']) => fraction.length));
  const total = parts.reduce((sum, [whole, fraction = '']) => sum + BigInt(whole + fraction.padEnd(scale, '0')), BigInt(0));
  const digits = total.toString().padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function proofOutcome(r: MeterRun, record: Proof | undefined, finalArtifact: string | undefined) {
  if (!record || !r.verifier || !r.assertion_digest || !r.final_head || record.issuer !== r.verifier || record.assertion_digest !== r.assertion_digest ||
      record.tenant !== r.tenant || record.installation !== r.installation || record.repository !== r.repository || record.installation_generation !== r.installation_generation ||
      record.importer !== r.importer || record.task !== r.task || record.decision !== r.decision || record.artifact !== r.first_artifact ||
      record.artifact !== finalArtifact || record.target !== r.target || record.tested_head !== r.final_head) return 'unknown';
  const start = Date.parse(r.started_at);
  const deadline = start + 14 * 86400_000;
  const concluded = Date.parse(record.concluded_at);
  if (concluded < start || concluded > deadline) return 'unknown';
  if (record.conclusion === 'fail') return 'assertion_failed';
  if (record.conclusion !== 'pass') return 'unknown';
  const delivery = record.delivery;
  if (!delivery) return 'awaiting_merge';
  if (delivery.lineage !== 'exact' || delivery.head !== r.final_head || delivery.artifact !== record.artifact || Date.parse(delivery.landed_at) < start) return 'unknown';
  return Date.parse(delivery.landed_at) <= deadline ? 'verified' : 'late';
}

type PriceBasis = 'matched' | 'customer_estimate' | 'standardized';

function summarizeAmounts(attempts: Attempt[], amounts: Amount[], bases: PriceBasis[]) {
  const selected: Amount[] = [];
  let complete = attempts.length > 0;
  const rows = amounts.filter((a) => bases.some((basis) => basis === a.basis));
  const components = new Set(attempts.flatMap((a) => a.components));
  for (const component of components) {
    const required = attempts.filter((a) => a.components.includes(component));
    const scoped = rows.filter((a) => a.component === component);
    const candidates = new Map<number | null, Amount[]>();
    for (const basis of bases) {
      const scopeRows = scoped.filter((a) => a.basis === basis);
      const ids = new Set(scopeRows.map((a) => a.attempt));
      if (ids.size !== scopeRows.length || (ids.has(null) && ids.size > 1)) throw new MeterError('AMOUNT_CONFLICT');
      for (const row of scopeRows) candidates.set(row.attempt, [...(candidates.get(row.attempt) ?? []), row]);
    }
    const best = (attempt: number | null) => {
      const options = candidates.get(attempt) ?? [];
      return options.find((a) => a.coverage === 'complete') ?? options[0];
    };
    const whole = best(null);
    const perAttempt = required.map((a) => best(a.attempt));
    const fullySplit = perAttempt.every((a) => a?.coverage === 'complete');
    // A run-wide source can establish a component total without an attempt allocation.
    if (whole && (whole.basis === 'matched' && whole.coverage === 'complete' || !fullySplit)) {
      selected.push(whole);
      if (whole.coverage !== 'complete') complete = false;
    } else {
      selected.push(...perAttempt.filter((a): a is Amount => a !== undefined));
      if (!fullySplit) complete = false;
    }
  }
  const knownSubtotal = moneySum(selected.flatMap((a) => a.value === null ? [] : [a.value]));
  return { knownSubtotal, total: complete ? knownSubtotal : null, hasEstimate: selected.some((a) => a.basis !== 'matched') };
}

function pricesFor(attempts: Attempt[], rows: Amount[], closed: boolean) {
  const subtotal = (bases: PriceBasis[]) => {
    const summary = summarizeAmounts(attempts, rows, bases);
    return { knownSubtotal: summary.knownSubtotal, total: closed ? summary.total : null };
  };
  const preferred = summarizeAmounts(attempts, rows, ['matched', 'customer_estimate']);
  const total = closed ? preferred.total : null;
  return { actual: subtotal(['matched']), estimate: subtotal(['customer_estimate']), standardized: subtotal(['standardized']),
    metered: { total, knownSubtotal: preferred.knownSubtotal, basis: total === null ? 'partial' : preferred.hasEstimate ? 'includes_estimates' : 'matched' } };
}

function validateSelections(r: MeterRun, segments: Segment[], choices: readonly unknown[]) {
  const receipts = uniqueIndex(choices.map((choice) => parseMeter(decisionReceipt, choice)), (d) => d.decision_id);
  for (const s of segments) {
    const start = Date.parse(s.started_at);
    if (start < Date.parse(r.started_at) || (s.segment === 1 && start !== Date.parse(r.started_at))) throw new MeterError('SCOPE_MISMATCH');
    const decision = receipts.get(s.decision);
    if (r.tenant === null && !decision) continue;
    if (!decision || (decision.action !== 'select' && decision.action !== 'reuse')) throw new MeterError('SCOPE_MISMATCH');
    const scope = decision.scope;
    const choice = decision.candidates.find((c) => c.artifact_id === decision.selected_id);
    if (!choice || s.artifact !== choice.artifact_id || canonicalJson(s.identity) !== canonicalJson(choice.artifact) ||
        scope.tenant !== r.tenant || scope.installation !== r.installation || scope.generation !== r.installation_generation ||
        scope.repository !== r.repository || scope.importer !== r.importer || scope.target !== r.target || scope.task !== r.task || scope.profile !== r.profile ||
        start < Date.parse(decision.issued_at) || start >= Date.parse(decision.expires_at)) throw new MeterError('SCOPE_MISMATCH');
  }
}

/** Pure replay of normalized inputs. Trust in proof and charge sources is established by their respective importers. */
export function replayMetering(input: unknown, catalog: SourceCatalog, choices: readonly unknown[] = []) {
  const data = parseMeter(replayInput, input);
  const r = data.run;
  if (!r.consent.local_capture) throw new MeterError('NO_CONSENT');
  for (const row of [...data.segments, ...data.attempts, ...data.spans, ...data.batches, ...data.amounts, ...data.proofs]) {
    if (row.run !== r.run) throw new MeterError('SCOPE_MISMATCH');
  }
  const segments = uniqueIndex(data.segments, (s) => s.segment);
  validateSelections(r, data.segments, choices);
  const attempts = uniqueIndex(data.attempts, (a) => a.attempt);
  const spans = uniqueIndex(data.spans, (s) => s.span);
  if (segments.get(1)?.artifact !== r.first_artifact || segments.get(1)?.decision !== r.decision ||
      data.attempts.some((a) => !segments.has(a.segment))) throw new MeterError('SCOPE_MISMATCH');
  const streams = new Map<string, Span[]>();
  for (const s of spans.values()) {
    if (attempts.get(s.attempt)?.segment !== s.segment || !attempts.get(s.attempt)?.components.includes('model')) throw new MeterError('SCOPE_MISMATCH');
    if (!catalog.some((key) => key.source === s.source && key.model === s.model && key.adapter === s.adapter)) throw new MeterError('UNSUPPORTED_MODEL');
    const prior = streams.get(s.stream) ?? [];
    prior.push(s);
    streams.set(s.stream, prior);
  }
  const missingBefore = new Set<string>();
  for (const ranges of streams.values()) {
    ranges.sort((a, b) => a.first - b.first);
    for (let i = 1; i < ranges.length; i++) {
      const previousEnd = ranges[i - 1].last;
      if (previousEnd === null || ranges[i].first <= previousEnd) throw new MeterError('SEQUENCE_CONFLICT');
      if (ranges[i].first - previousEnd > 1) missingBefore.add(ranges[i].span);
    }
  }
  const batches = new Map<string, string>();
  const sequences = new Map<string, string>();
  const observations: (Usage & { stream: string })[] = [];
  const seenPerSpan = new Map<string, number>();
  for (const b of data.batches) {
    if (!streams.has(b.stream) || b.grant_revision !== r.consent.grant_revision) throw new MeterError('SCOPE_MISMATCH');
    const key = `${b.stream}:${b.batch}`;
    const body = canonicalJson(b);
    if (batches.has(key)) {
      if (batches.get(key) !== body) throw new MeterError('EVENT_CONFLICT');
      continue;
    }
    batches.set(key, body);
    for (const e of b.events) {
      const s = spans.get(e.span);
      if (!s || s.stream !== b.stream || s.attempt !== e.attempt || s.segment !== e.segment || s.basis !== e.basis ||
          e.seq < s.first || e.seq > (s.last ?? Infinity) || s.source !== e.source || s.adapter !== e.adapter || s.model !== e.model ||
          Date.parse(e.time_bucket_utc) < Date.parse(segments.get(s.segment)!.started_at)) throw new MeterError('SCOPE_MISMATCH');
      const seqKey = `${s.stream}:${e.seq}`;
      const identity = `${e.event}:${e.rev}`;
      if (sequences.has(seqKey) && sequences.get(seqKey) !== identity) throw new MeterError('SEQUENCE_CONFLICT');
      if (!sequences.has(seqKey)) seenPerSpan.set(e.span, (seenPerSpan.get(e.span) ?? 0) + 1);
      sequences.set(seqKey, identity);
      observations.push({ ...e, stream: s.stream });
    }
  }
  const active = effective(observations, (e) => `${e.stream}:${e.event}`, (e) => e.span, 'EVENT_CONFLICT', (e) => e.seq);
  const unpriced = new Set<number>();
  const partial = new Set<number>();
  const summaries = [...attempts.values()].sort((a, b) => a.attempt - b.attempt).map((a) => {
    const mySpans = data.spans.filter((s) => s.attempt === a.attempt);
    const gapCodes = new Set<Gap>();
    if (!mySpans.length && a.components.includes('model')) gapCodes.add('MISSING_RANGE');
    for (const s of mySpans) {
      for (const code of s.gap_codes) gapCodes.add(code);
      if (missingBefore.has(s.span)) gapCodes.add('MISSING_RANGE');
      if (s.last === null) gapCodes.add('OPEN_SPAN');
      else if ((seenPerSpan.get(s.span) ?? 0) !== s.last - s.first + 1) gapCodes.add('MISSING_RANGE');
      if (s.basis !== 'api') unpriced.add(a.attempt);
    }
    const events = active.filter((e) => e.attempt === a.attempt);
    for (const e of events) {
      for (const code of e.gap_codes) gapCodes.add(code);
      if (!e.rate_key) unpriced.add(a.attempt);
    }
    if (a.state === 'active') gapCodes.add('OPEN_SPAN');
    if (gapCodes.size) { unpriced.add(a.attempt); partial.add(a.attempt); }
    const knownTokens = safeSum(events.flatMap((e) => billable.map((key) => e.units[key] ?? 0)));
    return { attempt: a.attempt, state: a.state, uniqueEvents: events.length, knownTokens, tokens: gapCodes.size ? null : knownTokens, gaps: [...gapCodes].sort() };
  });
  const amounts = effective(data.amounts, (a) => a.line, (a) => canonicalJson([a.attempt, a.component, a.currency, a.source_ref]), 'AMOUNT_CONFLICT');
  const matchedSources = new Set<string>();
  for (const a of amounts) {
    if (a.currency !== r.currency || (a.attempt !== null && !attempts.has(a.attempt))) throw new MeterError('SCOPE_MISMATCH');
    if (a.component !== 'labor' && a.component !== 'allocation') {
      const component = a.component;
      if (!data.attempts.some((item) => (a.attempt === null || a.attempt === item.attempt) && item.components.includes(component))) throw new MeterError('SCOPE_MISMATCH');
    }
    if (a.basis === 'matched') {
      if (matchedSources.has(a.source_ref)) throw new MeterError('AMOUNT_CONFLICT');
      matchedSources.add(a.source_ref);
    }
  }
  const proofs = effective(data.proofs, (p) => p.proof, (p) => p.run, 'EVENT_CONFLICT');
  const knownTokens = safeSum(summaries.map((a) => a.knownTokens));
  const finalSegment = segments.get(Math.max(...segments.keys()));
  const priced = amounts.filter((a) => {
    if (a.component !== 'model' || !['customer_estimate', 'standardized'].includes(a.basis)) return true;
    const inScope = (n: number) => a.attempt === null || a.attempt === n;
    if ([...unpriced].some(inScope)) return false;
    const expected = active.filter((e) => inScope(e.attempt));
    const refs = new Set(a.usage_refs.map((ref) => `${ref.stream}:${ref.event}:${ref.rev}`));
    return refs.size === a.usage_refs.length && refs.size === expected.length && expected.every((e) =>
      refs.has(`${e.stream}:${e.event}:${e.rev}`) && (a.basis === 'standardized' || e.rate_key === a.source_revision));
  });
  const closed = r.state !== 'created' && r.state !== 'active' && !data.attempts.some((a) => a.state === 'active');
  const attemptReceipts = summaries.map((a) => ({ ...a, ...pricesFor([attempts.get(a.attempt)!], priced.filter((row) => row.attempt === a.attempt), a.state !== 'active') }));
  return { run: r.run, currency: r.currency, segments: [...segments.values()].sort((a, b) => a.segment - b.segment), attempts: attemptReceipts, amounts, knownTokens,
    tokens: !summaries.length || partial.size ? null : knownTokens, ...pricesFor(data.attempts, priced, closed),
    outcome: proofOutcome(r, proofs.length === 1 ? proofs[0] : undefined, finalSegment?.artifact) };
}
