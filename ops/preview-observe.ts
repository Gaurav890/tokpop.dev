import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { importObservation } from '../db/preview-observations';
import { closeDatabase } from '../db/client';
import { ServiceError } from '../lib/staged-api';
const [path, digest, ...extra] = process.argv.slice(2);
if (!path || !/^[0-9a-f]{64}$/.test(digest) || extra.length)
  throw Error('Usage: pnpm preview:observe FILE EXPECTED_CANONICAL_SHA256');
try {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 16384) throw Error('Invalid observation file.');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw Error('Observation file changed.');
    text = bytes.subarray(0, bytesRead).toString('utf8');
  } finally {
    await file.close();
  }
  console.log(JSON.stringify(await importObservation(JSON.parse(text), digest)));
} catch (e) {
  console.error(e instanceof ServiceError ? e.code : 'INVALID_OBSERVATION');
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
