import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getDatabase } from './client';
import { billingMember } from './billing';
import { context, audit } from './tenant-authority';
import { billingState, type Account } from '../lib/billing';
import { sealJson, openJson } from '../lib/crypto';
import { type GitHubSession } from '../lib/auth';
import { reject, staged } from '../lib/staged-api';
import {
  amountText,
  attestation,
  digest,
  normalizeStatement,
  readSigned,
  statement,
  type Normalized,
} from '../lib/charge-import';
function priceKey() {
  const key = process.env.TOKPOP_FINANCE_DATA_KEY;
  if (!key || Buffer.byteLength(key) < 32) reject(503, 'FINANCE_VAULT_UNCONFIGURED');
  return key;
}
type Window = {
  tenant_id: string;
  window_id: string;
  revision: number;
  account_scope: string;
  provider: string;
  currency: string;
  basis: string;
  starts_at: Date;
  ends_at: Date;
  digest: string;
  settled: boolean;
  sealed: string;
};
type Allocation = {
  component: string;
  run: string;
  attempt: number | null;
  entire: boolean;
  binding: string;
  units: string;
};
async function contents(w: Window) {
  const data = await openJson<Normalized>(w.sealed, priceKey());
  if (data.sourceDigest !== w.digest || data.window !== w.window_id || data.account !== w.account_scope)
    reject(409, 'CHARGE_WINDOW_UNVERIFIED');
  return data;
}
async function currentClaims(tx: PoolClient, w: Window) {
  return (
    await tx.query(
      `SELECT c.scope_hash,c.digest,c.kind,c.starts_at,c.ends_at,b.run_id,b.attempt,b.component,b.entire_component,g.revoked_at,g.run_id AS consent,
      r.deleted_at,r.expires_at,d.revoked_at AS device_revoked, i.state AS installation_state,a.expires_at AS access_expires,m.role
     FROM charge_scope_claims c LEFT JOIN charge_bindings b USING(tenant_id,digest)
     LEFT JOIN effort_runs r ON b.tenant_id=r.tenant_id AND b.run_id=r.run_id
     LEFT JOIN meter_grants g ON b.tenant_id=g.tenant_id AND b.run_id=g.run_id
     LEFT JOIN meter_devices d ON r.tenant_id=d.tenant_id AND r.device_id=d.device_id
     LEFT JOIN installed_repositories ir ON ir.tenant_id=r.tenant_id AND ir.repository=r.repository AND ir.installation=r.installation AND ir.generation=r.installation_generation
     LEFT JOIN app_installations i ON i.tenant_id=ir.tenant_id AND i.installation=ir.installation AND i.generation=ir.generation
     LEFT JOIN repository_access a ON a.tenant_id=r.tenant_id AND a.repository=r.repository AND a.user_id=r.owner AND a.account_generation=r.account_generation AND a.installation_generation=i.generation AND a.access_level='write'
     LEFT JOIN memberships m ON m.tenant_id=r.tenant_id AND m.user_id=r.owner AND m.account_generation=r.account_generation
     WHERE c.tenant_id=$1 AND c.account_scope=$2 AND c.starts_at<$4 AND c.ends_at>$3`,
      [w.tenant_id, w.account_scope, w.starts_at, w.ends_at],
    )
  ).rows;
}
async function allocations(tx: PoolClient, w: Window) {
  const data = await contents(w);
  const matches = await currentClaims(tx, w);
  const originals = (
    await tx.query<Window>(
      `SELECT DISTINCT ON (o.window_id) o.* FROM charge_adjustments a
    JOIN charge_windows o ON o.tenant_id=a.tenant_id AND o.window_id=a.source_window
    WHERE a.tenant_id=$1 AND a.credit_window=$2 AND a.revision=$3 ORDER BY o.window_id,o.revision DESC`,
      [w.tenant_id, w.window_id, w.revision],
    )
  ).rows;
  const sources = new Map<
    string,
    { line: Normalized['lines'][number]; window: Window; claims: typeof matches }
  >();
  for (const origin of originals) {
    if (!origin.settled) continue;
    const claims = await currentClaims(tx, origin);
    for (const line of (await contents(origin)).lines)
      if (!line.credit) sources.set(line.id, { line, window: origin, claims });
  }
  const samePeriod = new Set(data.lines.filter((l) => !l.credit).map((l) => l.id));
  let matched = BigInt(0),
    unassigned = BigInt(0),
    excluded = BigInt(0);
  const items: Allocation[] = [];
  for (const l of data.lines) {
    const n = BigInt(l.units);
    if (['tax', 'subscription', 'overhead'].includes(l.component)) {
      excluded += n;
      continue;
    }
    const external = l.credit && !samePeriod.has(l.credit);
    const source = external && l.credit ? sources.get(l.credit) : undefined;
    if (external && (!source || source.line.scope !== l.scope || source.line.component !== l.component)) {
      unassigned += n;
      continue;
    }
    const anchor = source?.window ?? w;
    const possible = l.scope ? (source?.claims ?? matches).filter((c) => c.scope_hash === l.scope) : [];
    const b = possible[0];
    if (
      !w.settled ||
      possible.length !== 1 ||
      !b.consent ||
      (b.kind === 'exclusive_bucket' && (b.starts_at > anchor.starts_at || b.ends_at < anchor.ends_at)) ||
      b.revoked_at ||
      b.deleted_at ||
      b.device_revoked ||
      b.installation_state !== 'active' ||
      !['owner', 'member', 'editor', 'reviewer'].includes(b.role) ||
      Number(b.access_expires) <= Date.now() ||
      Number(b.expires_at) <= Date.now() ||
      b.component !== l.component
    ) {
      unassigned += n;
      continue;
    }
    matched += n;
    items.push({
      run: b.run_id,
      attempt: b.attempt,
      component: b.component,
      entire: b.entire_component,
      binding: b.digest,
      units: l.units,
    });
  }
  if (amountText(matched + unassigned + excluded) !== data.total) reject(409, 'STATEMENT_IMBALANCE');
  return {
    revision: w.revision,
    currency: w.currency,
    basis: w.basis,
    settled: w.settled,
    digest: w.digest,
    total: data.total,
    matched: amountText(matched),
    unassigned: amountText(unassigned),
    excluded: amountText(excluded),
    items,
  };
}
export async function importCharges(
  user: GitHubSession,
  tenant: string,
  op: 'statement' | 'binding' | 'report',
  raw: unknown,
) {
  staged('PRICE_IMPORT');
  return getDatabase().transaction(async (tx) => {
    await billingMember(tx, user, tenant, true);
    await context(tx, tenant);
    const a = (
      await tx.query<Account>('SELECT * FROM billing_accounts WHERE tenant_id=$1 FOR SHARE', [tenant])
    ).rows[0];
    if (!a || a.plan !== 'team' || !['active', 'canceling'].includes(billingState(a, Date.now())))
      reject(403, 'TEAM_FINANCE_REQUIRED');
    if (op === 'report') {
      const id = z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .safeParse(raw);
      if (!id.success) reject(422, 'INVALID_WINDOW');
      const row = (
        await tx.query<Window>(
          'SELECT * FROM charge_windows WHERE tenant_id=$1 AND window_id=$2 ORDER BY revision DESC LIMIT 1',
          [tenant, id.data],
        )
      ).rows[0];
      if (!row) reject(404, 'INACCESSIBLE');
      const { items, ...summary } = await allocations(tx, row);
      return { ...summary, matchedLines: items.length };
    }
    if (op === 'binding') {
      const b = readSigned(raw, attestation, 'BINDING');
      if (
        b.tenant !== tenant ||
        Date.parse(b.from) >= Date.parse(b.until) ||
        (b.provider === 'dedicated_ci') !== (b.scope.kind === 'ci_job') ||
        (b.provider === 'dedicated_ci') !== (b.component === 'dedicated_ci') ||
        !['model', 'tool', 'dedicated_ci'].includes(b.component)
      )
        reject(422, 'INVALID_BINDING_SCOPE');
      const scopeAccount = digest([tenant, b.provider, b.account]),
        key = digest([scopeAccount, b.scope]),
        proof = digest(b);
      const eligible = await tx.query(
        `SELECT 1 FROM effort_runs r JOIN meter_grants g USING(tenant_id,run_id)
        JOIN meter_devices d ON d.tenant_id=r.tenant_id AND d.device_id=r.device_id
        JOIN installed_repositories ir ON ir.tenant_id=r.tenant_id AND ir.repository=r.repository AND ir.installation=r.installation AND ir.generation=r.installation_generation
        JOIN app_installations i ON i.tenant_id=ir.tenant_id AND i.installation=ir.installation AND i.generation=ir.generation
        JOIN repository_access a ON a.tenant_id=r.tenant_id AND a.repository=r.repository AND a.user_id=r.owner AND a.account_generation=r.account_generation AND a.installation_generation=i.generation AND a.access_level='write'
        JOIN memberships m ON m.tenant_id=r.tenant_id AND m.user_id=r.owner AND m.account_generation=r.account_generation
        WHERE m.role IN ('owner','member','reviewer','editor') AND a.expires_at>now() AND r.tenant_id=$1 AND r.run_id=$2 AND r.deleted_at IS NULL AND r.expires_at>now() AND g.revoked_at IS NULL AND d.revoked_at IS NULL AND i.state='active'
        AND ($3::integer IS NULL OR EXISTS(SELECT 1 FROM run_segments s WHERE s.tenant_id=r.tenant_id AND s.run_id=r.run_id AND s.attempt=$3))
        FOR SHARE OF r,g,d,ir,i,a,m`,
        [tenant, b.run, b.attempt],
      );
      if (!eligible.rowCount) reject(404, 'INACCESSIBLE');
      await tx.query(
        'INSERT INTO charge_scope_claims(tenant_id,digest,account_scope,scope_hash,kind,starts_at,ends_at) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
        [tenant, proof, scopeAccount, key, b.scope.kind, b.from, b.until],
      );
      const inserted = await tx.query(
        'INSERT INTO charge_bindings(tenant_id,digest,account_scope,scope_hash,starts_at,ends_at,run_id,attempt,component,entire_component) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING',
        [
          tenant,
          proof,
          scopeAccount,
          key,
          b.from,
          b.until,
          b.run,
          b.attempt,
          b.component,
          b.entire_component,
        ],
      );
      if (inserted.rowCount) await audit(tx, user, tenant, 'finance.scope_attested', proof);
      return { binding: proof };
    }
    const s = readSigned(raw, statement, 'STATEMENT');
    if (s.tenant !== tenant) reject(403, 'FINANCE_SCOPE');
    const normalized = normalizeStatement(s, true),
      { account, window, sourceDigest } = normalized;
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,79))', [account]);
    const previous = (
      await tx.query<Window>(
        'SELECT * FROM charge_windows WHERE tenant_id=$1 AND window_id=$2 ORDER BY revision DESC LIMIT 1',
        [tenant, window],
      )
    ).rows[0];
    if (previous && s.revision <= previous.revision) {
      const old = (
        await tx.query(
          'SELECT digest FROM charge_windows WHERE tenant_id=$1 AND window_id=$2 AND revision=$3',
          [tenant, window, s.revision],
        )
      ).rows[0];
      if (old?.digest !== sourceDigest) reject(409, 'CHARGE_REVISION_CONFLICT');
      return { window, revision: s.revision, duplicate: true };
    }
    if (s.revision !== (previous?.revision ?? 0) + 1 || s.previous !== (previous?.digest ?? null))
      reject(409, 'CHARGE_REVISION_GAP');
    if (
      (
        await tx.query(
          'SELECT 1 FROM charge_windows WHERE tenant_id=$1 AND account_scope=$2 AND currency=$3 AND basis=$4 AND window_id<>$5 AND starts_at<$7 AND ends_at>$6 LIMIT 1',
          [tenant, account, s.currency, s.basis, window, s.from, s.until],
        )
      ).rowCount
    )
      reject(409, 'OVERLAPPING_CHARGE_WINDOW');
    const localIds = new Set(normalized.lines.map((l) => l.id));
    const credits = normalized.lines.filter((l) => l.credit && !localIds.has(l.credit));
    if (credits.length) {
      const sourceKeys = credits.map((l) => digest([s.currency, s.basis, l.credit]));
      const originals = (
        await tx.query<Window>(
          `SELECT DISTINCT ON (o.window_id) o.* FROM charge_line_sources a
        JOIN charge_windows o ON o.tenant_id=a.tenant_id AND o.window_id=a.window_id
        WHERE a.tenant_id=$1 AND a.source_line=ANY($2) AND o.account_scope=$3 AND o.ends_at<=$4 ORDER BY o.window_id,o.revision DESC`,
          [tenant, sourceKeys, account, s.from],
        )
      ).rows;
      const verified = new Map<string, { line: Normalized['lines'][number]; window: string }>();
      for (const origin of originals)
        if (origin.settled)
          for (const line of (await contents(origin)).lines)
            if (!line.credit) verified.set(line.id, { line, window: origin.window_id });
      const parents = new Set<string>();
      for (const credit of credits) {
        const parent = verified.get(credit.credit!);
        if (!parent || parent.line.scope !== credit.scope || parent.line.component !== credit.component)
          reject(409, 'CREDIT_SOURCE_UNVERIFIED');
        parents.add(parent.window);
      }
      await tx.query(
        'INSERT INTO charge_adjustments(tenant_id,credit_window,revision,source_window) SELECT $1,$2,$3,unnest($4::text[])',
        [tenant, window, s.revision, [...parents]],
      );
    }
    const keys = normalized.lines.map((l) => digest([s.currency, s.basis, l.id]));
    if (keys.length) {
      await tx.query(
        'INSERT INTO charge_line_sources(tenant_id,source_line,window_id) SELECT $1,unnest($2::text[]),$3 ON CONFLICT DO NOTHING',
        [tenant, keys, window],
      );
      if (
        (
          await tx.query(
            'SELECT 1 FROM charge_line_sources WHERE tenant_id=$1 AND source_line=ANY($2) AND window_id<>$3 LIMIT 1',
            [tenant, keys, window],
          )
        ).rowCount
      )
        reject(409, 'CHARGE_LINE_ALREADY_IMPORTED');
    }
    await tx.query(
      'INSERT INTO charge_windows(tenant_id,window_id,revision,account_scope,provider,currency,basis,starts_at,ends_at,digest,settled,sealed) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
      [
        tenant,
        window,
        s.revision,
        account,
        s.provider,
        s.currency,
        s.basis,
        s.from,
        s.until,
        sourceDigest,
        s.final,
        await sealJson(normalized, priceKey()),
      ],
    );
    await audit(tx, user, tenant, 'finance.window_reconciled', sourceDigest);
    return { window, revision: s.revision, duplicate: false };
  });
}
export async function runCharges(tx: PoolClient, tenant: string, run: string) {
  const windows = (
    await tx.query<Window>(
      `SELECT DISTINCT ON (w.window_id) w.* FROM charge_windows w WHERE w.tenant_id=$1 AND EXISTS
    (SELECT 1 FROM charge_bindings b WHERE b.tenant_id=w.tenant_id AND b.account_scope=w.account_scope AND b.run_id=$2
    AND ((b.starts_at<w.ends_at AND b.ends_at>w.starts_at) OR EXISTS
      (SELECT 1 FROM charge_adjustments a JOIN charge_windows p ON p.tenant_id=a.tenant_id AND p.window_id=a.source_window
       WHERE a.tenant_id=w.tenant_id AND a.credit_window=w.window_id AND b.starts_at<p.ends_at AND b.ends_at>p.starts_at))) ORDER BY w.window_id,w.revision DESC LIMIT 101`,
      [tenant, run],
    )
  ).rows;
  if (windows.length > 100) return { complete: false, amounts: [] };
  const amounts = [];
  for (const w of windows) {
    const report = await allocations(tx, w);
    for (const item of report.items)
      if (item.run === run)
        amounts.push({
          component: item.component,
          attempt: item.attempt,
          amount: amountText(BigInt(item.units)),
          currency: w.currency,
          basis: w.basis,
          entire: item.entire,
          binding: item.binding,
          window: w.window_id,
          revision: w.revision,
        });
  }
  return { complete: windows.every((w) => w.settled), amounts };
}
