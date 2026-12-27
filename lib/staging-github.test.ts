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
