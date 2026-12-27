import pins from '../fixtures/candidate-inputs.json' with { type: 'json' };
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const counts = { text: [24, 5], quoted: [22, 4], shape: [18, 4], malformed: [16, 3], stream: [20, 4] };
const codes = new Set(['HEADER', 'ROW_SHAPE', 'MALFORMED_CSV', 'UTF8', 'LIMIT']);
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((k) => JSON.stringify(k) + ':' + canonical(value[k]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}
const hash = (v) => createHash('sha256').update(v).digest('hex');
function validOracle(value) {
  if (!value || Object.keys(value).length !== 1) return false;
  if (value.error) return codes.has(value.error);
  return (
    Array.isArray(value.rows) &&
    value.rows.every(
      (r) =>
        r && typeof r === 'object' && !Array.isArray(r) && Object.values(r).every((v) => typeof v === 'string'),
    )
  );
}
export function verifyCorpus(manifest, publicCases, restricted) {
  if (
    manifest.schema !== 'csv.suite.v1' ||
    manifest.task !== 'csv.parse@1' ||
    manifest.parents.length !== 100 ||
    new Set(manifest.parents.map((p) => p.id)).size !== 100 ||
    new Set(manifest.parents.map((p) => p.sha256)).size !== 100
  )
    throw Error('Invalid suite manifest.');
  for (const [family, [total, hidden]] of Object.entries(counts)) {
    const list = manifest.parents.filter((p) => p.family === family);
    if (list.length !== total || list.filter((p) => p.partition === 'restricted').length !== hidden)
      throw Error('Invalid family allocation.');
  }
  const cases = new Map(),
    inputs = new Set();
  for (const [partition, records] of [
    ['public', publicCases],
    ['restricted', restricted],
  ]) {
    if (partition === 'restricted' && records === undefined) continue;
    const pins = manifest.parents.filter((p) => p.partition === partition);
    if (records.length !== pins.length) throw Error('Missing suite parents.');
    for (const parent of records) {
      const pin = pins.find((p) => p.id === parent.id);
      if (
        !pin ||
        cases.has(parent.id) ||
        pin.family !== parent.family ||
        pin.sha256 !== hash(canonical(parent)) ||
        !parent.license ||
        !parent.provenance ||
        !parent.title ||
        !Object.hasOwn(parent, 'reviewer') ||
        !validOracle(parent.expected) ||
        !/^[0-9a-f]{64}$/.test(parent.salt) ||
        !Array.isArray(parent.chunks)
      )
        throw Error('Unverified parent.');
      const bytes = Buffer.concat(parent.chunks.map((chunk) => Buffer.from(chunk, 'base64')));
      const input = hash(bytes);
      if (inputs.has(input) || bytes.length > 128 * 1024) throw Error('Duplicate or oversized parent.');
      inputs.add(input);
      cases.set(parent.id, parent);
    }
  }
  return cases;
}
export function gradeParent(parent, repetitions) {
  if (repetitions.length !== 3 || repetitions.some((r) => r?.infrastructureFault)) return 'inconclusive';
  if (repetitions.some((r) => r?.timeout)) return 'timeout';
  if (!repetitions.every((r) => isDeepStrictEqual(r, repetitions[0]))) return 'inconsistent';
  const observed = repetitions[0];
  if (isDeepStrictEqual(parent.expected, observed)) return 'pass';
  if (
    parent.family === 'text' &&
    Array.isArray(observed?.rows) &&
    observed.rows.some(
      (row, i) =>
        row &&
        Object.entries(row).some(
          ([key, value]) => typeof value === 'number' && typeof parent.expected.rows?.[i]?.[key] === 'string',
        ),
    )
  )
    return 'ID_COERCION';
  return 'fail';
}
export function gradeSuite(manifest, publicCases, restricted, results) {
  if (!restricted) throw Error('Full grading requires the restricted partition.');
  const parents = verifyCorpus(manifest, publicCases, restricted),
    grades = [];
  for (const parent of parents.values())
    grades.push({ family: parent.family, grade: gradeParent(parent, results.get(parent.id) ?? []) });
  const passed = grades.filter((r) => r.grade === 'pass').length;
  const complete = !grades.some((r) => r.grade === 'inconclusive');
  return {
    parents: parents.size,
    passed,
    complete,
    keep_ids: grades.filter((r) => r.family === 'text').every((r) => r.grade === 'pass'),
    review: manifest.review,
    eligible_for_publication: false,
  };
}

/** Staging pins identity, runtime and verifier before a candidate is opened. */
export function cellManifest(suite, cell) {
  const sha = /^[a-f0-9]{64}$/;
  const identity = pins.artifacts.find((candidate) => candidate.name === cell.name);
  if (
    !identity ||
    !Object.entries(identity).every(([key, value]) => cell[key] === value) ||
    !['options', 'adapter', 'verifier'].every((key) => cell[key] === pins[key])
  )
    throw Error('Unpinned cell.');
  const keys = [
    'name',
    'version',
    'registry',
    'integrity',
    'closure',
    'adapter',
    'options',
    'verifier',
    'image',
    'node',
    'platform',
    'locale',
    'cpu',
    'memory_mib',
    'timeout_ms',
    'seed',
  ];
  if (Object.keys(cell).some((k) => !keys.includes(k))) throw Error('Unpinned cell.');
  if (
    !['csv-parse', 'papaparse', '@fast-csv/parse'].includes(cell.name) ||
    !/^\d+\.\d+\.\d+$/.test(cell.version) ||
    cell.registry !== 'https://registry.npmjs.org/' ||
    !/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/.test(cell.integrity) ||
    ![cell.closure, cell.adapter, cell.verifier, cell.options, cell.image].every(
      (d) => typeof d === 'string' && sha.test(d),
    ) ||
    !/^v?(22|24)\.\d+\.\d+$/.test(cell.node) ||
    cell.platform !== 'linux-x64-esm' ||
    cell.locale !== 'C.UTF-8' ||
    ![cell.cpu, cell.memory_mib, cell.timeout_ms].every((n) => Number.isSafeInteger(n) && n > 0) ||
    !Number.isSafeInteger(cell.seed)
  )
    throw Error('Unpinned cell.');
  return {
    schema: 'csv.cell.v1',
    task: suite.task,
    suite: hash(canonical(suite)),
    ...cell,
    repetitions: 3,
    warmups: 1,
  };
}
