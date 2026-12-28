import { setTimeout as sleep } from 'node:timers/promises';
import { closeDatabase } from '../db/client';
import { workRunProof } from '../db/run-proof';
import { ServiceError } from '../lib/staged-api';
const [tenant, repository, mode, ...extra] = process.argv.slice(2);
if (!tenant || !repository || extra.length)
  throw Error('Usage: pnpm proof:work ORGANIZATION_ID REPOSITORY_ID [RUN_ID|--watch]');
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort());
try {
  do {
    let delay = 5000;
    try {
      const result = await workRunProof(tenant, repository, mode === '--watch' ? undefined : mode);
      if (mode !== '--watch' || result.state !== 'idle') console.log(JSON.stringify(result));
      if (result.state === 'processed') delay = 100;
    } catch (err) {
      console.error(err instanceof ServiceError ? err.code : 'PROOF_UNAVAILABLE');
      if (mode !== '--watch' || (err instanceof ServiceError && err.status !== 503)) {
        process.exitCode = 1;
        break;
      }
      delay = 20000;
    }
    if (mode === '--watch' && !stop.signal.aborted)
      await sleep(delay, undefined, { signal: stop.signal }).catch((err) => {
        if (!stop.signal.aborted) throw err;
      });
  } while (mode === '--watch' && !stop.signal.aborted);
} finally {
  await closeDatabase();
}
