import { subjectSchema } from '../lib/admission-github';
import { queueAdmission } from './admission';
import { verify } from '@octokit/webhooks-methods';
import { getDatabase } from './client';
import { context } from './tenant-authority';
import { appSettings, providerId } from '../lib/staging-github';
import { reject } from '../lib/staged-api';
import { installationFixture } from '../lib/staging-fixture.mjs';

const actions: Record<string, string[]> = {
  installation: ['created', 'deleted', 'suspend', 'unsuspend', 'new_permissions_accepted'],
  installation_repositories: ['added', 'removed'],
  repository: [
    'deleted',
    'transferred',
    'archived',
    'unarchived',
    'renamed',
    'edited',
    'privatized',
    'publicized',
  ],
  pull_request: [
    'opened',
    'reopened',
    'synchronize',
    'closed',
    'edited',
    'ready_for_review',
    'converted_to_draft',
  ],
  push: ['push'],
  merge_group: ['checks_requested', 'destroyed'],
  repository_ruleset: ['created', 'edited', 'deleted'],
  branch_protection_rule: ['created', 'edited', 'deleted'],
  check_run: ['rerequested'],
  check_suite: ['rerequested'],
};
function oid(v: unknown): string {
  if (typeof v !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v)) reject(422, 'INVALID_OID');
  return v;
}
export async function receiveGithub(
  raw: string,
  signature: string | null,
  event: string | null,
  delivery: string | null,
) {
  const secret = process.env.TOKPOP_APP_WEBHOOK_SECRET;
  if (!secret) reject(503, 'APP_CONFIGURATION');
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature) || !(await verify(secret, raw, signature)))
    reject(401, 'INVALID_SIGNATURE');
  if (
    !delivery ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(delivery) ||
    !event ||
    !Object.hasOwn(actions, event)
  )
    reject(422, 'UNSUPPORTED_DELIVERY');
  let p;
  try {
    p = JSON.parse(raw);
  } catch {
    return reject(422, 'INVALID_SHAPE');
  }
  const installation = providerId(p?.installation?.id);
  const reported = event === 'push' ? 'push' : p.action;
  const action = actions[event].includes(reported) ? reported : 'ignored_action';
  const lifecycle = event === 'installation' || event === 'installation_repositories';
  const ruleChange = event === 'repository_ruleset' || event === 'branch_protection_rule';
  const orgRule = event === 'repository_ruleset' && p.repository == null;
  const repository = lifecycle || orgRule ? null : providerId(p.repository?.id);
  return getDatabase().transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,15))', [installation]);
    const route = await tx.query('SELECT tenant_id FROM installation_routes WHERE installation=$1', [
      installation,
    ]);
    const tenant = route.rows[0]?.tenant_id;
    if (!tenant) reject(404, 'UNAVAILABLE');
    const fixture = installationFixture();
    if (fixture && (tenant !== fixture.organization || (repository && repository !== fixture.repository)))
      reject(404, 'UNAVAILABLE');
    await context(tx, tenant);
    const { rows } = await tx.query(
      'SELECT app,generation,state FROM app_installations WHERE tenant_id=$1 AND installation=$2 FOR UPDATE',
      [tenant, installation],
    );
    const current = rows[0];
    if (
      !current ||
      (orgRule && providerId(p.organization?.id) !== tenant) ||
      current.app !== appSettings().appId ||
      (p.installation.app_id !== undefined && providerId(p.installation.app_id) !== current.app) ||
      (p.installation.account && providerId(p.installation.account.id) !== tenant) ||
      (repository && event !== 'repository' && providerId(p.repository.owner?.id) !== tenant)
    )
      reject(404, 'UNAVAILABLE');
    const seen = await tx.query('SELECT installation FROM github_inbox WHERE tenant_id=$1 AND delivery=$2', [
      tenant,
      delivery,
    ]);
    if (seen.rowCount) {
      if (seen.rows[0].installation !== installation) reject(409, 'DELIVERY_CONFLICT');
      return { status: 'duplicate' };
    }
    if (current.state !== 'active' && !lifecycle) reject(403, 'INSTALLATION_INACTIVE');
    const repo = repository
      ? (
          await tx.query(
            'SELECT target,generation,coalesce(enrollment_epoch,generation) AS epoch FROM installed_repositories WHERE tenant_id=$1 AND repository=$2 AND installation=$3',
            [tenant, repository, installation],
          )
        ).rows[0]
      : null;
    if (repository && (!repo || repo.generation !== current.generation)) reject(404, 'UNAVAILABLE');
    const normalized: Record<string, string | number> = { action };
    let lane = lifecycle || event === 'repository' ? 'inventory' : 'preview',
      generation = current.generation;
    if (repository) normalized.repository = repository;
    if (action === 'ignored_action') lane = 'ignored_action';
    else if (event === 'pull_request') {
      normalized.number = providerId(p.number);
      normalized.head = oid(p.pull_request?.head?.sha);
      normalized.base = oid(p.pull_request?.base?.sha);
      if (p.pull_request?.base?.ref !== repo.target) lane = 'ignored_target';
    } else if (event === 'merge_group') {
      if (p.merge_group?.base_ref !== 'refs/heads/' + repo.target) lane = 'ignored_target';
      else {
        const group = subjectSchema.safeParse({
          kind: 'group',
          base: oid(p.merge_group.base_sha),
          head: oid(p.merge_group.head_sha),
          ref: p.merge_group.head_ref,
        });
        if (!group.success || group.data.kind !== 'group') reject(422, 'INVALID_MERGE_GROUP');
        Object.assign(normalized, group.data);
        lane = 'admission';
      }
    } else if (ruleChange) lane = 'rules';
    else if (event === 'push') {
      normalized.head = oid(p.after);
      normalized.base = oid(p.before);
      if (p.ref !== 'refs/heads/' + repo.target) lane = 'ignored_target';
      else lane = 'reconcile';
    } else if (event === 'check_run' || event === 'check_suite') {
      if (providerId(p[event]?.app?.id) !== current.app) reject(403, 'WRONG_CHECK_APP');
      normalized.head = oid(p[event].head_sha);
      normalized.check = providerId(p[event].id);
    }
    const invalidating =
      (event === 'installation' &&
        ['deleted', 'suspend', 'unsuspend', 'new_permissions_accepted'].includes(action)) ||
      (event === 'installation_repositories' && action === 'removed') ||
      (event === 'repository' && ['transferred', 'deleted', 'archived'].includes(action));
    if (invalidating) {
      generation++;
      const state =
        current.state === 'deleted' || (action === 'deleted' && event === 'installation')
          ? 'deleted'
          : action === 'suspend'
            ? 'suspended'
            : 'verify';
      await tx.query(
        'UPDATE app_installations SET generation=$3,state=$4 WHERE tenant_id=$1 AND installation=$2',
        [tenant, installation, generation, state],
      );
      const repos = 'SELECT repository FROM installed_repositories WHERE tenant_id=$1 AND installation=$2';
      await tx.query('DELETE FROM repository_access WHERE tenant_id=$1 AND repository IN (' + repos + ')', [
        tenant,
        installation,
      ]);
      await tx.query(
        'UPDATE tenant_grants SET revoked_at=now(),revision=revision+1 WHERE tenant_id=$1 AND revoked_at IS NULL AND repository IN (' +
          repos +
          ')',
        [tenant, installation],
      );
    }
    const inserted = await tx.query(
      `INSERT INTO github_inbox(tenant_id,delivery,installation,generation,event,normalized)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
      [tenant, delivery, installation, generation, event, normalized],
    );
    if (!inserted.rowCount) reject(409, 'DELIVERY_CONFLICT');
    const ignored = lane === 'ignored_target' || lane === 'ignored_action';
    if (!ignored && repository && process.env.TOKPOP_ADMISSION === '1') {
      if (event === 'pull_request')
        await queueAdmission(tx, tenant, repository, repo.epoch, {
          kind: 'pull',
          number: Number(normalized.number),
        });
      if (event === 'merge_group')
        await queueAdmission(
          tx,
          tenant,
          repository,
          repo.epoch,
          subjectSchema.parse({
            kind: 'group',
            base: normalized.base,
            head: normalized.head,
            ref: normalized.ref,
          }),
          action === 'destroyed',
        );
      if (event === 'check_run' || event === 'check_suite' || event === 'push' || ruleChange) {
        await tx.query(
          'UPDATE admission_subjects SET due_at=now() WHERE tenant_id=$1 AND repository=$2 AND generation=$3 AND active',
          [tenant, repository, repo.epoch],
        );
        if (ruleChange)
          await tx.query(
            'UPDATE admission_targets SET rule_checked_at=null WHERE tenant_id=$1 AND repository=$2 AND generation=$3',
            [tenant, repository, repo.epoch],
          );
      }
    }
    if (!ignored && orgRule && process.env.TOKPOP_ADMISSION === '1') {
      const enrolled =
        'SELECT repository,coalesce(enrollment_epoch,generation) FROM installed_repositories WHERE tenant_id=$1 AND installation=$2 AND generation=$3 AND ($4::text IS NULL OR repository=$4)';
      const params = [tenant, installation, generation, fixture?.repository ?? null];
      await tx.query(
        'UPDATE admission_targets SET rule_checked_at=null WHERE tenant_id=$1 AND (repository,generation) IN (' +
          enrolled +
          ')',
        params,
      );
      await tx.query(
        'UPDATE admission_subjects SET due_at=now() WHERE tenant_id=$1 AND active AND (repository,generation) IN (' +
          enrolled +
          ')',
        params,
      );
    }
    if (!ignored && lane !== 'admission' && lane !== 'rules')
      await tx.query('INSERT INTO github_outbox(tenant_id,delivery,generation,lane) VALUES($1,$2,$3,$4)', [
        tenant,
        delivery,
        generation,
        lane,
      ]);
    return { status: ignored ? lane : 'accepted' };
  });
}
