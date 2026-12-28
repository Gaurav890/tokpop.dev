import { expect, it, vi } from 'vitest';
import { registration, permissions } from '../packages/github-app/registration.mjs';
import { verifyInstallation } from './staging-github';
vi.mock('@octokit/auth-app', () => ({
  createAppAuth:
    () =>
    async ({ type }: { type: string }) => ({ token: type }),
}));
it('configures a private staged App with the declared least permissions', () => {
  const url = new URL(registration('fixture', 'https://fixture.invalid'));
  expect(url.searchParams.get('public')).toBe('false');
  expect(Object.entries(permissions).map(([k]) => url.searchParams.get(k))).toEqual([
    'read',
    'read',
    'read',
    'write',
  ]);
  expect(url.searchParams.has('administration')).toBe(false);
  expect(url.searchParams.has('merge_queues')).toBe(false);
  const queue = new URL(registration('fixture', 'https://fixture.invalid', 'Test App', true));
  expect(queue.searchParams.get('merge_queues')).toBe('read');
  expect(queue.searchParams.getAll('events[]')).toContain('merge_group');
});
it('requires both user management and scoped installation inventory from the expected App', async () => {
  vi.stubEnv('TOKPOP_APP_ID', '8');
  vi.stubEnv('TOKPOP_APP_SLUG', 'fixture');
  vi.stubEnv('TOKPOP_APP_ORIGIN', 'https://fixture.invalid');
  for (const k of ['PRIVATE_KEY', 'CLIENT_ID', 'CLIENT_SECRET']) vi.stubEnv('TOKPOP_APP_' + k, 'fixture');
  const info = {
    app_id: 8,
    id: 42,
    account: { id: 77, type: 'Organization' },
    suspended_at: null,
    repository_selection: 'selected',
    permissions,
  };
  let admin = true,
    inventory = [{ id: 90 }];
  const fetcher = vi.fn(async (path: string) =>
    Response.json(
      path.endsWith('/42')
        ? info
        : path.endsWith('/user')
          ? { id: 123 }
          : path.endsWith('/90')
            ? { id: 90, owner: { id: 77 }, permissions: { admin } }
            : { total_count: inventory.length, repositories: inventory },
    ),
  );
  vi.stubGlobal('fetch', fetcher);
  try {
    expect((await verifyInstallation('fixture', '42', '90')).githubUser).toBe('123');
    admin = false;
    await expect(verifyInstallation('fixture', '42', '90')).rejects.toMatchObject({ status: 403 });
    admin = true;
    inventory = [{ id: 91 }];
    await expect(verifyInstallation('fixture', '42', '90')).rejects.toMatchObject({ status: 403 });
    info.app_id = 3;
    await expect(verifyInstallation('fixture', '42', '90')).rejects.toMatchObject({ status: 403 });
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it('requests read-only rule events separately and enforces the optional queue repository boundary', async () => {
  const drift = new URL(registration('fixture', 'https://fixture.invalid', 'Fixture', false, true));
  expect(drift.searchParams.get('administration')).toBe('read');
  expect(drift.searchParams.getAll('events[]')).toContain('repository_ruleset');
  expect(
    new URL(registration('fixture', 'https://fixture.invalid', 'Fixture', false, false)).searchParams.getAll(
      'events[]',
    ),
  ).not.toContain('repository_ruleset');
  for (const [k, v] of Object.entries({
    ID: '8',
    SLUG: 'fixture',
    ORIGIN: 'https://fixture.invalid',
    PRIVATE_KEY: 'fixture',
  }))
    vi.stubEnv('TOKPOP_APP_' + k, v);
  vi.stubEnv('TOKPOP_MERGE_QUEUE', '1');
  let repo = 90,
    more = false;
  const request = vi.fn(async (path: string, init: RequestInit) => {
    if (path.endsWith('/graphql')) {
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body)).variables).toEqual({
        owner: 'team',
        name: 'fixture',
        branch: 'staging',
      });
      return Response.json({
        data: {
          repository: {
            databaseId: repo,
            mergeQueue: { entries: { pageInfo: { hasNextPage: more }, nodes: [] } },
          },
        },
      });
    }
    return Response.json({ id: 90, owner: { id: 77 }, full_name: 'team/fixture' });
  });
  vi.stubGlobal('fetch', request);
  try {
    const { admissionRepository } = await import('./staging-github');
    const client = await admissionRepository('42', '90');
    expect(await client.queueEntries!('staging')).toEqual([]);
    repo = 91;
    await expect(client.queueEntries!('staging')).rejects.toThrow('GROUP_MEMBERS_UNVERIFIED');
    repo = 90;
    more = true;
    await expect(client.queueEntries!('staging')).rejects.toThrow('GROUP_MEMBERS_UNVERIFIED');
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
});

it('reads bounded delivery history and redelivers only validated original IDs to the App endpoint', async () => {
  const { deliveryProvider } = await import('./github-deliveries');
  for (const [k, v] of Object.entries({
    ID: '8',
    SLUG: 'fixture',
    ORIGIN: 'https://fixture.invalid',
    PRIVATE_KEY: 'fixture',
  }))
    vi.stubEnv('TOKPOP_APP_' + k, v);
  const root = 'https://api.github.com/app/hook/deliveries';
  let link = '<' + root + '?cursor=page2>; rel="next"';
  const calls: { path: string; method: string }[] = [];
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    calls.push({ path: url.href, method: String(init.method) });
    return Response.json([], { headers: { Link: link } });
  });
  try {
    const api = await deliveryProvider();
    expect(await api.list(null)).toEqual({ rows: [], next: 'page2' });
    await api.list('page2');
    await api.redeliver('98');
    expect(calls).toContainEqual({ path: root + '?per_page=100&cursor=page2', method: 'GET' });
    expect(calls).toContainEqual({ path: root + '/98/attempts', method: 'POST' });
    link = '<https://fixture.invalid/?cursor=more>; rel="next"';
    await expect(api.list(null)).rejects.toThrow('DELIVERY_HISTORY_UNAVAILABLE');
    await expect(api.redeliver('invalid')).rejects.toThrow('INVALID_PROVIDER_ID');
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it('requests Actions read only when a workflow assertion is explicitly enabled', () => {
  const defaultUrl = new URL(registration('fixture', 'https://fixture.invalid', 'Test App', false, false));
  expect(defaultUrl.searchParams.has('actions')).toBe(false);
  const workflow = new URL(
    registration('fixture', 'https://fixture.invalid', 'Test App', false, false, true),
  );
  expect(workflow.searchParams.get('actions')).toBe('read');
});
