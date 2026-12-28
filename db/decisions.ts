import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { PoolClient } from 'pg';
import { freshSession, type GitHubSession } from '../lib/auth';
import { context } from './tenant-authority';
import { getDatabase } from './client';
import { activePolicy } from './policy';
import { historyDays } from './billing-protection';
import { recordRunChoice } from './run-intake';
import { authorize, budget, type BrowserBinding, type Capability, type LinkToken } from './decision-links';
import { catalog, constraintsDigest, hash, publicQuery } from '../lib/decision-catalog';
import { repositoryProof, type Authority } from '../lib/decision-proof';
import { canonicalJson } from '../packages/decision-contracts/src/decision';
import { gitOid, id, importer } from '../packages/decision-contracts/src/shared';
import { select, type Input, type Resolution } from '../packages/resolver/src';
import { reject } from '../lib/staged-api';

export const chooseBody = publicQuery.extend({ importer, base_oid: gitOid.optional() });
export const bindingBody = z.strictObject({
  repository_id: id,
  pull_request: z.int().positive().max(2147483647),
  head_oid: gitOid,
  importer,
});
type Observed = Awaited<ReturnType<typeof repositoryProof>>;
type Proof = Pick<Observed, 'base' | 'inventory' | 'changes'> &
  Partial<Pick<Observed, 'modules' | 'head_modules' | 'head_inventory'>>;
type Prove = (a: Authority, dir: string, bind?: { pull_request: number; head_oid: string }) => Promise<Proof>;
async function load(
  tx: PoolClient,
  a: Authority,
  ref: string,
): Promise<{ input: Input; result: Resolution }> {
  const r = await tx.query(
    'SELECT input,result FROM decision_records WHERE tenant_id=$1 AND repository=$2 AND decision=$3',
    [a.tenant, a.repository, ref],
  );
  if (!r.rows.length) reject(404, 'INACCESSIBLE');
  return r.rows[0];
}
async function resolve(
  tx: PoolClient,
  a: Authority,
  b: z.infer<typeof chooseBody>,
  proof: Proof,
  decisionId: string,
) {
  await tx.query('SELECT tenant_id FROM organizations WHERE tenant_id=$1 FOR SHARE', [a.tenant]);
  const head = await activePolicy(tx, a.tenant, a.repository);
  const policy = head.effective,
    entries = await catalog(tx, true),
    now = new Date();
  for (const entry of entries) {
    const approved = policy.approvals?.find(
      (p) =>
        p.repository === a.repository &&
        p.target === a.target &&
        p.importer === b.importer &&
        canonicalJson(p.artifact) === canonicalJson(entry.artifact) &&
        Date.parse(p.expires_at) > +now,
    );
    if (
      approved &&
      proof.inventory.items.some((i) => canonicalJson(i.artifact) === canonicalJson(entry.artifact))
    ) {
      entry.availability = 'approved_direct';
      entry.approval_expires_at = approved.expires_at;
    }
  }
  const required = policy.bindings.filter(
    (p) => p.target === a.target && p.importer === b.importer && p.task === b.task,
  );
  for (const approval of policy.approvals ?? []) {
    if (
      approval.artifact.source !== 'internal' ||
      !approval.module_path ||
      approval.repository !== a.repository ||
      approval.target !== a.target ||
      approval.importer !== b.importer ||
      proof.modules?.[approval.module_path] !== approval.artifact.reference_digest ||
      !required.some((x) => x.name === approval.artifact.name && x.profile === b.profile) ||
      Date.parse(approval.expires_at) <= +now
    )
      continue;
    if (!entries.some((e) => canonicalJson(e.artifact) === canonicalJson(approval.artifact)))
      entries.push({
        artifact_id: 'module-' + approval.artifact.reference_digest,
        artifact: approval.artifact,
        availability: 'approved_internal',
        approval_expires_at: approval.expires_at,
        license: null,
        hard_denial: false,
        cells: [],
      });
  }
  const input: Input = {
    scope: {
      tenant: a.tenant,
      repository: a.repository,
      installation: a.installation,
      generation: a.generation,
      target: a.target,
      actor: a.actor,
      importer: b.importer,
      base_oid: proof.base,
      task: b.task,
      profile: b.profile,
      policy_rev: Math.max(1, head.effectiveRevision),
      policy_digest: head.digest,
      constraints_digest: constraintsDigest,
    },
    issued_at: now.toISOString(),
    decision_id: decisionId,
    policy,
    entries,
    profiles: [...new Set([b.profile, ...required.map((p) => p.profile)])].sort(),
    mapped: true,
    context_ready:
      !!head.effectiveRevision &&
      !proof.inventory.issues.length &&
      required.every((p) => p.constraints_digest === constraintsDigest),
    context_expires_at: a.expiry.toISOString(),
    set_complete: true,
  };
  return { input, result: select(input) };
}
async function authorized(token: LinkToken | BrowserBinding, capability: Capability) {
  return getDatabase().transaction(async (tx) => {
    const a = await authorize(tx, token, capability);
    await budget(tx, 'tenant:' + a.tenant, 1200);
    await budget(tx, 'client:' + a.link, 120);
    a.modulePaths = (await activePolicy(tx, a.tenant, a.repository)).effective.approvals?.flatMap((p) =>
      p.module_path ? [p.module_path] : [],
    );
    return a;
  });
}
export async function readDecision(token: LinkToken, ref: string) {
  await authorized(token, 'read');
  return getDatabase().transaction(async tx=>{
    const a=await authorize(tx,token,'read');
    const days=await historyDays(tx,a.tenant);
    const row=(await tx.query("SELECT result FROM decision_records WHERE tenant_id=$1 AND repository=$2 AND decision=$3 AND created_at>now()-$4*interval '1 day'",[a.tenant,a.repository,ref,days])).rows[0];
    if(!row) reject(404,'INACCESSIBLE');
    return row.result as Resolution;
  });
}
function requestDetails(key: string | null, route: string, a: Authority, body: unknown) {
  if (!id.safeParse(key).success) reject(422, 'IDEMPOTENCY_KEY');
  return {
    params: [a.tenant, a.actor, route, hash(key!)],
    digest: hash(canonicalJson({ repository: a.repository, body })),
  };
}
async function previous(tx: PoolClient, d: ReturnType<typeof requestDetails>) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [canonicalJson(d.params)]);
  const { rows } = await tx.query(
    'SELECT digest,response FROM decision_requests WHERE tenant_id=$1 AND actor=$2 AND route=$3 AND key=$4 AND expires_at>now()',
    d.params,
  );
  if (rows.length && rows[0].digest !== d.digest) reject(409, 'IDEMPOTENCY_CONFLICT');
  return rows[0]?.response;
}
export async function writeDecision(
  token: LinkToken | BrowserBinding,
  key: string | null,
  cmd: { choose: z.infer<typeof chooseBody> } | { ref: string; bind: z.infer<typeof bindingBody> },
  prove: Prove = repositoryProof,
) {
  const capability = 'bind' in cmd ? 'bind' : 'create';
  const initial = await authorized(token, capability);
  const binding = 'bind' in cmd ? cmd.bind : undefined,
    ref = 'ref' in cmd ? cmd.ref : null;
  const d = requestDetails(
    key,
    ref ? 'bind/' + ref : 'choose',
    initial,
    binding ?? ('choose' in cmd ? cmd.choose : null),
  );
  const pre = await getDatabase().transaction(async (tx) => {
    const a = await authorize(tx, token, capability);
    const cached = await previous(tx, d);
    if (cached) return { cached };
    if (binding && binding.repository_id !== a.repository) reject(404, 'INACCESSIBLE');
    if (ref) await load(tx, a, ref);
    return { cached: null };
  });
  if (pre.cached) return pre.cached;
  const dir = 'choose' in cmd ? cmd.choose.importer : cmd.bind.importer;
  const proof = await prove(initial, dir, binding);
  return getDatabase().transaction(async (tx) => {
    const a = await authorize(tx, token, capability);
    if (
      a.repository !== initial.repository ||
      a.installation !== initial.installation ||
      a.generation !== initial.generation ||
      a.target !== initial.target
    )
      reject(409, 'INSTALLATION_CHANGED');
    const cached = await previous(tx, d);
    if (cached) return cached;
    let response;
    if ('choose' in cmd) {
      if (cmd.choose.base_oid && proof.base !== cmd.choose.base_oid) reject(409, 'BASE_CHANGED');
      const { input, result } = await resolve(tx, a, cmd.choose, proof, 'D-' + randomUUID());
      await tx.query(
        'INSERT INTO decision_records(tenant_id,decision,repository,actor,input,result,created_at,client_source) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),$7)',
        [
          a.tenant,
          input.decision_id,
          a.repository,
          a.actor,
          input,
          result,
          process.env.TOKPOP_COVERAGE === '1' ? 'linked-client' : null,
        ],
      );
      for (const release of new Set(result.evidence.flatMap((e) => e.cells.map((c) => c.release))))
        await tx.query(
          'INSERT INTO evidence_dependents(digest,evaluation) VALUES($1,$2) ON CONFLICT DO NOTHING',
          [release, input.decision_id],
        );
      if (result.receipt.selected_id) await recordRunChoice(tx, result.receipt);
      response = result;
    } else {
      const { result } = await load(tx, a, cmd.ref),
        original = result.receipt,
        s = original.scope;
      if (
        s.actor !== a.actor ||
        s.repository !== a.repository ||
        s.installation !== a.installation ||
        s.generation !== a.generation ||
        s.target !== a.target ||
        s.base_oid !== proof.base ||
        s.importer !== dir ||
        Date.parse(original.expires_at) <= Date.now() ||
        !original.selected_id
      )
        reject(409, 'STALE_DECISION');
      const selection = original.candidates.find((c) => c.artifact_id === original.selected_id)!;
      const q = chooseBody.parse({ task: s.task, profile: s.profile, require: ['keep_ids'], importer: dir });
      const { result: current } = await resolve(tx, a, q, proof, cmd.ref);
      if (
        current.receipt.scope.policy_digest !== s.policy_digest ||
        current.receipt.selected_id !== original.selected_id ||
        current.receipt.action !== original.action ||
        canonicalJson(result.evidence) !== canonicalJson(current.evidence)
      )
        reject(409, 'STALE_DECISION');
      const matches = proof.changes?.changes.filter(
        (c) =>
          c.importer === dir &&
          c.after &&
          canonicalJson(c.after.artifact) === canonicalJson(selection.artifact),
      );
      const unchangedReuse =
        original.action === 'reuse' &&
        !proof.head_inventory?.issues.length &&
        (selection.artifact.source === 'internal'
          ? Object.values(proof.head_modules ?? {}).includes(selection.artifact.reference_digest)
          : proof.head_inventory?.items.filter(
              (i) => canonicalJson(i.artifact) === canonicalJson(selection.artifact),
            ).length === 1);
      if (
        proof.changes?.status !== 'complete' ||
        proof.changes.issues.length ||
        (matches?.length !== 1 && !unchangedReuse)
      )
        reject(409, 'ITEM_MISMATCH');
      const b = cmd.bind,
        tuple = [a.tenant, a.repository, b.pull_request, dir, s.task];
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [canonicalJson(tuple)]);
      const active = await tx.query(
        "SELECT id,decision,head_oid FROM decision_bindings WHERE tenant_id=$1 AND repository=$2 AND pr=$3 AND importer=$4 AND task=$5 AND state<>'superseded' FOR UPDATE",
        tuple,
      );
      const prior = active.rows[0];
      if (prior?.head_oid === b.head_oid && prior.decision !== cmd.ref) reject(409, 'BINDING_CONFLICT');
      let bindingId = prior?.id;
      if (!prior || prior.head_oid !== b.head_oid) {
        if (prior)
          await tx.query("UPDATE decision_bindings SET state='superseded' WHERE tenant_id=$1 AND id=$2", [
            a.tenant,
            prior.id,
          ]);
        bindingId = (
          await tx.query(
            `INSERT INTO decision_bindings(tenant_id,repository,pr,importer,task,decision,head_oid,state,recheck_at) VALUES($1,$2,$3,$4,$5,$6,$7,'queued',$8) RETURNING id`,
            [...tuple, cmd.ref, b.head_oid, original.expires_at],
          )
        ).rows[0].id;
      }
      await tx.query(
        'UPDATE admission_subjects SET due_at=now() WHERE tenant_id=$1 AND ($2::text IS NULL OR repository=$2) AND active',
        [a.tenant, a.repository],
      );
      response = { binding_id: bindingId, check_state: 'queued' };
    }
    await tx.query(
      `INSERT INTO decision_requests(tenant_id,actor,route,key,digest,response,expires_at) VALUES($1,$2,$3,$4,$5,$6,now()+interval '24 hours')
      ON CONFLICT(tenant_id,actor,route,key) DO UPDATE SET digest=excluded.digest,response=excluded.response,expires_at=excluded.expires_at`,
      [...d.params, d.digest, response],
    );
    return response;
  });
}

// Read-only freshness check for clients. It never issues another durable decision.
export async function decisionStatus(token: LinkToken, ref: string, prove: Prove = repositoryProof) {
  const a = await authorized(token, 'read');
  const stored = await getDatabase().transaction(async (tx) =>
    load(tx, await authorize(tx, token, 'read'), ref),
  );
  const old = stored.result.receipt,
    scope = old.scope;
  if (!old.selected_id || scope.actor !== a.actor || Date.parse(old.expires_at) <= Date.now())
    return { current: false };
  const proof = await prove(a, scope.importer);
  return getDatabase().transaction(async (tx) => {
    const fresh = await authorize(tx, token, 'read');
    if (
      scope.generation !== fresh.generation ||
      scope.installation !== fresh.installation ||
      scope.target !== fresh.target ||
      proof.base !== scope.base_oid ||
      Date.parse(old.expires_at) <= Date.now()
    )
      return { current: false };
    const q = chooseBody.parse({
      task: scope.task,
      profile: scope.profile,
      importer: scope.importer,
      require: ['keep_ids'],
    });
    const { result } = await resolve(tx, fresh, q, proof, ref);
    return {
      current:
        result.receipt.action === old.action &&
        result.receipt.selected_id === old.selected_id &&
        result.receipt.scope.policy_digest === scope.policy_digest &&
        canonicalJson(result.evidence) === canonicalJson(stored.result.evidence),
    };
  });
}

export async function previewDecision(
  token: LinkToken,
  b: z.infer<typeof chooseBody>,
  prove: Prove = repositoryProof,
) {
  const a = await authorized(token, 'read'),
    proof = await prove(a, b.importer);
  return getDatabase().transaction(async (tx) => {
    const fresh = await authorize(tx, token, 'read');
    if (
      a.generation !== fresh.generation ||
      a.installation !== fresh.installation ||
      a.target !== fresh.target ||
      (b.base_oid && proof.base !== b.base_oid)
    )
      reject(409, 'BASE_CHANGED');
    return (await resolve(tx, fresh, b, proof, 'preview')).result;
  });
}

export async function browserDecision(user: GitHubSession, ref: string) {
  if (!freshSession(user)) reject(401, 'REAUTHENTICATE');
  return getDatabase().transaction(async (tx) => {
    await tx.query("SELECT set_config('tokpop.account',$1,true)", [user.userId]);
    const memberships = await tx.query(
      'SELECT tenant_id FROM memberships WHERE user_id=$1 AND account_generation=$2',
      [user.userId, user.generation],
    );
    for (const { tenant_id: tenant } of memberships.rows) {
      await context(tx, tenant);
      const { rows } = await tx.query(
        'SELECT repository,result FROM decision_records WHERE tenant_id=$1 AND decision=$2 AND actor=$3',
        [tenant, ref, user.userId],
      );
      if (!rows.length) continue;
      const binding = { tenant, repository: String(rows[0].repository), user };
      await authorize(tx, binding, 'bind');
      const receipt = (rows[0].result as Resolution).receipt;
      const selected = receipt.candidates.find((c) => c.artifact_id === receipt.selected_id);
      if (!selected || Date.parse(receipt.expires_at) <= Date.now()) reject(409, 'STALE_DECISION');
      return {
        binding,
        importer: receipt.scope.importer,
        task: receipt.scope.task,
        name: selected.artifact.name,
      };
    }
    return reject(404, 'INACCESSIBLE');
  });
}
