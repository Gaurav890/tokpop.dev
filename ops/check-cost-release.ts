import { readFileSync } from 'node:fs';
import { replayEconomicRelease } from '../lib/economic-release';
const [records, reviewerA, reviewerB, registration, cell, environment, rate] = process.argv.slice(2);
if (!rate || process.argv.length !== 9)
  throw Error(
    'Supply the signed chain, two public-key files, preregistration digest, cell, environment and rate digests.',
  );
const report = replayEconomicRelease(
  JSON.parse(readFileSync(records, 'utf8')),
  [readFileSync(reviewerA, 'utf8'), readFileSync(reviewerB, 'utf8')],
  registration,
  Date.now(),
  { cell, environment, rate },
);
console.log(JSON.stringify(report));
