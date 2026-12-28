import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMeterReview, scoreMeterReview } from '../lib/meter-review';
const [action, dir, submission, ...extra] = process.argv.slice(2);
if (
  !dir ||
  extra.length ||
  !['prepare', 'score'].includes(action) ||
  (action === 'score') !== Boolean(submission)
)
  throw Error('Use prepare NEW_DIRECTORY or score DIRECTORY SUBMISSION_FILE');
const reviewer = join(dir, 'reviewer'),
  steward = join(dir, 'steward');
const write = (path: string, v: unknown) =>
  writeFileSync(path, JSON.stringify(v, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
if (action === 'prepare') {
  const { packet, key, form } = createMeterReview();
  mkdirSync(dir, { mode: 0o700 });
  for (const sub of [reviewer, steward]) mkdirSync(sub, { mode: 0o700 });
  write(join(steward, 'key.json'), key);
  write(join(reviewer, 'packet.json'), packet);
  write(join(reviewer, 'response.json'), form);
  console.log(
    JSON.stringify({ packet: key.packet, cases: packet.cases.length, provenance: packet.provenance }),
  );
} else {
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
  try {
    const score = scoreMeterReview(
      read(join(reviewer, 'packet.json')),
      read(join(steward, 'key.json')),
      read(submission!),
    );
    console.log(JSON.stringify(score));
    if (score.mismatches.length) process.exitCode = 1;
  } catch {
    console.error('Invalid blind review. Check the packet digest, complete case set and judgement fields.');
    process.exitCode = 1;
  }
}
