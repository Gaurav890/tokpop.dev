import { getDatabase } from './client';
import { enrollment } from './repository-preview';
import { workerScope } from './admission';
import { deliveryProvider } from '../lib/github-deliveries';
import { providerId } from '../lib/staging-github';
import { canonicalJson } from '../packages/decision-contracts/src/shared';
import { reject, staged } from '../lib/staged-api';

const kinds = new Set([
  'pull_request',
  'push',
  'merge_group',
  'repository_ruleset',
  'branch_protection_rule',
  'check_run',
  'check_suite',
]);
type Provider = Awaited<ReturnType<typeof deliveryProvider>>;
export async function recoverDeliveries(
  tenant: string,
  repository: string,
  connect: () => Promise<Provider> = deliveryProvider,
  force = false,
) {
  staged('GITHUB_APP');
  staged('RECONCILE');
  providerId(tenant);
  providerId(repository);
  const claim = await getDatabase().transaction(async (tx) => {
    const e = await enrollment(tx, tenant, repository);
    workerScope(e);
    const keys = [tenant, repository, e.repositoryEpoch];
    const lock = await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,22)) AS ok', [
      canonicalJson(keys),
    ]);
    if (!lock.rows[0].ok) return { state: 'busy' };
    const row = (
      await tx.query(
        `SELECT c.delivery_cursor,c.deliveries_checked_at,greatest(i.verified_at,$7::timestamptz) AS verified_at FROM branch_cursors c JOIN app_installations i ON i.tenant_id=c.tenant_id AND i.generation=$6 AND i.installation=$4
      WHERE c.tenant_id=$1 AND c.repository=$2 AND c.generation=$3 AND c.target=$5 FOR UPDATE OF c`,
        [...keys, e.installation, e.target, e.generation, e.reboundAt ?? null],
      )
    ).rows[0];
    if (
      !row ||
      (!force &&
        !row.delivery_cursor &&
        row.deliveries_checked_at &&
        Date.now() - Number(row.deliveries_checked_at) < 15 * 60000)
    )
      return { state: 'idle' };
    const api = await connect(),
      page = await api.list(row.delivery_cursor);
    if (page.next === row.delivery_cursor && page.next !== null) reject(503, 'DELIVERY_CURSOR_REPEATED');
    const seen = new Set<string>(),
      batch: { id: string; guid: string }[] = [];
    let deferred = false;
    for (const delivery of page.rows) {
      if (
        String(delivery.repository_id) !== repository ||
        String(delivery.installation_id) !== e.installation ||
        !kinds.has(delivery.event)
      )
        continue;
      const time = Date.parse(delivery.delivered_at);
      if (
        !Number.isFinite(time) ||
        time < Number(row.verified_at) ||
        time > Date.now() + 1000 ||
        !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(delivery.guid)
      )
        continue;
      if (seen.has(delivery.guid)) continue;
      seen.add(delivery.guid);
      if (
        (
          await tx.query('SELECT 1 FROM github_inbox WHERE tenant_id=$1 AND delivery=$2', [
            tenant,
            delivery.guid,
          ])
        ).rowCount
      )
        continue;
      const previous = (
        await tx.query(
          'SELECT attempts,requested_at FROM delivery_repairs WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND delivery=$4',
          [...keys, delivery.guid],
        )
      ).rows[0];
      if (previous && (previous.attempts >= 3 || Date.now() - Number(previous.requested_at) < 15 * 60000))
        continue;
      if (batch.length >= 5) {
        deferred = true;
        break;
      }
      const id = providerId(delivery.id);
      await tx.query(
        `INSERT INTO delivery_repairs(tenant_id,repository,generation,delivery,provider_id,attempts) VALUES($1,$2,$3,$4,$5,1)
        ON CONFLICT(tenant_id,repository,generation,delivery) DO UPDATE SET attempts=delivery_repairs.attempts+1,provider_id=excluded.provider_id,requested_at=now()`,
        [...keys, delivery.guid, id],
      );
      batch.push({ id, guid: delivery.guid });
    }
    await tx.query(
      'UPDATE branch_cursors SET delivery_cursor=$4,deliveries_checked_at=CASE WHEN $5 THEN null ELSE now() END WHERE tenant_id=$1 AND repository=$2 AND generation=$3',
      [...keys, deferred ? row.delivery_cursor : page.next, deferred],
    );
    return { state: deferred || page.next ? 'processed' : 'scanned', batch, api, epoch: e.repositoryEpoch };
  });
  if (!claim.batch) return { state: claim.state };
  let requested = 0;
  for (const item of claim.batch) {
    const sent = await getDatabase().transaction(async (tx) => {
      const e = await enrollment(tx, tenant, repository);
      workerScope(e);
      if (e.repositoryEpoch !== claim.epoch) return false;
      const received = await tx.query('SELECT 1 FROM github_inbox WHERE tenant_id=$1 AND delivery=$2', [
        tenant,
        item.guid,
      ]);
      if (received.rowCount) return false;
      await claim.api.redeliver(item.id);
      return true;
    });
    if (sent) requested++;
  }
  return { state: claim.state, requested };
}
