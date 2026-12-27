import { expect, it } from 'vitest';
import fixture from '../../fixtures/v1/meter-replay.json';
import decisions from '../../fixtures/v1/decision-vectors.json';
import { batch, decodeBatch, meterJsonSchemas, parseMeter, replayMetering } from './index';

const catalog = [{ source: 'claude' as const, adapter: 1, model: 'demo-a' }];
const choice = { ...decisions.envelope, action: 'select', selected_id: 'art_A310', candidates: [decisions.candidates.eligible, decisions.candidates.excluded],
  candidate_set_complete: true, reasons: ['MANDATORY_PASS'] };
const replay = (input: unknown) => replayMetering(input, catalog, [choice]);
const matched = () => fixture.amounts.map((line) => ({ ...line, basis: 'matched', line: `bill-${line.line}`,
  source_ref: `statement-${line.line}`, source_revision: 'statement-1', settled: true, exclusive: true }));

it('replays both attempts, preserves their costs and keeps the bill independent of delivery', () => {
  const result = replay(fixture);
  expect(result.attempts.map((a) => [a.state, a.tokens])).toEqual([['failed', 160000], ['passed', 110000]]);
  expect(result.tokens).toBe(270000);
  expect(result.attempts.map((a) => a.estimate.total)).toEqual(['0.46', '0.26']);
  // Fixture rates are expressed in half-dollars per million, with explicit zero cache writes.
  const modelCents = fixture.batches.map(({ events: [e] }) => (4 * e.units.uncached + e.units.read + 20 * e.units.output) / 20000);
  expect(modelCents).toEqual([42, 24]);
  expect(result.amounts.filter((a) => a.component === 'model').map((a) => a.value).sort()).toEqual(['0.24','0.42']);
  expect(result.estimate.total).toBe('0.72');
  expect(result.actual.total).toBeNull();
  expect(result.outcome).toBe('verified');
  const billed = replay({ ...fixture, amounts: [...fixture.amounts, ...matched()] });
  expect(billed.actual.total).toBe('0.72');
  expect(billed.estimate.total).toBe('0.72');
  const mixed = replay({ ...fixture, amounts: [...fixture.amounts.filter((a) => a.component === 'model'), ...matched().filter((a) => a.component === 'dedicated_ci')] });
  expect(mixed.metered).toEqual({ total: '0.72', knownSubtotal: '0.72', basis: 'includes_estimates' });
  expect(mixed.actual.total).toBeNull();
  const pending = replay({ ...fixture, proofs: [], amounts: matched() });
  expect(pending.outcome).toBe('unknown');
  expect(pending.actual.total).toBe('0.72');
});

it('counts a repeated delivery once and retains a distinct retry even with identical counters', () => {
  const copy = structuredClone(fixture);
  copy.batches[1].events[0].units = copy.batches[0].events[0].units;
  const [first] = copy.batches;
  copy.batches.push(first, { ...first, batch: 'redelivery' });
  expect(replay(copy).tokens).toBe(320000);
  expect(replay(copy).attempts.map((a) => a.uniqueEvents)).toEqual([1, 1]);
  const conflicting = structuredClone(first);
  conflicting.events[0].units.uncached++;
  for (const batchKey of [first.batch, 'conflict']) {
    expect(() => replay({ ...fixture, batches: [...fixture.batches, { ...conflicting, batch: batchKey }] })).toThrow('EVENT_CONFLICT');
  }
});

it('replaces corrected observations and bill lines exactly once regardless of delivery order', () => {
  const first = fixture.batches[0];
  const replacement = { ...first, batch: 'correction', first: 2, last: 2, events: [{ ...first.events[0], rev: 2, seq: 2, supersedes: 1,
    units: { ...first.events[0].units, uncached: 100001 } }] };
  const bills = matched();
  const revised = { ...bills[0], rev: 2, supersedes: 1, value: '0.385', source_revision: 'statement-2' };
  const data = { ...fixture, spans: [{ ...fixture.spans[0], last: 2 }, fixture.spans[1]], batches: [replacement, ...fixture.batches, replacement], amounts: [revised, ...bills, revised] };
  expect(replay(data)).toMatchObject({ tokens: 270001, actual: { total: '0.685' } });
  expect(replay({ ...data, amounts: fixture.amounts }).estimate.total).toBeNull();
  expect(() => replay({ ...data, batches: [replacement, fixture.batches[1]] })).toThrow('REVISION_GAP');
  expect(() => replay({ ...data, amounts: [...bills, { ...bills[0], value: '0.99' }] })).toThrow('AMOUNT_CONFLICT');
  expect(() => replay({ ...data, amounts: [...bills, { ...bills[0], line: 'same-source' }] })).toThrow('AMOUNT_CONFLICT');
});

it('preserves observed subscription units, known CI charges and unknown complete dollars', () => {
  const data = structuredClone(fixture);
  data.spans.forEach((s) => { s.basis = 'subscription'; });
  data.batches.forEach((b) => { b.events[0].basis = 'subscription'; });
  const result = replay({ ...data, amounts: [...data.amounts, ...matched().filter((a) => a.component === 'dedicated_ci')] });
  expect(result.tokens).toBe(270000);
  expect(result.actual).toEqual({ knownSubtotal: '0.06', total: null });
  expect(result.estimate).toEqual({ knownSubtotal: '0.06', total: null });
});

it('preserves known subtotals when observations are missing, partial or open', () => {
  const data = { ...fixture, batches: [fixture.batches[1]], amounts: matched().filter((a) => !(a.attempt === 1 && a.component === 'model')) };
  expect(replay(data)).toMatchObject({ tokens: null, knownTokens: 110000, actual: { total: null, knownSubtotal: '0.30' } });
  expect(replay({ ...fixture, spans: [{ ...fixture.spans[0], last: null }, fixture.spans[1]] }).estimate.total).toBeNull();
  const b = fixture.batches[0];
  const e = b.events[0];
  expect(replay({ ...fixture, batches: [{ ...b, events: [{ ...e, units: { ...e.units, read: null }, coverage: 'partial', gap_codes: ['MISSING_COUNTER'] }] }, fixture.batches[1]] }))
    .toMatchObject({ tokens: null, knownTokens: 230000, estimate: { knownSubtotal: '0.30' } });
});

it('separates run-level matched charges, zero, unavailable, and currencies', () => {
  const bills = matched();
  expect(replay({ ...fixture, amounts: [...bills.filter((a) => a.component === 'dedicated_ci'), { ...bills[0], attempt: null, value: '0.60' }] }).actual.total).toBe('0.66');
  expect(replay({ ...fixture, amounts: bills.map((a) => ({ ...a, value: '0' })) }).actual.total).toBe('0.00');
  expect(() => replay({ ...fixture, amounts: [...bills, { ...bills[0], attempt: null, line: 'whole', source_ref: 'whole' }] })).toThrow('AMOUNT_CONFLICT');
  expect(() => replay({ ...fixture, amounts: [{ ...bills[0], currency: 'EUR' }] })).toThrow('SCOPE_MISMATCH');
  for (const change of [{ exclusive: false }, { settled: false }, { value: null }, { value: 'NaN' }]) {
    expect(() => replay({ ...fixture, amounts: [{ ...bills[0], ...change }] })).toThrow('INVALID_SHAPE');
  }
});

it('requires the registered assertion, exact artifact, final tree and in-window merge', () => {
  const record = fixture.proofs[0];
  for (const change of [{ issuer: 'other' }, { assertion_digest: 'a'.repeat(64) }, { tested_head: 'c'.repeat(40) }, { target: 'other' },
    { artifact: 'art_other' }, { conclusion: 'neutral' }, { tenant: 'other' }, { installation_generation: 2 },
    { delivery: { ...record.delivery, head: 'c'.repeat(40) } }, { delivery: { ...record.delivery, lineage: 'unknown' } }]) {
    expect(replay({ ...fixture, proofs: [{ ...record, ...change }] }).outcome).toBe('unknown');
  }
  expect(replay({ ...fixture, proofs: [{ ...record, delivery: null }] }).outcome).toBe('awaiting_merge');
  expect(replay({ ...fixture, proofs: [{ ...record, delivery: { ...record.delivery, landed_at: '2027-01-09T18:00:00Z' } }] }).outcome).toBe('late');
  expect(replay({ ...fixture, proofs: [record, { ...record, rev: 2, supersedes: 1, conclusion: 'fail' }] }).outcome).toBe('assertion_failed');
});

it('closes every wire object and rejects malformed counters without echoing private fields', () => {
  const b = fixture.batches[0], e = b.events[0];
  for (const units of [{ ...e.units, read: -1 }, { ...e.units, uncached: 1.5 }, { ...e.units, read: Number.MAX_SAFE_INTEGER + 1 },
    { ...e.units, output: null }, { ...e.units, reasoning_subset: e.units.output + 1 }, { ...e.units, raw_content: 'private-fixture-sentinel' }]) {
    expect(() => parseMeter(batch, { ...b, events: [{ ...e, units }] })).toThrow(/^INVALID_SHAPE$/);
  }
  expect(decodeBatch(JSON.stringify(b))).toEqual(b);
  expect(() => decodeBatch(' '.repeat(128 * 1024 + 1))).toThrow('OVERSIZE');
  expect(() => decodeBatch('{')).toThrow('INVALID_SHAPE');
  expect(() => parseMeter(batch, { ...b, events: Array(101).fill(e) })).toThrow('INVALID_SHAPE');
  expect(() => replayMetering(fixture, [], [choice])).toThrow('UNSUPPORTED_MODEL');
  expect(Object.keys(meterJsonSchemas())).toHaveLength(7);
});

it('refuses unconsented work, the wrong binding, stale revisions and reused sequence slots', () => {
  expect(() => replay({ ...fixture, run: { ...fixture.run, consent: { local_capture: false, grant_revision: 3, workspace: null, research: null } } })).toThrow('NO_CONSENT');
  const b = fixture.batches[0];
  for (const change of [{ run: 'other' }, { stream: 'other' }, { grant_revision: 9 }, { events: [{ ...b.events[0], span: 'span-2' }] }]) {
    expect(() => replay({ ...fixture, batches: [{ ...b, ...change }] })).toThrow('SCOPE_MISMATCH');
  }
  expect(() => replay({ ...fixture, batches: [...fixture.batches, { ...b, batch: 'collision', events: [{ ...b.events[0], event: 'another-event' }] }] })).toThrow('SEQUENCE_CONFLICT');
});

it('withholds pending bill amounts without affecting complete counters or an independent passing assertion', () => {
  const unassigned = { ...fixture.amounts[0], basis: 'unknown', value: null, coverage: 'unknown', gap_code: 'UNASSIGNED_CHARGE' };
  const result = replay({ ...fixture, amounts: [unassigned] });
  expect(result).toMatchObject({ tokens: 270000, outcome: 'verified', actual: { total: null, knownSubtotal: null } });
  expect(result.amounts[0].gap_code).toBe('UNASSIGNED_CHARGE');
});

it('binds the exact chosen artifact and a current decision at the start of each linked segment', () => {
  const s = fixture.segments[0];
  const changedArtifact = { ...s.identity, registry: 'https://another.invalid/' };
  expect(() => replay({ ...fixture, segments: [{ ...s, identity: changedArtifact }] })).toThrow('SCOPE_MISMATCH');
  expect(() => replay({ ...fixture, run: { ...fixture.run, started_at: choice.expires_at }, segments: [{ ...s, started_at: choice.expires_at }] })).toThrow('SCOPE_MISMATCH');
  expect(() => replayMetering(fixture, catalog, [{ ...choice, scope: { ...choice.scope, repository: 'other' } }])).toThrow('SCOPE_MISMATCH');
  const local = { ...fixture, run: { ...fixture.run, tenant: null, installation: null, installation_generation: null,
    consent: { ...fixture.run.consent, workspace: null } }, proofs: [], amounts: fixture.amounts };
  expect(replayMetering(local, catalog)).toMatchObject({ outcome: 'unknown', tokens: 270000, estimate: { total: '0.72' }, segments: [{ identity: { name: 'parser-a', version: '3.1.0' } }] });
});

it('marks a missing interval between two sealed spans and rejects overlapping spans', () => {
  const [first, second] = fixture.spans;
  const next = { ...fixture.batches[1], stream: first.stream, first: 3, last: 3, events: [{ ...fixture.batches[1].events[0], seq: 3 }] };
  const data = { ...fixture, spans: [first, { ...second, stream: first.stream, first: 3, last: 3 }], batches: [fixture.batches[0], next] };
  expect(replay(data)).toMatchObject({ tokens: null, knownTokens: 270000, attempts: [{ gaps: [] }, { gaps: ['MISSING_RANGE'] }] });
  expect(() => replay({ ...data, spans: [first, { ...second, stream: first.stream }] })).toThrow('SEQUENCE_CONFLICT');
});
