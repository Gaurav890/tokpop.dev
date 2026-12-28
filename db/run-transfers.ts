import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { canonicalJson, decisionReceipt } from '../packages/decision-contracts/src/decision';
import {
  transferPlan,
  transferEvents,
  type TransferPlan,
} from '../packages/decision-contracts/src/meter/transfer';
import { freshSession, type GitHubSession } from '../lib/auth';
import { hash } from '../lib/decision-catalog';
import { reject } from '../lib/staged-api';
import { authorize, budget, type LinkToken } from './decision-links';
import { getDatabase } from './client';
import { context, audit } from './tenant-authority';
import { createRunIn, acceptBatch, tokens } from './run-intake';

export async function startTransfer(t: LinkToken, id: string, secret: string, value: unknown) {
  const plan = transferPlan.parse(value);
  return getDatabase().transaction(async (tx) => {
    const a = await authorize(tx, t, 'create');
    await budget(tx, 'transfer:' + a.link, 20);
    if ((await tx.query('SELECT 1 FROM transfer_withdrawals WHERE tenant_id=$1 AND id=$2',[a.tenant,id])).rowCount) reject(409,'CONSENT_WITHDRAWN');
    const earliest = Math.min(...plan.spans.map((s) => Date.parse(s.started_at)));
    if (
      earliest < Date.now() - 14 * 86400000 ||
      plan.spans.some((s) => Date.parse(s.started_at) > Date.now() + 60000)
    )
      reject(422, 'RANGE_UNAVAILABLE');
    await verifyChoices(tx, a, plan);
    const r = await tx.query(
      `INSERT INTO meter_transfers(tenant_id,id,actor,account_generation,link,repository,secret_hash,plan,expires_at,earliest)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '10 minutes',$9) ON CONFLICT DO NOTHING`,
      [a.tenant, id, a.actor, a.account, a.link, a.repository, hash(secret), plan, new Date(earliest)],
    );
    if (!r.rowCount) {
      const prior = await transfer(tx, t, id, secret);
      if (canonicalJson(prior.plan) !== canonicalJson(plan)) reject(409, 'CONSENT_CHANGED');
      if (!prior.run_id && +prior.expires_at < Date.now()) reject(409, 'CONSENT_EXPIRED');
    }
    return { verification_path: '/api/v2/run-transfers/' + a.tenant + '/' + id + '/confirm' };
  });
}
type Scope = {
  tenant: string;
  repository: string;
  generation: number;
  installation: string;
  actor: string;
  target: string;
};
async function verifyChoices(tx: PoolClient, a: Scope, plan: TransferPlan) {
  const choices = new Map<string, { artifact: string; identity: unknown }>();
  for (const s of plan.spans) {
    const key = s.decision;
    if (!choices.has(key)) {
      const { rows } = await tx.query(
        'SELECT receipt FROM meter_choices WHERE tenant_id=$1 AND repository=$2 AND decision=$3 FOR SHARE',
        [a.tenant, a.repository, key],
      );
      if (!rows.length) reject(404, 'INACCESSIBLE');
      const r = decisionReceipt.parse(rows[0].receipt),
        c = r.candidates.find((c) => c.artifact_id === r.selected_id);
      if (
        !c ||
        r.scope.actor !== a.actor ||
        r.scope.generation !== a.generation ||
        r.scope.installation !== a.installation ||
        r.scope.target !== a.target
      )
        reject(403, 'SCOPE_MISMATCH');
      choices.set(key, { artifact: c.artifact_id, identity: c.artifact });
    }
    if (choices.get(key)!.artifact !== s.artifact) reject(409, 'DECISION_CHANGED');
    if (
      !(
        await tx.query(
          'SELECT 1 FROM meter_source_catalog WHERE source=$1 AND adapter=$2 AND model=$3 AND active FOR SHARE',
          [s.source, s.adapter, s.model],
        )
      ).rowCount
    )
      reject(422, 'UNSUPPORTED_MODEL');
  }
  return choices;
}
async function transfer(tx: PoolClient, t: LinkToken, id: string, secret: string, allowRevoked = false) {
  const a = await authorize(tx, t, 'create');
  const { rows } = await tx.query(
    'SELECT * FROM meter_transfers WHERE tenant_id=$1 AND id=$2 AND link=$3 AND actor=$4 AND account_generation=$5 AND secret_hash=$6 AND (revoked_at IS NULL OR $7) FOR UPDATE',
    [a.tenant, id, a.link, a.actor, a.account, hash(secret), allowRevoked],
  );
  if (!rows.length) reject(404, 'INACCESSIBLE');
  return rows[0];
}
export async function consentScreen(tenant: string, id: string, user: GitHubSession, approve = false) {
  if (!freshSession(user)) reject(401, 'REAUTHENTICATE');
  return getDatabase().transaction(async (tx) => {
    await context(tx, tenant);
    const { rows } = await tx.query(
      `SELECT t.* FROM meter_transfers t JOIN decision_links l ON l.tenant_id=t.tenant_id AND l.id=t.link
      WHERE t.tenant_id=$1 AND t.id=$2 AND t.actor=$3 AND t.account_generation=$4 AND t.revoked_at IS NULL AND l.revoked_at IS NULL
      AND l.expires_at>now() AND t.expires_at>now() FOR UPDATE OF t`,
      [tenant, id, user.userId, user.generation],
    );
    if (!rows.length) reject(404, 'INACCESSIBLE');
    if (approve) {
      await tx.query(
        'UPDATE meter_transfers SET approved_at=coalesce(approved_at,now()) WHERE tenant_id=$1 AND id=$2',
        [tenant, id],
      );
      await audit(tx, user, tenant, 'meter.preview_approved', id);
    }
    return {
      tenant,
      repository: rows[0].repository,
      plan: transferPlan.parse(rows[0].plan),
      approved: approve || !!rows[0].approved_at,
    };
  });
}
export async function transferStatus(t: LinkToken, id: string, secret: string, revoke = false) {
  return getDatabase().transaction(async (tx) => {
    if(revoke && process.env.TOKPOP_PRIVACY_OPS==='1') {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,69))',[t.tenant]);
      const a=await authorize(tx,t,'create');
      if((await tx.query('SELECT 1 FROM transfer_withdrawals WHERE tenant_id=$1 AND id=$2 AND link=$3 AND secret_hash=$4',[a.tenant,id,a.link,hash(secret)])).rowCount) return {state:'revoked'};
      const row=await transfer(tx,t,id,secret,true),{recordErasure}=await import('../lib/erasure-journal'),{applyErasure}=await import('./erasure');
      const run=row.run_id?(await tx.query('SELECT device_id,request_key FROM effort_runs WHERE tenant_id=$1 AND run_id=$2 FOR UPDATE',[a.tenant,row.run_id])).rows[0]:null;
      await applyErasure(tx,recordErasure({kind:'transfer',tenant:a.tenant,id,link:a.link,secret:hash(secret),
        contribution:run?{run:row.run_id,device:run.device_id,request:run.request_key}:null}));
      return {state:'revoked'};
    }
    const row = await transfer(tx, t, id, secret, revoke);
    if (revoke) {
      if (row.run_id)
        await tx.query(
          'UPDATE meter_grants SET revoked_at=now(),revision=revision+1 WHERE tenant_id=$1 AND run_id=$2 AND revoked_at IS NULL',
          [t.tenant, row.run_id],
        );
      await tx.query('UPDATE meter_transfers SET revoked_at=now() WHERE tenant_id=$1 AND id=$2', [
        t.tenant,
        id,
      ]);
      return { state: 'revoked' };
    }
    if (!row.run_id && +row.expires_at < Date.now()) reject(409, 'CONSENT_EXPIRED');
    return { state: row.run_id ? 'sent' : row.approved_at ? 'approved' : 'pending', run: row.run_id };
  });
}
export async function sendTransfer(t: LinkToken, id: string, secret: string, read: () => Promise<unknown>) {
  return getDatabase().transaction(async (tx) => {
    const a = await authorize(tx, t, 'create'),
      row = await transfer(tx, t, id, secret);
    if (!row.approved_at) reject(403, 'NO_CONSENT');
    if (row.run_id) return { state: 'sent', run: row.run_id, timing: 'local_only' };
    if (+row.expires_at < Date.now()) reject(409, 'CONSENT_EXPIRED');
    const plan = transferPlan.parse(row.plan),
      events = transferEvents.parse(await read());
    if (
      plan.spans.length !== events.length ||
      plan.spans.some((s, i) => events[i].length !== s.count || hash(canonicalJson(events[i])) !== s.digest)
    )
      reject(409, 'PREVIEW_CHANGED');
    const choices = await verifyChoices(tx, a, plan);
    const user = {
      userId: a.actor,
      generation: a.account,
      login: a.login,
      name: '',
      avatarUrl: '',
      authenticatedAt: Math.floor(+row.approved_at / 1000),
      exp: Math.floor(+row.expires_at / 1000),
    };
    const device = randomBytes(32).toString('base64url'),
      deviceId = randomUUID();
    await tx.query(
      'INSERT INTO meter_devices(tenant_id,device_id,user_id,account_generation,token_hash) VALUES($1,$2,$3,$4,$5)',
      [a.tenant, deviceId, a.actor, a.account, hash(device)],
    );
    const first = plan.spans[0],
      registration = await createRunIn(
        tx,
        user,
        device,
        id,
        {
          tenant: a.tenant,
          source: first.source,
          adapter: first.adapter,
          model: first.model,
          basis: first.basis,
          decision: first.decision,
          share: true,
        },
        true,
      );
    await tx.query('UPDATE meter_transfers SET run_id=$3 WHERE tenant_id=$1 AND id=$2', [
      a.tenant,
      id,
      registration.run,
    ]);
    for (const [i, s] of plan.spans.entries()) {
      let lease = registration;
      if (i) {
        const c = choices.get(s.decision)!;
        const segment = await tx.query(
          `INSERT INTO run_segments VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
          [a.tenant, registration.run, s.segment, s.attempt, c.artifact, c.identity, s.decision],
        );
        if (
          !segment.rowCount &&
          !(
            await tx.query(
              'SELECT 1 FROM run_segments WHERE tenant_id=$1 AND run_id=$2 AND segment=$3 AND attempt=$4 AND decision=$5 AND artifact=$6',
              [a.tenant, registration.run, s.segment, s.attempt, s.decision, s.artifact],
            )
          ).rowCount
        )
          reject(409, 'SEGMENT_CONFLICT');
        lease = tokens(
          a.tenant,
          registration.run,
          deviceId,
          randomUUID(),
          randomUUID(),
          1,
          new Date(registration.expires_at),
        );
        await tx.query('INSERT INTO source_leases VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$11,$12)', [
          a.tenant,
          lease.run,
          lease.stream,
          lease.span,
          s.attempt,
          s.segment,
          s.source,
          s.adapter,
          s.model,
          s.basis,
          hash(lease.ticket),
          lease.expires_at,
        ]);
      }
      if (
        events[i].some(
          (e, j) =>
            e.span !== s.span ||
            e.seq !== j + 1 ||
            e.attempt !== s.attempt ||
            e.segment !== s.segment ||
            e.time_bucket_utc !== s.started_at,
        )
      )
        reject(422, 'INVALID_SCOPE_OR_CATALOG');
      for (let n = 0; n < events[i].length; n += 100) {
        const slice = events[i].slice(n, n + 100).map((e) => ({ ...e, span: lease.span }));
        const body = {
          schema: 'meter.batch.v1',
          run: lease.run,
          stream: lease.stream,
          batch: 'batch-' + n,
          grant_revision: 1,
          first: n + 1,
          last: n + slice.length,
          events: slice,
        };
        await acceptBatch(
          lease.run,
          { tenant: a.tenant, device, grant: lease.grant, ticket: lease.ticket, fence: 1 },
          'part-' + n,
          async () => JSON.stringify(body),
          tx,
        );
      }
    }
    await tx.query("UPDATE effort_runs SET state='stopped' WHERE tenant_id=$1 AND run_id=$2", [
      a.tenant,
      registration.run,
    ]);
    return { state: 'sent', run: registration.run, timing: 'local_only' };
  });
}
