import { assertionRepository } from '../lib/staging-github';
import { snapshotAssertion } from './run-assertions';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { decisionReceipt, canonicalJson } from '../packages/decision-contracts/src/decision';
import { decodeBatch, errors, MeterError, type Batch } from '../packages/decision-contracts/src/meter';
import { freshSession, type GitHubSession } from '../lib/auth';
import { randomToken } from '../lib/crypto';
import { reject, ServiceError } from '../lib/staged-api';
import { context, audit } from './tenant-authority';
import { getDatabase } from './client';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const validKey = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(s);
const uuid = (s: string) => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s);
const credential = (...parts: string[]) => {
  const secret = process.env.TOKPOP_METER_SECRET;
  if (!secret || secret.length < 32) reject(503, 'METER_CONFIGURATION');
  return createHmac('sha256', secret).update(JSON.stringify(parts)).digest('base64url');
};
type Auth = { tenant: string; grant: string; device: string; ticket: string; fence: number };
export function runHeaders(req: Request): Auth {
  const grant = req.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1],
    device = req.headers.get('x-tokpop-device');
  if (!grant || !device || !/^[A-Za-z0-9_-]{43}$/.test(device)) reject(401, 'UNAUTHENTICATED');
  const tenant = req.headers.get('x-tokpop-tenant'),
    ticket = req.headers.get('x-tokpop-ticket'),
    fence = Number(req.headers.get('x-tokpop-fence'));
  if (
    !validKey(tenant) ||
    !ticket ||
    !/^[A-Za-z0-9_-]{43}$/.test(ticket) ||
    !Number.isSafeInteger(fence) ||
    fence < 1
  )
    reject(403, 'SCOPE_MISMATCH');
  return { tenant, grant, device, ticket, fence };
}
async function member(tx: PoolClient, user: GitHubSession, tenant: string) {
  if (!freshSession(user)) reject(401, 'REAUTHENTICATE');
  await context(tx, tenant);
  const { rows } = await tx.query(
    'SELECT role FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3 FOR SHARE',
    [tenant, user.userId, user.generation],
  );
  if (!rows.length || ['viewer', 'billing'].includes(rows[0].role)) reject(404, 'INACCESSIBLE');
}
// The dedicated device-link flow calls this after the owner explicitly approves run contribution.
export async function linkMeterDevice(user: GitHubSession, tenant: string) {
  return getDatabase().transaction(async (tx) => {
    await member(tx, user, tenant);
    const token = randomToken();
    const { rows } = await tx.query(
      'INSERT INTO meter_devices(tenant_id,user_id,account_generation,token_hash) VALUES($1,$2,$3,$4) RETURNING device_id',
      [tenant, user.userId, user.generation, sha(token)],
    );
    await audit(tx, user, tenant, 'meter.device_linked', rows[0].device_id);
    return { device: rows[0].device_id, token };
  });
}
// Called in the decision issuer's transaction. The HTTP registration route accepts only the stored ID.
export async function recordRunChoice(tx: PoolClient, issued: unknown) {
  const receipt = decisionReceipt.parse(issued);
  if (!['select', 'reuse'].includes(receipt.action)) reject(422, 'DECISION_REQUIRED');
  await context(tx, receipt.scope.tenant);
  const result = await tx.query(
    `INSERT INTO meter_choices(tenant_id,decision,repository,receipt)
    VALUES($1,$2,$3,$4) ON CONFLICT(tenant_id,decision) DO NOTHING`,
    [receipt.scope.tenant, receipt.decision_id, receipt.scope.repository, receipt],
  );
  if (!result.rowCount) {
    const prior = await tx.query('SELECT receipt FROM meter_choices WHERE tenant_id=$1 AND decision=$2', [
      receipt.scope.tenant,
      receipt.decision_id,
    ]);
    if (canonicalJson(prior.rows[0]?.receipt) !== canonicalJson(receipt)) reject(409, 'DECISION_CHANGED');
  }
}
type CreateRequest = {
  tenant: string;
  decision: string;
  source: string;
  adapter: number;
  model: string;
  basis: string;
  share: true;
};
function registration(value: unknown): CreateRequest {
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).sort().join() !== 'adapter,basis,decision,model,share,source,tenant'
  )
    reject(422, 'INVALID_SHAPE');
  const v = value as CreateRequest;
  if (v.share !== true) reject(403, 'NO_CONSENT');
  if (
    ![v.tenant, v.decision, v.model].every(validKey) ||
    !['claude', 'codex'].includes(v.source) ||
    !Number.isSafeInteger(v.adapter) ||
    v.adapter <= 0 ||
    !['api', 'subscription', 'unknown'].includes(v.basis)
  )
    reject(422, 'INVALID_SHAPE');
  return v;
}
export async function createRun(user: GitHubSession, device: string, key: string | null, body: unknown, proofConnect=assertionRepository) {
  return getDatabase().transaction((tx) => createRunIn(tx, user, device, key, body,false,proofConnect));
}
export async function createRunIn(
  tx: PoolClient,
  user: GitHubSession,
  device: string,
  key: string | null,
  body: unknown,
  localContribution = false,
  proofConnect=assertionRepository,
) {
  const v = registration(body);
  if (!validKey(key)) reject(422, 'IDEMPOTENCY_KEY');
  if (!/^[A-Za-z0-9_-]{43}$/.test(device)) reject(401, 'UNAUTHENTICATED');
  const requestKey = sha(key);

  await member(tx, user, v.tenant);
  const d = (
    await tx.query(
      `SELECT device_id FROM meter_devices WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3
      AND token_hash=$4 AND revoked_at IS NULL FOR UPDATE`,
      [v.tenant, user.userId, user.generation, sha(device)],
    )
  ).rows[0];
  if (!d) reject(403, 'SCOPE_MISMATCH');
  if ((await tx.query('SELECT 1 FROM run_withdrawals WHERE tenant_id=$1 AND device_id=$2 AND request_key=$3',[v.tenant,d.device_id,requestKey])).rowCount) reject(409,'RUN_WITHDRAWN');
  const catalog = await tx.query(
    'SELECT 1 FROM meter_source_catalog WHERE source=$1 AND adapter=$2 AND model=$3 AND active FOR SHARE',
    [v.source, v.adapter, v.model],
  );
  if (!catalog.rowCount) reject(422, 'UNSUPPORTED_MODEL');
  const { rows } = await tx.query(
    `SELECT c.receipt,c.repository,i.installation,i.generation,r.target,coalesce(r.enrollment_epoch,r.generation) AS repository_epoch FROM meter_choices c
      JOIN installed_repositories r USING(tenant_id,repository) JOIN app_installations i USING(tenant_id,installation,generation)
      JOIN repository_access a ON a.tenant_id=r.tenant_id AND a.repository=r.repository AND a.installation_generation=i.generation
      WHERE c.tenant_id=$1 AND c.decision=$2 AND i.state='active' AND a.user_id=$3 AND a.account_generation=$4
      AND a.access_level='write' AND a.expires_at>now() FOR SHARE OF c,i,r,a`,
    [v.tenant, v.decision, user.userId, user.generation],
  );
  if (!rows.length) reject(404, 'INACCESSIBLE');
  const stored = rows[0],
    parsed = decisionReceipt.safeParse(stored.receipt);
  if (!parsed.success) reject(409, 'DECISION_CHANGED');
  const choice = parsed.data,
    candidate = choice.candidates.find((c) => c.artifact_id === choice.selected_id);
  if (
    !['select', 'reuse'].includes(choice.action) ||
    !candidate ||
    candidate.status !== 'eligible' ||
    choice.scope.tenant !== v.tenant ||
    choice.scope.actor !== user.userId ||
    choice.decision_id !== v.decision ||
    choice.scope.repository !== stored.repository ||
    choice.scope.target !== stored.target ||
    choice.scope.installation !== stored.installation ||
    choice.scope.generation !== stored.generation
  )
    reject(409, 'DECISION_CHANGED');
  const hash = sha(canonicalJson(v));
  const prior = (
    await tx.query(
      `SELECT r.*,l.stream_id,l.span_id,l.fence,l.expires_at AS lease_expiry,g.revoked_at,g.expires_at AS grant_expiry,g.revision
      FROM effort_runs r JOIN meter_grants g USING(tenant_id,run_id) JOIN source_leases l USING(tenant_id,run_id)
      WHERE r.tenant_id=$1 AND r.owner=$2 AND r.device_id=$3 AND r.request_key=$4`,
      [v.tenant, user.userId, d.device_id, requestKey],
    )
  ).rows[0];
  if (prior) {
    if (prior.request_hash !== hash) reject(409, 'EVENT_CONFLICT');
    if (
      prior.deleted_at ||
      prior.revoked_at ||
      prior.state !== 'active' ||
      prior.grant_expiry <= new Date() ||
      prior.lease_expiry <= new Date() ||
      prior.fence !== 1
    )
      reject(403, 'SCOPE_MISMATCH');
    return tokens(
      v.tenant,
      prior.run_id,
      d.device_id,
      prior.stream_id,
      prior.span_id,
      prior.fence,
      prior.lease_expiry,
    );
  }
  if (
    (!localContribution && Date.parse(choice.expires_at) <= Date.now()) ||
    Date.parse(choice.issued_at) > Date.now()
  )
    reject(409, 'DECISION_EXPIRED');
  const run = randomUUID(),
    stream = randomUUID(),
    span = randomUUID(),
    expires = new Date(Date.now() + 10 * 60000);
  const receipt = tokens(v.tenant, run, d.device_id, stream, span, 1, expires);
  const {historyDays}=await import('./billing-protection');
  const retention=await historyDays(tx,v.tenant);
  await tx.query(
    `INSERT INTO effort_runs(tenant_id,run_id,owner,account_generation,device_id,repository,installation,installation_generation,decision,state,expires_at,request_key,request_hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',now()+$12*interval '1 day',$10,$11)`,
    [
      v.tenant,
      run,
      user.userId,
      user.generation,
      d.device_id,
      choice.scope.repository,
      stored.installation,
      stored.generation,
      v.decision,
      requestKey,
      hash,
      retention,
    ],
  );
  await snapshotAssertion(tx,run,choice,localContribution,stored.repository_epoch,proofConnect);
  await tx.query('INSERT INTO run_segments VALUES($1,$2,1,1,$3,$4,$5)', [
    v.tenant,
    run,
    candidate.artifact_id,
    candidate.artifact,
    v.decision,
  ]);
  await tx.query(
    "INSERT INTO meter_grants VALUES($1,$2,1,$3,'run:contribute',now()+interval '24 hours',null)",
    [v.tenant, run, sha(receipt.grant)],
  );
  await tx.query('INSERT INTO source_leases VALUES($1,$2,$3,$4,1,1,$5,$6,$7,$8,1,$9,$10)', [
    v.tenant,
    run,
    stream,
    span,
    v.source,
    v.adapter,
    v.model,
    v.basis,
    sha(receipt.ticket),
    expires,
  ]);
  if(process.env.TOKPOP_COST_COHORTS==='1') {
    const {enrollCohort}=await import('./cohort-enrollment');
    await enrollCohort(tx,choice,run,stored.repository_epoch,v);
  }
  await audit(tx, user, v.tenant, 'meter.sharing_approved', run);
  return receipt;
}
export function tokens(
  tenant: string,
  run: string,
  device: string,
  stream: string,
  span: string,
  fence: number,
  expires: Date,
) {
  return {
    run,
    stream,
    span,
    fence,
    grant_revision: 1,
    grant: credential('grant', tenant, run, device),
    ticket: credential('ticket', tenant, run, device, stream, String(fence)),
    expires_at: expires.toISOString(),
  };
}
async function authorize(tx: PoolClient, run: string, a: Auth, renew = false) {
  if (!uuid(run)) reject(404, 'INACCESSIBLE');
  await context(tx, a.tenant);
  const { rows } = await tx.query(
    `SELECT r.device_id,r.owner,r.repository,r.state,r.deleted_at,r.expires_at AS run_expiry,r.started_at,
    l.*,g.revoked_at,g.expires_at AS grant_expiry,g.revision,g.token_hash,d.token_hash AS device_hash,d.revoked_at AS device_revoked,
    cat.active AS catalog_active,coalesce(t.earliest,(c.receipt->>'issued_at')::timestamptz) AS decision_start
    FROM effort_runs r JOIN meter_grants g USING(tenant_id,run_id) JOIN source_leases l USING(tenant_id,run_id)
    JOIN meter_devices d ON d.tenant_id=r.tenant_id AND d.device_id=r.device_id AND d.user_id=r.owner AND d.account_generation=r.account_generation
    JOIN memberships m ON m.tenant_id=r.tenant_id AND m.user_id=r.owner AND m.account_generation=r.account_generation
    JOIN meter_choices c ON c.tenant_id=r.tenant_id AND c.decision=r.decision
    LEFT JOIN meter_transfers t ON t.tenant_id=r.tenant_id AND t.run_id=r.run_id
    JOIN installed_repositories p ON p.tenant_id=r.tenant_id AND p.repository=r.repository AND p.installation=r.installation AND p.generation=r.installation_generation
    JOIN app_installations i ON i.tenant_id=p.tenant_id AND i.installation=p.installation AND i.generation=p.generation
    JOIN repository_access ra ON ra.tenant_id=r.tenant_id AND ra.repository=r.repository AND ra.user_id=r.owner AND ra.account_generation=r.account_generation
      AND ra.installation_generation=i.generation
    JOIN meter_source_catalog cat USING(source,adapter,model)
    WHERE r.tenant_id=$1 AND r.run_id=$2 AND d.token_hash=$3 AND g.token_hash=$4 AND g.audience='run:contribute' AND m.role NOT IN ('billing','viewer')
      AND i.state='active' AND ra.expires_at>now() AND ra.access_level='write' FOR UPDATE OF r,l FOR SHARE OF g,d,m,p,i,ra,cat`,
    [a.tenant, run, sha(a.device), sha(a.grant)],
  );
  if (!rows.length) reject(404, 'INACCESSIBLE');
  const row = rows.find((r) => r.ticket_hash === sha(a.ticket)) ?? rows[0],
    now = new Date();
  if (
    row.revoked_at ||
    row.device_revoked ||
    row.deleted_at ||
    row.state !== 'active' ||
    row.run_expiry <= now ||
    row.grant_expiry <= now
  )
    reject(403, 'SCOPE_MISMATCH');
  if (row.ticket_hash !== sha(a.ticket) || row.fence !== a.fence) reject(409, 'STALE_LEASE');
  if (!renew && row.expires_at <= now) reject(403, 'LEASE_EXPIRED');
  if (!row.catalog_active) reject(422, 'UNSUPPORTED_MODEL');
  return row;
}
export async function renewLease(run: string, a: Auth) {
  return getDatabase().transaction(async (tx) => {
    const row = await authorize(tx, run, a, true),
      fence = row.fence + 1;
    const expires = new Date(
      Math.min(Date.now() + 600000, row.grant_expiry.getTime(), row.run_expiry.getTime()),
    );
    const { ticket } = tokens(a.tenant, run, row.device_id, row.stream_id, row.span_id, fence, expires);
    await tx.query(
      'UPDATE source_leases SET fence=$4,ticket_hash=$5,expires_at=$6 WHERE tenant_id=$1 AND run_id=$2 AND stream_id=$3',
      [a.tenant, run, row.stream_id, fence, sha(ticket), expires],
    );
    return { ticket, fence, expires_at: expires.toISOString() };
  });
}
export async function revokeRun(user: GitHubSession, tenant: string, run: string) {
  return getDatabase().transaction(async (tx) => {
    if (process.env.TOKPOP_PRIVACY_OPS==='1') await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,69))',[tenant]);
    await member(tx, user, tenant);
    if (!uuid(run)) reject(404, 'INACCESSIBLE');
    const { rows } = await tx.query(
      'SELECT owner,device_id,request_key FROM effort_runs WHERE tenant_id=$1 AND run_id=$2 FOR UPDATE',
      [tenant, run],
    );
    if (rows[0]?.owner !== user.userId) reject(404, 'INACCESSIBLE');
    if (process.env.TOKPOP_PRIVACY_OPS==='1') {
      const {withdrawSharedRun}=await import('./erasure');
      await withdrawSharedRun(tx,tenant,run,rows[0].device_id,rows[0].request_key);
    }
    await tx.query(
      'UPDATE meter_grants SET revoked_at=now(),revision=revision+1 WHERE tenant_id=$1 AND run_id=$2 AND revoked_at IS NULL',
      [tenant, run],
    );
    await audit(tx, user, tenant, 'meter.sharing_revoked', run);
    return { revoked: true };
  });
}
export async function acceptBatch(run: string, a: Auth, key: string | null, read: () => Promise<string>, transaction?: PoolClient) {
  if (!validKey(key)) reject(422, 'IDEMPOTENCY_KEY');
  const accept = async (tx:PoolClient) => {
    const lease = await authorize(tx, run, a);
    const raw = await read();
    let b: Batch;
    try {
      b = decodeBatch(raw);
    } catch (e) {
      if (e instanceof MeterError) reject(errors[e.code], e.code);
      throw e;
    }
    if (b.run !== run || b.stream !== lease.stream_id || b.grant_revision !== lease.revision)
      reject(403, 'SCOPE_MISMATCH');
    const ids = [a.tenant, run, b.stream],
      bodyHash = sha(raw);
    const opaque = (value: string) => sha(canonicalJson([...ids, value]));
    const requestKey = opaque(key),
      batchId = opaque(b.batch);
    const prior = await tx.query(
      'SELECT request_key,batch,body_hash,ack FROM meter_batches WHERE tenant_id=$1 AND run_id=$2 AND stream_id=$3 AND (request_key=$4 OR batch=$5)',
      [...ids, requestKey, batchId],
    );
    async function queue(kind: string, work: string) {
      await tx.query(
        'INSERT INTO meter_outbox(tenant_id,run_id,stream_id,work_key,kind,fence) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
        [...ids, work, kind, a.fence],
      );
    }
    if (prior.rows.length) {
      if (prior.rows.length === 1 && prior.rows[0].body_hash === bodyHash && prior.rows[0].batch === batchId)
        return { ack: prior.rows[0].ack };
      await queue('EVENT_CONFLICT', requestKey);
      return { conflict: 'EVENT_CONFLICT' };
    }
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,42))', [a.tenant]);
    const count = await tx.query(
      "SELECT count(*)::int n FROM meter_batches WHERE tenant_id=$1 AND created_at>now()-interval '1 minute'",
      [a.tenant],
    );
    if (count.rows[0].n >= 120) reject(429, 'QUOTA');
    if (b.last > 10000 || b.events.some((e) => e.rev > 10000 || e.seq > 10000)) reject(429, 'QUOTA');
    await tx.query('SAVEPOINT batch_events');
    try {
      for (const e of b.events) {
        if (
          e.span !== lease.span_id ||
          e.attempt !== lease.attempt ||
          e.segment !== lease.segment ||
          e.source !== lease.source ||
          e.adapter !== lease.adapter ||
          e.model !== lease.model ||
          e.basis !== lease.basis ||
          e.rate_key !== null ||
          Date.parse(e.time_bucket_utc) < Date.parse(lease.decision_start) ||
          Date.parse(e.time_bucket_utc) > Date.now() + 60000
        )
          reject(422, 'INVALID_SCOPE_OR_CATALOG');
        const digest = sha(canonicalJson(e)),
          eventId = opaque(e.event);
        const existing = await tx.query(
          'SELECT event,rev,seq,digest FROM usage_events WHERE tenant_id=$1 AND run_id=$2 AND stream_id=$3 AND (seq=$4 OR (event=$5 AND rev=$6))',
          [...ids, e.seq, eventId, e.rev],
        );
        if (existing.rows.length) {
          if (existing.rows.length === 1 && existing.rows[0].digest === digest) continue;
          reject(
            409,
            existing.rows.some((r) => r.event === eventId && r.rev === e.rev)
              ? 'EVENT_CONFLICT'
              : 'SEQUENCE_CONFLICT',
          );
        }
        if (
          e.rev > 1 &&
          !(
            await tx.query(
              'SELECT 1 FROM usage_events WHERE tenant_id=$1 AND run_id=$2 AND stream_id=$3 AND event=$4 AND rev=$5 AND seq<$6',
              [...ids, eventId, e.rev - 1, e.seq],
            )
          ).rowCount
        )
          reject(409, 'REVISION_GAP');
        await tx.query(
          `INSERT INTO usage_events(tenant_id,run_id,stream_id,event,rev,seq,digest,units,coverage,gap_codes,time_bucket,duration_ms,rate_key,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,least($14::timestamptz,now()+interval '30 days'))`,
          [
            ...ids,
            eventId,
            e.rev,
            e.seq,
            digest,
            e.units,
            e.coverage,
            JSON.stringify(e.gap_codes),
            e.time_bucket_utc,
            e.duration_ms,
            e.rate_key,
            lease.run_expiry,
          ],
        );
      }
    } catch (e) {
      if (!(e instanceof ServiceError) || e.status !== 409) throw e;
      await tx.query('ROLLBACK TO SAVEPOINT batch_events');
      await queue(e.code, requestKey);
      return { conflict: e.code };
    }
    await tx.query(
      "DELETE FROM run_gaps WHERE tenant_id=$1 AND run_id=$2 AND stream_id=$3 AND code='MISSING_RANGE'",
      ids,
    );
    await tx.query(
      `WITH intervals AS (SELECT seq,lag(seq,1,0) OVER(ORDER BY seq) previous FROM usage_events WHERE tenant_id=$1 AND run_id=$2 AND stream_id=$3)
      INSERT INTO run_gaps SELECT $1,$2,$3,'MISSING_RANGE',previous+1,seq-1 FROM intervals WHERE seq>previous+1`,
      ids,
    );
    const ack = { accepted: [b.first, b.last], grant_revision: lease.revision };
    await tx.query(
      'INSERT INTO meter_batches(tenant_id,run_id,stream_id,request_key,batch,body_hash,ack) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [...ids, requestKey, batchId, bodyHash, ack],
    );
    await queue('refresh_receipt', requestKey);
    return { ack };
  };
  const result = transaction ? await accept(transaction) : await getDatabase().transaction(accept);
  if (result.conflict) reject(409, result.conflict);
  return result.ack;
}
