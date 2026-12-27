import { setTimeout as delay } from 'node:timers/promises';
import { workAdmission } from '../db/admission';
import { workPreview } from '../db/repository-preview';
import { closeDatabase } from '../db/client';
import { ServiceError } from '../lib/staged-api';
const args = process.argv.slice(2);
const admission = args[0] === '--admission';
const worker = admission ? workAdmission : workPreview;
const [tenant, repository, mode, ...extra] = admission ? args.slice(1) : args;
if (!tenant || !repository || (mode && mode !== '--watch') || extra.length)
  throw Error('Usage: pnpm preview:work or pnpm admission:work ORGANIZATION_ID REPOSITORY_ID [--watch]');
const stop = new AbortController();
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());
let failures = 0;
try {
  do {
    let wait = 0;
    try {
      const result = await worker(tenant, repository);
      if (!mode || result.state === 'processed') console.log(JSON.stringify(result));
      failures = 0;
      wait = result.state === 'processed' ? 0 : 3000;
    } catch (error) {
      const code =
        error instanceof ServiceError
          ? error.code
          : admission
            ? 'ADMISSION_UNAVAILABLE'
            : 'PREVIEW_UNAVAILABLE';
      console.error(code);
      if (!mode || code === 'UNAVAILABLE' || code === 'INVALID_PROVIDER_ID') {
        process.exitCode = 1;
        break;
      }
      failures++;
      wait = Math.min(60000, 1000 * 2 ** Math.min(failures, 6));
    }
    if (mode && wait)
      await delay(wait, undefined, { signal: stop.signal }).catch((error) => {
        if (!stop.signal.aborted) throw error;
      });
  } while (mode && !stop.signal.aborted);
} finally {
  await closeDatabase();
}
