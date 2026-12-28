import { expect, it } from 'vitest';
import { createMeterReview, scoreMeterReview } from './meter-review';
it('freezes anonymous cases with a blank review form and a private reference', () => {
  const first = createMeterReview(),
    second = createMeterReview();
  expect(first.packet.cases).toHaveLength(10);
  expect(first.key.packet).not.toBe(second.key.packet);
  expect(first.form.ratings.every((r) => r.judgement === null)).toBe(true);
  expect(JSON.stringify(first.packet)).not.toMatch(/"judgement"|"reference"|"ratings"/);
  expect(first.packet.cases.filter((c) => c.input === null)).toHaveLength(1);
  expect(() => scoreMeterReview(first.packet, first.key, first.form)).toThrow();
});
it('compares exact judgments independently of ordering and decimal formatting', () => {
  const { packet, key } = createMeterReview();
  const submission = structuredClone(key);
  submission.ratings.reverse();
  for (const v of submission.ratings) {
    if (v.judgement.actual === '0.69') v.judgement.actual = '0.6900';
  }
  expect(scoreMeterReview(packet, key, submission)).toMatchObject({
    reviewed: 10,
    matched: 10,
    release: 'pending',
    provenance: 'synthetic',
  });
  const settled = submission.ratings.find((r) => r.judgement.actual === '0.6900')!;
  settled.judgement.actual = '0.72';
  expect(scoreMeterReview(packet, key, submission)).toMatchObject({ matched: 9, mismatches: [settled.id] });
});
it('rejects altered evidence, answers to another packet, duplicate, extra, missing and unscored cases', () => {
  const { packet, key } = createMeterReview();
  const unrelated = createMeterReview();
  expect(() => scoreMeterReview(packet, key, unrelated.key)).toThrow();
  expect(() =>
    scoreMeterReview({ ...packet, instructions: packet.instructions + ' changed' }, key, key),
  ).toThrow();
  for (const ratings of [
    key.ratings.slice(1),
    [...key.ratings, key.ratings[0]],
    [key.ratings[1], ...key.ratings.slice(1)],
    [{ ...key.ratings[0], judgement: null }, ...key.ratings.slice(1)],
  ])
    expect(() => scoreMeterReview(packet, key, { ...key, ratings })).toThrow();
  expect(() => scoreMeterReview(packet, key, { ...key, privateNote: 'private' })).toThrow();
});
it('keeps settled, unmatched, subscription, and withheld records distinguishable in blind scoring', () => {
  const { key, packet } = createMeterReview();
  const cases = key.ratings.map((r) => r.judgement);
  expect(cases).toContainEqual({
    tokens: 270000,
    estimate: '0.72',
    actual: '0.69',
    knownActual: '0.69',
    outcome: 'verified',
  });
  expect(cases).toContainEqual({
    tokens: 270000,
    estimate: null,
    actual: null,
    knownActual: '0.08',
    outcome: 'verified',
  });
  expect(cases).toContainEqual({
    tokens: 270000,
    estimate: null,
    actual: null,
    knownActual: null,
    outcome: 'unknown',
  });
  const withheld = key.ratings.find((r) => r.judgement.outcome === 'withheld')!;
  expect(packet.cases.find((c) => c.id === withheld.id)).toEqual({
    id: withheld.id,
    input: null,
    localCapture: false,
    statements: [],
  });
  expect(cases.filter((c) => c.tokens === null && c.outcome === 'verified')).toHaveLength(2);
});
