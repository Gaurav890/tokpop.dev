import type { PoolClient } from 'pg';
import { context } from './tenant-authority';
import { getDatabase } from './client';
import { recordErasure, verifiedErasureJournal, type Erasure } from '../lib/erasure-journal';

// Child relations precede their parents. Finance retains its independent payment records.
const tenantContent = [
  'cohort_starts',
  'cost_cohorts',
  'receipt_cost_grants',
  'charge_adjustments',
  'charge_bindings',
  'charge_scope_claims',
  'charge_line_sources',
  'charge_windows',
  'privacy_exports',
  'transfer_withdrawals',
  'run_withdrawals',
  'admission_runs',
  'admission_subjects',
  'artifact_observation_history',
  'artifact_observations',
  'assertion_checks',
  'assertion_registrations',
  'billing_notices',
  'branch_alerts',
  'branch_open_heads',
  'branch_path',
  'coverage_baselines',
  'coverage_proposals',
  'coverage_reviews',
  'coverage_rules',
  'decision_bindings',
  'decision_links',
  'decision_requests',
  'delivery_repairs',
  'github_outbox',
  'install_states',
  'meter_batches',
  'meter_grants',
  'meter_outbox',
  'meter_rate_catalogs',
  'meter_transfers',
  'policy_draft_simulations',
  'policy_heads',
  'policy_rechecks',
  'protected_slots',
  'repository_access',
  'repository_setup',
  'review_cases',
  'run_gaps',
  'tenant_grants',
  'usage_events',
  'admission_targets',
  'decision_records',
  'github_inbox',
  'landed_changes',
  'policy_drafts',
  'policy_versions',
  'repository_previews',
  'run_assertions',
  'source_leases',
  'branch_cursors',
  'policy_evaluations',
  'run_segments',
  'effort_runs',
  'meter_choices',
  'meter_devices',
  'installed_repositories',
  'app_installations',
  'installation_routes',
  'audit_events',
] as const;
export async function applyErasure(tx: PoolClient, record: Erasure) {
  const t = record.target;
  if (t.kind === 'account') {
    await tx.query("SELECT set_config('tokpop.account',$1,true)", [t.user]);
    const members = await tx.query(
      'SELECT tenant_id FROM memberships WHERE user_id=$1 AND account_generation=$2 ORDER BY tenant_id',
      [t.user, t.account],
    );
    for (const m of members.rows) {
      await context(tx, m.tenant_id, 'offboarding');
      await tx.query(
        'DELETE FROM privacy_exports WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3',
        [m.tenant_id, t.user, t.account],
      );
    }
    await tx.query('DELETE FROM users WHERE id=$1 AND account_generation=$2', [t.user, t.account]);
    return;
  }
  // Acquire exclusive access before the normal shared tenant fence.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,69))', [t.tenant]);
  await context(tx, t.tenant, 'offboarding');
  if (t.kind === 'member') {
    await tx.query('DELETE FROM privacy_exports WHERE tenant_id=$1 AND user_id=$2 AND membership_epoch=$3', [
      t.tenant,
      t.user,
      t.membership,
    ]);
    await tx.query(
      'DELETE FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3 AND membership_epoch=$4',
      [t.tenant, t.user, t.account, t.membership],
    );
  } else if (t.kind === 'transfer') {
    if (
      (
        await tx.query('SELECT 1 FROM tenant_closures WHERE tenant_id=$1 AND purged_at IS NOT NULL', [
          t.tenant,
        ])
      ).rowCount
    )
      return;
    if (t.contribution)
      await applyErasure(tx, { ...record, target: { kind: 'run', tenant: t.tenant, ...t.contribution } });
    await tx.query(
      'INSERT INTO transfer_withdrawals(tenant_id,id,link,secret_hash) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [t.tenant, t.id, t.link, t.secret],
    );
    await tx.query(
      'DELETE FROM meter_transfers WHERE tenant_id=$1 AND id=$2 AND link=$3 AND secret_hash=$4',
      [t.tenant, t.id, t.link, t.secret],
    );
  } else if (t.kind === 'run') {
    if (
      (
        await tx.query('SELECT 1 FROM tenant_closures WHERE tenant_id=$1 AND purged_at IS NOT NULL', [
          t.tenant,
        ])
      ).rowCount
    )
      return;
    await tx.query(
      'INSERT INTO run_withdrawals(tenant_id,device_id,request_key,run_id,withdrawn_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [t.tenant, t.device, t.request, t.run, record.at],
    );
    await tx.query('DELETE FROM effort_runs WHERE tenant_id=$1 AND run_id=$2 AND device_id=$3', [
      t.tenant,
      t.run,
      t.device,
    ]);
  } else {
    await tx.query('INSERT INTO organizations(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [t.tenant]);
    await tx.query(
      'INSERT INTO tenant_closures(tenant_id,closed_at) SELECT tenant_id,$2 FROM organizations WHERE tenant_id=$1 ON CONFLICT DO NOTHING',
      [t.tenant, record.at],
    );
    await tx.query('DELETE FROM privacy_exports WHERE tenant_id=$1', [t.tenant]);
    await tx.query("UPDATE app_installations SET state='deleted' WHERE tenant_id=$1", [t.tenant]);
    await tx.query('UPDATE tenant_grants SET revoked_at=coalesce(revoked_at,now()) WHERE tenant_id=$1', [
      t.tenant,
    ]);
    await tx.query('UPDATE meter_grants SET revoked_at=coalesce(revoked_at,now()) WHERE tenant_id=$1', [
      t.tenant,
    ]);
    await tx.query('DELETE FROM github_outbox WHERE tenant_id=$1', [t.tenant]);
    await tx.query('DELETE FROM meter_outbox WHERE tenant_id=$1', [t.tenant]);
  }
}
export async function withdrawSharedRun(
  tx: PoolClient,
  tenant: string,
  run: string,
  device: string,
  request: string,
) {
  const transfer = (
    await tx.query(
      'SELECT id,link,secret_hash FROM meter_transfers WHERE tenant_id=$1 AND run_id=$2 FOR UPDATE',
      [tenant, run],
    )
  ).rows[0];
  const contribution = { run, device, request };
  await applyErasure(
    tx,
    recordErasure(
      transfer
        ? {
            kind: 'transfer',
            tenant,
            id: transfer.id,
            link: transfer.link,
            secret: transfer.secret_hash,
            contribution,
          }
        : { kind: 'run', tenant, ...contribution },
    ),
  );
}
export async function purgeDue(tenant: string) {
  return getDatabase().transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,69))', [tenant]);
    await context(tx, tenant, 'offboarding');
    const due = await tx.query(
      "SELECT 1 FROM tenant_closures WHERE tenant_id=$1 AND purged_at IS NULL AND closed_at<=now()-interval '30 days' FOR UPDATE",
      [tenant],
    );
    if (due.rowCount) {
      for (const table of tenantContent)
        await tx.query('DELETE FROM ' + table + ' WHERE tenant_id=$1', [tenant]);
      await tx.query("DELETE FROM memberships WHERE tenant_id=$1 AND role NOT IN ('owner','billing')", [
        tenant,
      ]);
      await tx.query('UPDATE tenant_closures SET purged_at=now() WHERE tenant_id=$1', [tenant]);
      return 'purged';
    }
    await tx.query('DELETE FROM privacy_exports WHERE tenant_id=$1 AND expires_at<=now()', [tenant]);
    await tx.query('DELETE FROM usage_events WHERE tenant_id=$1 AND expires_at<=now()', [tenant]);
    const { historyDays } = await import('./billing-protection'),
      days = await historyDays(tx, tenant);
    await tx.query(
      "DELETE FROM effort_runs WHERE tenant_id=$1 AND (expires_at<=now() OR started_at<=now()-$2*interval '1 day')",
      [tenant, days],
    );
    // Open admission bindings keep their operational evidence until disposition. Historical reads enforce the plan separately.
    await tx.query(
      "DELETE FROM decision_bindings WHERE tenant_id=$1 AND state='superseded' AND created_at<=now()-$2*interval '1 day'",
      [tenant, days],
    );
    await tx.query(
      "DELETE FROM decision_records d WHERE tenant_id=$1 AND created_at<=now()-$2*interval '1 day' AND NOT EXISTS(SELECT 1 FROM decision_bindings b WHERE b.tenant_id=d.tenant_id AND b.decision=d.decision)",
      [tenant, days],
    );
    await tx.query(
      "DELETE FROM meter_choices c WHERE tenant_id=$1 AND (receipt->>'issued_at')::timestamptz<=now()-$2*interval '1 day' AND NOT EXISTS(SELECT 1 FROM effort_runs r WHERE r.tenant_id=c.tenant_id AND r.decision=c.decision) AND NOT EXISTS(SELECT 1 FROM run_segments s WHERE s.tenant_id=c.tenant_id AND s.decision=c.decision)",
      [tenant, days],
    );
    await tx.query(
      "DELETE FROM github_inbox WHERE tenant_id=$1 AND received_at<now()-interval '30 days' AND NOT EXISTS(SELECT 1 FROM github_outbox o WHERE o.tenant_id=github_inbox.tenant_id AND o.delivery=github_inbox.delivery)",
      [tenant],
    );
    return 'retention_checked';
  });
}
export async function reconcileErasureRestore(manifest: unknown, watermark: unknown) {
  const entries = verifiedErasureJournal(manifest, watermark),
    tenants = new Set<string>();
  for (const record of entries) {
    await getDatabase().transaction((tx) => applyErasure(tx, record));
    if ('tenant' in record.target) tenants.add(record.target.tenant);
  }
  for (const tenant of tenants) await purgeDue(tenant);
  return { decisions: entries.length, tenants: tenants.size };
}
