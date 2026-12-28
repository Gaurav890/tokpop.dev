import { readFileSync } from 'node:fs';
import { reviewResearchAggregate } from '../lib/research-aggregate';

const [protocol, snapshot, registrar, steward, approvedDigest, ...extra] = process.argv.slice(2);
if (!approvedDigest || extra.length)
  throw Error(
    'Supply the signed protocol, signed consent snapshot, registrar and steward public-key files, and approved protocol digest.',
  );
const read = (path: string) => readFileSync(path, 'utf8');
console.log(
  JSON.stringify(
    reviewResearchAggregate(
      JSON.parse(read(protocol)),
      JSON.parse(read(snapshot)),
      [read(registrar), read(steward)],
      approvedDigest,
      Date.now(),
    ),
  ),
);
