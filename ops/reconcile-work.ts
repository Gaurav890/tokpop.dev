import { setTimeout as sleep } from 'node:timers/promises';
import { reconcileBranch } from '../db/reconciliation';
import { recoverDeliveries } from '../db/delivery-recovery';
import { closeDatabase } from '../db/client';
import { ServiceError } from '../lib/staged-api';
const [tenant, repository, mode, ...extra] = process.argv.slice(2);
if (!tenant || !repository || extra.length || (mode && !['--watch', '--now'].includes(mode)))
  throw Error('Usage: pnpm reconcile:work ORGANIZATION_ID REPOSITORY_ID [--watch|--now]');
const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());
try {
  do {
    let delay = 3000;
    for (const work of [reconcileBranch, recoverDeliveries]) {
      try {
        const r = await work(tenant, repository, undefined, mode === '--now');
        if (r.state === 'processed') delay = 0;
        if (mode !== '--watch' || r.state !== 'idle') console.log(JSON.stringify(r));
      } catch (err) {
        const code = err instanceof ServiceError ? err.code : 'RECONCILIATION_UNAVAILABLE';
        console.error(code);
        if (!mode || mode === '--now' || code === 'UNAVAILABLE' || code === 'INVALID_PROVIDER_ID') {
          process.exitCode = 1;
          stop.abort();
          break;
        }
        delay = Math.max(delay, 20000);
      }
    }
    if (mode === '--watch' && delay && !stop.signal.aborted)
      await sleep(delay, undefined, { signal: stop.signal }).catch((err) => {
        if (!stop.signal.aborted) throw err;
      });
  } while (mode === '--watch' && !stop.signal.aborted);
} finally {
  await closeDatabase();
}
