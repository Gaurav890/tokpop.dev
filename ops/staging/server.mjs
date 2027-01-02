import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import next from 'next';
import { withTransaction } from '../../db/transaction.mjs';
import { installationFixture } from '../../lib/staging-fixture.mjs';

export function stagingRead(method, path) {
  if (!['GET', 'HEAD'].includes(method)) return false;
  return (
    [
      '/',
      '/dashboard',
      '/card',
      '/api/live',
      '/api/health',
      '/api/v1/cards/demo',
      '/favicon.svg',
      '/brand-preview',
      '/og.png',
      '/media/launch-poster.jpg',
      '/media/launch-demo.mp4',
      '/media/tokpop-preview.svg',
    ].includes(path) || /^\/_next\/static\/[A-Za-z0-9_./%-]+$/.test(path)
  );
}
export function requireStaging(env) {
  const fixture = installationFixture(env);
  const providerSecrets = [
    'GITHUB_CLIENT_SECRET',
    'TOKPOP_APP_CLIENT_SECRET',
    'TOKPOP_APP_PRIVATE_KEY',
    'TOKPOP_APP_WEBHOOK_SECRET',
  ];
  if (
    env.RAILWAY_ENVIRONMENT_NAME !== 'staging' ||
    !env.TOKPOP_STAGE_ENVIRONMENT_ID ||
    env.RAILWAY_ENVIRONMENT_ID !== env.TOKPOP_STAGE_ENVIRONMENT_ID ||
    !env.DATABASE_URL ||
    new URL(env.DATABASE_URL).hostname !== env.TOKPOP_STAGE_DATABASE_HOST ||
    ['BACKEND_URL', 'STRIPE_SECRET_KEY', 'TOKPOP_STRIPE_TEST_KEY', 'TOKPOP_STRIPE_TEST_WEBHOOK_SECRET'].some((k) => env[k]) ||
    ['TOKPOP_RUN_SHARE','TOKPOP_PRICE_IMPORT','TOKPOP_COST_COHORTS','TOKPOP_RUN_RECEIPTS','TOKPOP_PRIVACY_OPS'].some(k=>env[k]==='1') ||
    env.TOKPOP_BILLING_TEST === '1' || env.TOKPOP_BILLING_CHECKOUT === '1' ||
    (!fixture &&
      [
        'TOKPOP_POLICY',
        'TOKPOP_PREVIEW',
        'TOKPOP_ADMISSION',
        'TOKPOP_MERGE_QUEUE',
        'TOKPOP_RULE_EVENTS',
        'TOKPOP_RECONCILE',
        'TOKPOP_COVERAGE',
        'TOKPOP_RUN_PROOF',
        'TOKPOP_ASSERTION_ACTIONS',
      ].some((k) => env[k] === '1')) ||
    (!fixture && providerSecrets.some((k) => env[k]))
  )
    throw Error('Invalid synthetic staging configuration.');
  if (fixture) {
    const origin = new URL(env.PUBLIC_APP_URL);
    const required = [
      ...providerSecrets,
      'GITHUB_CLIENT_ID',
      'SESSION_SECRET',
      'TOKPOP_APP_ID',
      'TOKPOP_APP_SLUG',
      'TOKPOP_APP_CLIENT_ID',
    ];
    if (
      required.some((key) => !env[key]) ||
      origin.protocol !== 'https:' ||
      origin.origin !== env.PUBLIC_APP_URL ||
      origin.origin !== env.TOKPOP_APP_ORIGIN
    )
      throw Error('Expected dedicated staging credentials and a matching HTTPS callback origin.');
  }
  return fixture;
}

export function installationRequest(method, url) {
  if (method === 'GET') {
    if (url.pathname === '/api/auth/github/start') return !url.searchParams.has('scope');
    return ['/api/auth/github/callback', '/api/v2/installations/callback'].includes(url.pathname);
  }
  return method === 'POST' && ['/api/v2/installations', '/api/v2/webhooks/github'].includes(url.pathname);
}

export function decisionStagingRequest(method, path, env, fixture) {
  if (env.TOKPOP_DECISIONS === '1') {
    if (
      method === 'GET' &&
      ([
        '/resolve',
        '/evidence',
        '/integrations/agents',
        '/api/v2/public/tasks',
        '/api/v2/public/release',
      ].includes(path) ||
        /^\/api\/v2\/public\/evidence\/[a-f0-9]{64}\/[a-f0-9]{64}(?:\/status)?$/.test(path) ||
        /^\/evidence\/(?:example-r18\/cell-[ab]|[a-f0-9]{64}\/[a-f0-9]{64})$/.test(path))
    )
      return 'public';
    if (method === 'POST' && path === '/api/v2/public/resolve') return 'public';
  }
  if (!fixture) return null;
  if (method === 'GET' && ['/api/v2/workspaces', '/api/auth/session', '/integrations/github'].includes(path))
    return 'fixture';
  if (env.TOKPOP_PREVIEW !== '1') return null;
  const repo = '/api/v2/repositories/' + fixture.organization + '/' + fixture.repository;
  const workspace = '/org/' + fixture.organization + '/repositories/' + fixture.repository;
  const policySections = ['reviews', 'audit', 'policies'];
  if (method === 'GET' || method === 'HEAD') {
    if (path === workspace) return 'fixture';
    if (env.TOKPOP_POLICY === '1' && policySections.some((section) => path === workspace + '/' + section))
      return 'fixture';
  }
  if (
    env.TOKPOP_COVERAGE === '1' &&
    ((path === '/api/v2/coverage/' + fixture.organization && ['GET', 'POST'].includes(method)) ||
      (path === '/org/' + fixture.organization + '/overview' && method === 'GET'))
  )
    return 'fixture';
  if (env.TOKPOP_RUN_PROOF === '1' && path === repo + '/assertions' && ['GET', 'POST'].includes(method))
    return 'fixture';
  if (env.TOKPOP_RECONCILE === '1' && path === repo + '/reconciliation' && method === 'GET') return 'fixture';
  if (env.TOKPOP_ADMISSION === '1' && path === repo + '/admission' && ['POST', 'GET'].includes(method))
    return 'fixture';
  if (path === repo && ['GET', 'POST'].includes(method)) return 'fixture';
  if (
    env.TOKPOP_POLICY === '1' &&
    ((method === 'GET' && policySections.some((s) => path === repo + '/' + s)) ||
      (method === 'POST' &&
        (path === repo + '/reviews' ||
          ['draft', 'simulate', 'publish'].some(
            (s) => path === '/api/v2/policies/' + fixture.organization + '/' + s,
          ))))
  )
    return 'fixture';
  return null;
}

// Run from the staging service after the selected fixture owner has signed in.
export async function provisionFixtureOwner(tx, fixture) {
  if (!fixture) throw Error('A configured installation fixture is required.');
  const {
    rows: [user],
  } = await tx.query('SELECT id,account_generation FROM users WHERE github_id=$1 FOR SHARE', [fixture.owner]);
  if (!user) throw Error('The fixture owner must sign in to staging first.');
  const tenant = fixture.organization;
  await tx.query("SELECT set_config('tokpop.tenant',$1,true)", [tenant]);
  await tx.query('INSERT INTO organizations(tenant_id) VALUES($1) ON CONFLICT DO NOTHING', [tenant]);
  const member = [tenant, user.id, user.account_generation];
  const inserted = await tx.query(
    "INSERT INTO memberships(tenant_id,user_id,account_generation,role) VALUES($1,$2,$3,'owner') ON CONFLICT DO NOTHING",
    member,
  );
  if (inserted.rowCount) {
    await tx.query(
      "INSERT INTO audit_events(tenant_id,actor_id,account_generation,action,resource_id) VALUES($1,$2,$3,'staging.fixture_owner',$1)",
      member,
    );
  } else {
    const { rowCount } = await tx.query(
      "SELECT 1 FROM memberships WHERE tenant_id=$1 AND user_id=$2 AND account_generation=$3 AND role='owner' FOR SHARE",
      member,
    );
    if (!rowCount) throw Error('A conflicting membership exists for the fixture account.');
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fixture = requireStaging(process.env);
  const command = process.argv[2];
  if (command && !['migrate', 'fixture-owner'].includes(command)) throw Error('Unknown staging command.');
  const { Pool } = await import('pg');
  const { migrate } = await import('../../db/release/migrate.mjs');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const result = await migrate(pool);
    console.log('Staging schema ' + result.revision);
    if (command === 'fixture-owner') await withTransaction(pool, (tx) => provisionFixtureOwner(tx, fixture));
  } finally {
    await pool.end();
  }
  if (!command) {
    const app = next({ dev: false });
    await app.prepare();
    const handle = app.getRequestHandler();
    createServer((req, res) => {
      let url;
      try {
        url = new URL(req.url, 'http://localhost');
        if (url.origin !== 'http://localhost') throw Error();
      } catch {
        res.writeHead(400, { 'cache-control': 'no-store' });
        return res.end();
      }
      const installation = fixture && installationRequest(req.method, url);
      const decision = decisionStagingRequest(req.method, url.pathname, process.env, fixture);
      if (!installation && !decision && !stagingRead(req.method, url.pathname)) {
        res.writeHead(404, { 'cache-control': 'no-store' });
        return res.end();
      }
      if (!installation && decision !== 'fixture') delete req.headers.cookie;
      delete req.headers.authorization;
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      return handle(req, res);
    }).listen(Number(process.env.PORT ?? 3000), '0.0.0.0');
  }
}
