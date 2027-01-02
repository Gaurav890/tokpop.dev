import { expect, it, vi } from 'vitest';
import {
  decisionStagingRequest,
  installationRequest,
  requireStaging,
  stagingRead,
} from '../ops/staging/server.mjs';
it('exposes the synthetic read surfaces only on the named staging environment and database', () => {
  const env = {
    RAILWAY_ENVIRONMENT_NAME: 'staging',
    RAILWAY_ENVIRONMENT_ID: 'fixture',
    TOKPOP_STAGE_ENVIRONMENT_ID: 'fixture',
    DATABASE_URL: 'postgresql://test@fixture.internal/app',
    TOKPOP_STAGE_DATABASE_HOST: 'fixture.internal',
  };
  expect(() => requireStaging(env)).not.toThrow();
  expect(() => requireStaging({ ...env, RAILWAY_ENVIRONMENT_NAME: 'production' })).toThrow();
  for(const flag of ['RUN_SHARE','RUN_RECEIPTS','PRIVACY_OPS','BILLING_TEST','BILLING_CHECKOUT','PRICE_IMPORT','COST_COHORTS'])
    expect(()=>requireStaging({...env,['TOKPOP_'+flag]:'1'})).toThrow();
  expect(() => requireStaging({ ...env, DATABASE_URL: 'postgresql://test@other.internal/app' })).toThrow();
  expect(stagingRead('GET', '/api/health')).toBe(true);
  expect(stagingRead('GET', '/api/v1/cards/demo')).toBe(true);
  expect(stagingRead('POST', '/api/v1/cards/demo')).toBe(false);
  expect(stagingRead('GET', '/api/v1/cards/another-account')).toBe(false);
  expect(stagingRead('HEAD', '/')).toBe(true);
  expect(stagingRead('GET', '/api/auth/github/start')).toBe(false);
  expect(stagingRead('POST', '/api/v1/metrics/batches')).toBe(false);
  expect(stagingRead('POST', '/api/v2/runs')).toBe(false);
});

it('opens only the installation rehearsal when its environment, credentials, IDs and callback origin agree', () => {
  const env = {
    RAILWAY_ENVIRONMENT_NAME: 'staging',
    RAILWAY_ENVIRONMENT_ID: 'fixture',
    TOKPOP_STAGE_ENVIRONMENT_ID: 'fixture',
    DATABASE_URL: 'postgres://user@private.internal/db',
    TOKPOP_STAGE_DATABASE_HOST: 'private.internal',
    TOKPOP_GITHUB_APP: '1',
    TOKPOP_STAGE_FIXTURE_OWNER_ID: '101',
    TOKPOP_STAGE_FIXTURE_ORG_ID: '77',
    TOKPOP_STAGE_FIXTURE_REPO_ID: '90',
    PUBLIC_APP_URL: 'https://fixture.invalid',
    TOKPOP_APP_ORIGIN: 'https://fixture.invalid',
    GITHUB_CLIENT_ID: 'fixture',
    GITHUB_CLIENT_SECRET: 'fixture',
    SESSION_SECRET: 'fixture',
    TOKPOP_APP_ID: '8',
    TOKPOP_APP_SLUG: 'fixture',
    TOKPOP_APP_CLIENT_ID: 'fixture',
    TOKPOP_APP_CLIENT_SECRET: 'fixture',
    TOKPOP_APP_PRIVATE_KEY: 'fixture',
    TOKPOP_APP_WEBHOOK_SECRET: 'fixture',
  };
  expect(requireStaging(env)).toEqual({ owner: '101', organization: '77', repository: '90' });
  for (const change of [
    { TOKPOP_STAGE_FIXTURE_REPO_ID: '' },
    { RAILWAY_ENVIRONMENT_ID: 'other' },
    { TOKPOP_APP_CLIENT_SECRET: '' },
    { TOKPOP_APP_ORIGIN: 'https://other.invalid' },
    { TOKPOP_RUN_SHARE: '1' },
    { TOKPOP_GITHUB_APP: '0' },
    { STRIPE_SECRET_KEY: 'fixture' },
  ])
    expect(() => requireStaging({ ...env, ...change })).toThrow();
  const allowed = (method: string, path: string) =>
    installationRequest(method, new URL(path, env.PUBLIC_APP_URL));
  for (const path of [
    '/api/auth/github/start',
    '/api/auth/github/callback',
    '/api/v2/installations/callback',
  ])
    expect(allowed('GET', path)).toBe(true);
  for (const path of ['/api/v2/installations', '/api/v2/webhooks/github'])
    expect(allowed('POST', path)).toBe(true);
  expect(allowed('GET', '/api/auth/github/start?scope=repo')).toBe(false);
  expect(allowed('POST', '/api/v2/runs')).toBe(false);
  expect(allowed('POST', '/api/v1/metrics/batches')).toBe(false);
});

it('starts the guarded staging entry point even when the platform falls back to the package start script', async () => {
  const { stageManifest } = await import('../ops/staging/package.mjs');
  const original = { scripts: { build: 'pnpm build', start: 'next start' } };
  expect(stageManifest(original).scripts.start).toBe('node ops/staging/server.mjs');
  expect(original.scripts.start).toBe('next start');
});

it('allows public comparisons separately and confines private rehearsal actions to the fixture repository', async () => {
  const { decisionStagingRequest: check } = await import('../ops/staging/server.mjs');
  const env = { TOKPOP_PREVIEW: '1', TOKPOP_DECISIONS: '1', TOKPOP_POLICY: '1' },
    fixture = { organization: '77', repository: '90', owner: '17' };
  expect(check('POST', '/api/v2/public/resolve', {}, null)).toBeNull();
  expect(check('POST', '/api/v2/public/resolve', env, null)).toBe('public');
  expect(check('POST', '/api/v2/repositories/77/90/reviews', env, fixture)).toBe('fixture');
  for (const route of [
    '/api/v2/repositories/78/90/reviews',
    '/api/v2/repositories/77/91/reviews',
    '/api/v2/runs',
    '/api/v2/rates/77',
    '/api/v1/metrics/batches',
  ])
    expect(check('POST', route, env, fixture)).toBeNull();
});

it('serves the workspace returned by a successful installation callback for the selected repository', async () => {
  const auth = await import('./auth');
  const installations = await import('../db/github-installations');
  const { GET } = await import('../app/api/v2/installations/callback/route');
  const fixture = { organization: '77', repository: '90', owner: '17' };
  const env = { TOKPOP_PREVIEW: '1' };
  vi.stubEnv('TOKPOP_GITHUB_APP', '1');
  vi.stubEnv('TOKPOP_PREVIEW', '1');
  try {
    vi.spyOn(auth, 'currentGitHubUser').mockResolvedValue({
      userId: 'github:17',
      login: 'owner',
      name: 'Owner',
      avatarUrl: '',
      exp: Date.now() / 1000 + 600,
    });
    vi.spyOn(installations, 'finishInstall').mockResolvedValue({
      repository: fixture.repository,
      generation: 1,
    });
    const callback = new Request(
      'https://fixture.invalid/api/v2/installations/callback?state=77.example&installation_id=8&code=example',
      { headers: { accept: 'text/html' } },
    );
    const response = await GET(callback);
    expect(response.status).toBe(303);
    const workspace = response.headers.get('location');
    expect(workspace).toBe('/org/77/repositories/90');
    for (const method of ['GET', 'HEAD']) {
      expect(decisionStagingRequest(method, workspace, env, fixture)).toBe('fixture');
    }
    expect(decisionStagingRequest('GET', workspace, {}, fixture)).toBeNull();
    expect(decisionStagingRequest('GET', workspace, env, null)).toBeNull();
    expect(decisionStagingRequest('POST', workspace, env, fixture)).toBeNull();

    vi.stubEnv('TOKPOP_PREVIEW', '0');
    const fallback = await GET(callback);
    expect(fallback.status).toBe(303);
    expect(fallback.headers.get('location')).toBe('/integrations/github');
    expect(decisionStagingRequest('GET', fallback.headers.get('location'), {}, fixture)).toBe('fixture');
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

it('confines policy navigation to the selected repository and enabled policy feature', () => {
  const fixture = { organization: '77', repository: '90', owner: '17' };
  const preview = { TOKPOP_PREVIEW: '1' };
  const policy = { ...preview, TOKPOP_POLICY: '1' };
  const root = '/org/77/repositories/90';
  for (const section of ['policies', 'reviews', 'audit']) {
    const page = root + '/' + section;
    expect(decisionStagingRequest('GET', page, policy, fixture)).toBe('fixture');
    expect(decisionStagingRequest('HEAD', page, policy, fixture)).toBe('fixture');
    expect(decisionStagingRequest('GET', page, preview, fixture)).toBeNull();
    expect(decisionStagingRequest('GET', page, { TOKPOP_POLICY: '1' }, fixture)).toBeNull();
    expect(decisionStagingRequest('GET', page, policy, null)).toBeNull();
    expect(decisionStagingRequest('POST', page, policy, fixture)).toBeNull();
  }
  for (const page of [
    '/org/78/repositories/90',
    '/org/77/repositories/91/policies',
    root + '/policies/extra',
    root + '/admission',
    '/org/77/policies',
  ]) {
    expect(decisionStagingRequest('GET', page, policy, fixture)).toBeNull();
  }
});

it('requires the selected rehearsal gates for each private admission and history endpoint', async () => {
  const { decisionStagingRequest: check } = await import('../ops/staging/server.mjs');
  const f = { organization: '77', repository: '90', owner: '17' },
    base = '/api/v2/repositories/77/90/';
  const enabled = { TOKPOP_PREVIEW: '1', TOKPOP_ADMISSION: '1', TOKPOP_RECONCILE: '1' };
  expect(check('POST', base + 'admission', enabled, f)).toBe('fixture');
  expect(check('GET', base + 'reconciliation', enabled, f)).toBe('fixture');
  for (const [method, path, env, fixture] of [
    ['POST', base + 'reconciliation', enabled, f],
    ['GET', base + 'admission', { ...enabled, TOKPOP_ADMISSION: '0' }, f],
    ['GET', base + 'reconciliation', { ...enabled, TOKPOP_RECONCILE: '0' }, f],
    ['POST', base + 'admission', enabled, null],
    ['GET', base + 'admission', { ...enabled, TOKPOP_PREVIEW: '0' }, f],
    ['POST', '/api/v2/repositories/77/91/admission', enabled, f],
  ] as const)
    expect(check(method, path, env, fixture)).toBeNull();
});

it('keeps coverage and task proof private to the selected synthetic installation', async () => {
  const { decisionStagingRequest } = await import('../ops/staging/server.mjs');
  const fixture = { organization: '77', repository: '90', owner: '91' },
    off = { TOKPOP_PREVIEW: '1' };
  const on = { ...off, TOKPOP_COVERAGE: '1', TOKPOP_RUN_PROOF: '1' };
  for (const path of ['/api/v2/coverage/77', '/org/77/overview', '/api/v2/repositories/77/90/assertions']) {
    expect(decisionStagingRequest('GET', path, off, fixture)).toBeNull();
    expect(decisionStagingRequest('GET', path, on, null)).toBeNull();
    expect(decisionStagingRequest('GET', path, on, fixture)).toBe('fixture');
  }
  expect(decisionStagingRequest('POST', '/api/v2/repositories/77/91/assertions', on, fixture)).toBeNull();
  expect(decisionStagingRequest('GET', '/api/v2/coverage/88', on, fixture)).toBeNull();
});
