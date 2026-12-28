import { createAppAuth } from '@octokit/auth-app';
import { requestedPermissions } from '../packages/github-app/registration.mjs';
import { reject } from './staged-api';

export function providerId(value: unknown): string {
  if (!(
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
    (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value)))
  ))
    reject(422, 'INVALID_PROVIDER_ID');
  return String(value);
}
export function appSettings() {
  const appId = process.env.TOKPOP_APP_ID,
    slug = process.env.TOKPOP_APP_SLUG,
    origin = process.env.TOKPOP_APP_ORIGIN;
  if (!appId || !slug || !/^[a-z0-9-]+$/.test(slug) || !origin || new URL(origin).origin !== origin)
    reject(503, 'APP_CONFIGURATION');
  return { appId: providerId(appId), slug, origin };
}
export type InstallProof = {
  app: string;
  installation: string;
  owner: string;
  repository: string;
  githubUser: string;
};
async function api(path: string, token: string, update?: { method: 'POST' | 'PATCH'; body: unknown }) {
  const response = await fetch('https://api.github.com' + path, {
    method: update?.method ?? 'GET',
    ...(update && { body: JSON.stringify(update.body) }),
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  }).catch(() => reject(503, 'PROVIDER_UNAVAILABLE'));
  if (!response.ok) {
    if (response.status === 403 || response.status === 404) reject(403, 'INSTALLATION_UNVERIFIED');
    reject(503, 'PROVIDER_UNAVAILABLE');
  }
  return response.json().catch(() => reject(503, 'PROVIDER_UNAVAILABLE'));
}
export async function verifyInstallation(
  code: string,
  installation: string,
  repository: string,
): Promise<InstallProof> {
  const { appId, origin } = appSettings();
  const privateKey = process.env.TOKPOP_APP_PRIVATE_KEY,
    clientId = process.env.TOKPOP_APP_CLIENT_ID,
    clientSecret = process.env.TOKPOP_APP_CLIENT_SECRET;
  if (!privateKey || !clientId || !clientSecret) reject(503, 'APP_CONFIGURATION');
  const auth = createAppAuth({ appId, privateKey, clientId, clientSecret });
  const jwt = await auth({ type: 'app' });
  const info = await api('/app/installations/' + providerId(installation), jwt.token);
  const requested = requestedPermissions(
    process.env.TOKPOP_MERGE_QUEUE === '1',
    process.env.TOKPOP_RULE_EVENTS === '1',
    process.env.TOKPOP_RUN_PROOF === '1' && process.env.TOKPOP_ASSERTION_ACTIONS === '1',
  );
  if (
    providerId(info.id) !== installation ||
    providerId(info.app_id) !== appId ||
    info.account?.type !== 'Organization' ||
    info.suspended_at !== null ||
    info.repository_selection !== 'selected' ||
    !info.permissions ||
    Object.keys(info.permissions).length !== Object.keys(requested).length ||
    !Object.entries(requested).every(([k, v]) => info.permissions[k] === v)
  )
    reject(403, 'INSTALLATION_UNVERIFIED');
  const user = await auth({
    type: 'oauth-user',
    code,
    redirectUrl: origin + '/api/v2/installations/callback',
  });
  const [identity, repo] = await Promise.all([
    api('/user', user.token),
    api('/repositories/' + providerId(repository), user.token),
  ]);
  if (
    repo.permissions?.admin !== true ||
    providerId(repo.id) !== repository ||
    providerId(repo.owner?.id) !== providerId(info.account.id)
  )
    reject(403, 'MANAGEMENT_REQUIRED');
  const scoped = await auth({
    type: 'installation',
    installationId: Number(installation),
    repositoryIds: [Number(repository)],
    permissions: { metadata: 'read' },
  });
  const inventory = await api('/installation/repositories?per_page=2', scoped.token);
  if (inventory.total_count !== 1 || providerId(inventory.repositories?.[0]?.id) !== repository)
    reject(403, 'INSTALLATION_UNVERIFIED');
  return {
    app: appId,
    installation,
    owner: providerId(info.account.id),
    repository,
    githubUser: providerId(identity.id),
  };
}

async function scopedRepository(
  installation: string,
  repository: string,
  checks: boolean,
  queue = false,
  proof = false,
  actions = false,
) {
  const { appId } = appSettings(),
    privateKey = process.env.TOKPOP_APP_PRIVATE_KEY;
  if (!privateKey) reject(503, 'APP_CONFIGURATION');
  const grant = await createAppAuth({ appId, privateKey })({
    type: 'installation',
    installationId: Number(providerId(installation)),
    repositoryIds: [Number(providerId(repository))],
    permissions: {
      contents: 'read',
      metadata: 'read',
      pull_requests: 'read',
      ...(checks && { checks: 'write' as const }),
      ...(proof && { checks: 'read' as const }),
      ...(actions && { actions: 'read' as const }),
      ...(queue && { merge_queues: 'read' as const }),
    },
  });
  const repo = await api('/repositories/' + repository, grant.token);
  if (providerId(repo.id) !== repository || !/^[\w.-]+\/[\w.-]+$/.test(repo.full_name))
    reject(403, 'INSTALLATION_UNVERIFIED');
  return {
    name: repo.full_name as string,
    defaultBranch: typeof repo.default_branch === 'string' ? (repo.default_branch as string) : undefined,
    owner: providerId(repo.owner.id),
    read: (path: string) => api('/repos/' + repo.full_name + path, grant.token),
    ...(queue && {
      async queueEntries(branch: string) {
        const [owner, name] = repo.full_name.split('/');
        const result = await api('/graphql', grant.token, {
          method: 'POST',
          body: {
            query:
              'query($owner:String!,$name:String!,$branch:String!){repository(owner:$owner,name:$name){databaseId mergeQueue(branch:$branch){entries(first:100){pageInfo{hasNextPage} nodes{baseCommit{oid} headCommit{oid} pullRequest{number headRefOid baseRefName}}}}}}',
            variables: { owner, name, branch },
          },
        });
        const remote = result.data?.repository,
          entries = remote?.mergeQueue?.entries;
        if (
          result.errors ||
          String(remote?.databaseId) !== repository ||
          entries?.pageInfo?.hasNextPage !== false ||
          !Array.isArray(entries.nodes)
        )
          reject(422, 'GROUP_MEMBERS_UNVERIFIED');
        return entries.nodes;
      },
    }),
    writeCheck: (id: string | null, body: Record<string, unknown>) =>
      api('/repos/' + repo.full_name + '/check-runs' + (id ? '/' + providerId(id) : ''), grant.token, {
        method: id ? 'PATCH' : 'POST',
        body,
      }),
  };
}

export async function decisionRepository(installation: string, repository: string) {
  const { name, owner, read, defaultBranch } = await scopedRepository(installation, repository, false);
  return { name, owner, read, ...(defaultBranch && { defaultBranch }) };
}
export const previewRepository = (installation: string, repository: string) =>
  scopedRepository(installation, repository, true);

export const admissionRepository = (installation: string, repository: string) =>
  scopedRepository(installation, repository, true, process.env.TOKPOP_MERGE_QUEUE === '1');

export async function assertionRepository(installation: string, repository: string, workflow = false) {
  if (workflow && process.env.TOKPOP_ASSERTION_ACTIONS !== '1') reject(403, 'ACTIONS_READ_UNAVAILABLE');
  const { owner, name, read } = await scopedRepository(
    installation,
    repository,
    false,
    false,
    true,
    workflow,
  );
  return { owner, name, read };
}
