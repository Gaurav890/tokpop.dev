import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import * as csv from 'csv-parse';
import papa from 'papaparse';
import * as fast from '@fast-csv/parse';
import pins from '../fixtures/candidate-inputs.json';
import suite from '../fixtures/suite.json';
import publicCases from '../fixtures/public.json';
import { adaptCsv } from './adapter.mjs';
import { gradeParent, gradeSuite, verifyCorpus, cellManifest } from './grader.mjs';

const chunks = (...parts) => parts.map((p) => Buffer.from(p).toString('base64'));
const sample = { family: 'text', expected: { rows: [{ account_id: '00123', note: 'east, gate' }] } };
const adapters = [
  ['csv-parse', csv],
  ['papaparse', papa],
  ['@fast-csv/parse', fast],
];
it.each(adapters)('adapts published %s streaming APIs using only input chunks', async (name, lib) => {
  const result = await adaptCsv(name, lib, chunks('account_id,note\r', '\n001', '23,"east, gate"\r\n'));
  expect(result).toEqual(sample.expected);
  expect(await adaptCsv(name, lib, chunks('id,id\n1,2\n'))).toEqual({ error: 'HEADER' });
  expect(await adaptCsv(name, lib, ['/w=='])).toEqual({ error: 'UTF8' });
  expect(gradeParent(sample, [result, result, result])).toBe('pass');
});
it('verifies all public commitments and withholds full grading without the restricted corpus', () => {
  expect(verifyCorpus(suite, publicCases).size).toBe(80);
  expect(() => gradeSuite(suite, publicCases, undefined, new Map())).toThrow('restricted');
  expect(() => verifyCorpus(suite, [{ ...publicCases[0], title: 'edited' }, ...publicCases.slice(1)])).toThrow(
    'Unverified',
  );
  expect(() => verifyCorpus(suite, [...publicCases.slice(1), publicCases[1]])).toThrow();
});
it('rejects numeric identifiers, partial output, timeouts and unstable repeats independently', () => {
  const wrong = { rows: [{ account_id: 123, note: 'east, gate' }] };
  expect(gradeParent(sample, [wrong, wrong, wrong])).toBe('ID_COERCION');
  expect(gradeParent(sample, [sample.expected, wrong, sample.expected])).toBe('inconsistent');
  expect(gradeParent(sample, [{ timeout: true }, wrong, wrong])).toBe('timeout');
  expect(gradeParent(sample, [])).toBe('inconclusive');
  const invalid = { error: 'HEADER', rows: [] };
  expect(gradeParent({ family: 'shape', expected: { error: 'HEADER' } }, [invalid, invalid, invalid])).toBe(
    'fail',
  );
});
it('pins each candidate and verifier independently of its grade', () => {
  const d = 'a'.repeat(64);
  const c = {
    ...pins.artifacts[0],
    options: pins.options,
    adapter: pins.adapter,
    verifier: pins.verifier,
    image: d,
    node: '22.13.0',
    platform: 'linux-x64-esm',
    locale: 'C.UTF-8',
    cpu: 1,
    memory_mib: 256,
    timeout_ms: 5000,
    seed: 24,
  };
  expect(cellManifest(suite, c)).toMatchObject({ warmups: 1, repetitions: 3 });
  expect(() => cellManifest(suite, { ...c, image: 'latest' })).toThrow();
});
if (process.env.TOKPOP_CSV_HOLDOUTS)
  it('opens all 100 committed parents inside the independent verifier', () => {
    const restricted = JSON.parse(readFileSync(process.env.TOKPOP_CSV_HOLDOUTS, 'utf8'));
    const full = verifyCorpus(suite, publicCases, restricted);
    const oracle = new Map([...full].map(([id, p]) => [id, Array(3).fill(p.expected)]));
    expect(gradeSuite(suite, publicCases, restricted, oracle)).toEqual({
      parents: 100,
      passed: 100,
      complete: true,
      keep_ids: true,
      review: 'pending',
      eligible_for_publication: false,
    });
  });

it.each(adapters)('grades every public parent outside %s with three streamed repetitions', async (name, lib) => {
  const parents = verifyCorpus(suite, publicCases);
  const grades = [];
  for (const parent of parents.values()) {
    const results = [];
    for (let repetition = 0; repetition < 3; repetition++) results.push(await adaptCsv(name, lib, parent.chunks));
    grades.push(gradeParent(parent, results));
  }
  expect(grades).toHaveLength(80);
  expect(grades.every((grade) => ['pass', 'fail', 'ID_COERCION'].includes(grade))).toBe(true);
  expect(grades).toContain('pass');
});
