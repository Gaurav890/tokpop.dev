import { closeDatabase, getDatabase } from '../db/client';
import { reconcileBilling, workBilling } from '../db/billing';
import { staged } from '../lib/staged-api';
staged('BILLING_TEST');
try {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length || !['events', 'daily'].includes(mode)) throw Error('Use billing:work events or daily.');
  if (mode === 'daily') {
    const routes = await getDatabase()
      .driver()
      .query('SELECT tenant_id FROM billing_routes ORDER BY tenant_id');
    let failed = 0;
    for (const r of routes.rows) {
      try {
        await reconcileBilling(r.tenant_id);
      } catch {
        failed++;
      }
    }
    console.log('Reconciled billing accounts', routes.rows.length - failed, 'pending retries', failed);
    if (failed) process.exitCode = 1;
  } else {
    let deferred = 0;
    for (let n = 0; n < 100; n++) {
      const result = await workBilling();
      if (result === 'idle') break;
      if (result === 'deferred') deferred++;
    }
    console.log('Billing events deferred for retry', deferred);
    if (deferred) process.exitCode = 1;
  }
} finally {
  await closeDatabase();
}
