import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { closeDatabase, getDatabase } from './client';
import { ensureDb } from './ensure';
import { migrate } from './release/migrate.mjs';
import { resolveAccountSession, legacyGeneration, type GitHubSession } from '../lib/auth';
import { startPersonalConsent, finishPersonalConsent, redeemPersonalCode } from '../lib/personal-consent';
import { createOrganization, issueDecisionGrant, revokeDecisionGrant, withDecisionGrant, deletePersonalAccount } from './tenant-authority';
import { updatePrivacySettings } from './privacy-settings';
import history from './release/history.json';
import { GET as readiness } from '../app/api/health/route';
import { POST as upload } from '../app/api/v1/metrics/batches/route';
import { getPrivateProfileFromDatabase } from '../lib/profile';
import { canonicalJson, hmac, sha256 } from '../lib/crypto';
import { persistGithubSnapshot } from '../lib/github-storage';
import daily from '../packages/cli/test-fixtures/parity/daily.json';

vi.mock('../lib/github-storage', () => ({ persistGithubSnapshot: vi.fn(async () => true) }));
vi.mock('../lib/server-api', () => ({ backendOrigin: () => null }));
vi.mock('../lib/github-refresh', () => ({ refreshGitHubAfterUpload: vi.fn() }));
vi.mock('next/server', async (original) => ({ ...await original<typeof import('next/server')>(), after: vi.fn() }));

// Each test creates and drops its own database, including when a migration fails.
const adminUrl = new URL(process.env.TEST_POSTGRES_URL ?? 'invalid:');
if (!['postgres:', 'postgresql:'].includes(adminUrl.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(adminUrl.hostname) || adminUrl.pathname !== '/postgres' ||
    [...adminUrl.searchParams.keys()].some((key) => key !== 'host') ||
    (adminUrl.searchParams.has('host') && !adminUrl.searchParams.get('host')!.startsWith('/'))) {
  throw new Error('Set TEST_POSTGRES_URL to the local disposable PostgreSQL maintenance database.');
}
let admin: Pool;
let pool: Pool;
let name: string;
beforeEach(async () => {
  name = `tokpop_test_${randomUUID().replaceAll('-', '')}`;
  admin = new Pool({ connectionString: adminUrl.href });
  await admin.query(`CREATE DATABASE ${name} TEMPLATE template0`);
  const url = new URL(adminUrl.href);
  url.pathname = name;
  vi.stubEnv('DATABASE_URL', url.href);
  vi.stubEnv('DATABASE_SSL', 'disable');
  pool = getDatabase().driver();
  vi.clearAllMocks();
});
afterEach(async () => {
  await closeDatabase();
  try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); }
  finally { await admin.end(); vi.unstubAllEnvs(); }
});

const file = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const seed = `INSERT INTO users (id, github_id, github_login, display_name, avatar_url, created_at, updated_at)
  VALUES ('owner','fixture','builder','Fixture Builder','','2026-12-01','2026-12-01')`;
const insertDay = `INSERT INTO daily_metrics (user_id,date,source,category,metric_name,value,unit,provenance,competitive_eligible)
  VALUES ('owner',$1,'cursor','coding','sessions',1,'count','estimated',0) RETURNING id`;

it('recovers from an empty database, serializes simultaneous releases and rejects unknown history', async () => {
  expect((await readiness()).status).toBe(503);
  expect((await pool.query("SELECT to_regclass('users') AS name")).rows[0].name).toBeNull();
  const releases = await Promise.all([migrate(pool), migrate(pool)]);
  expect(releases.map((release) => release.applied).sort()).toEqual([0, history.length]);
  expect((await readiness()).status).toBe(200);
  await pool.query("INSERT INTO drizzle.__drizzle_migrations (hash,created_at) VALUES ('unknown',1)");
  expect((await readiness()).status).toBe(503);
  await expect(migrate(pool)).rejects.toThrow('Unknown migration journal');
});

it('serves readiness with a read-only runtime connection', async () => {
  await migrate(pool);
  await pool.query(`ALTER DATABASE ${name} SET default_transaction_read_only = on`);
  await closeDatabase();
  const runtime = getDatabase().driver();
  expect((await runtime.query('SHOW transaction_read_only')).rows[0].transaction_read_only).toBe('on');
  expect((await readiness()).status).toBe(200);
});

it('holds the release lock until the transaction ends', async () => {
  const holder = await pool.connect();
  let release: ReturnType<typeof migrate> | undefined;
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT pg_advisory_xact_lock(70701, 1)');
    release = migrate(pool);
    await expect.poll(async () => (await holder.query("SELECT count(*)::int AS n FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND locktype='advisory' AND classid=70701 AND objid=1 AND NOT granted")).rows[0].n).toBe(1);
    expect((await holder.query("SELECT to_regclass('users') AS name")).rows[0].name).toBeNull();
  } finally {
    await holder.query('ROLLBACK'); holder.release();
    if (release) await release;
  }
  await ensureDb();
});

it.each(['unrecorded serial', 'journaled identity', 'unrecorded identity'])('upgrades the %s installation with its data and sequence intact', async (layout) => {
  await pool.query(file(layout === 'unrecorded serial' ? './fixtures/legacy-bootstrap.sql' : '../drizzle/0000_slow_magneto.sql'));
  await pool.query(seed);
  const first = await pool.query(insertDay, ['2026-12-01']);
  if (layout === 'journaled identity') {
    await pool.query('CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)');
    await pool.query('INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES ($1,$2)', [history[0].hash, history[0].when]);
  } else {
    await expect(migrate(pool)).rejects.toThrow('--adopt-legacy');
  }
  const result = await migrate(pool, { adoptLegacy: layout !== 'journaled identity' });
  expect(result.applied).toBe(history.length - (layout === 'unrecorded serial' ? 2 : 1));
  const next = await pool.query(insertDay, ['2026-12-02']);
  expect(Number(next.rows[0].id)).toBe(Number(first.rows[0].id) + 1);
  expect((await pool.query('SELECT count(*)::int AS n FROM daily_metrics')).rows[0].n).toBe(2);
  await ensureDb();
  expect((await migrate(pool)).applied).toBe(0);
});

it.each(['ALTER TABLE users ALTER COLUMN public_enabled SET DEFAULT 1', 'ALTER SEQUENCE daily_metrics_id_seq OWNED BY NONE', 'DROP INDEX idx_daily_metrics_unique'])('refuses drift before recording an adoption (%s)', async (drift) => {
  await pool.query(file('./fixtures/legacy-bootstrap.sql'));
  await pool.query(drift);
  await expect(migrate(pool, { adoptLegacy: true })).rejects.toThrow('Unknown database layout');
  expect((await pool.query("SELECT to_regclass('drizzle.__drizzle_migrations') AS name")).rows[0].name).toBeNull();
});

it('uses one native transaction for JSON operators, aggregates, conflicts and rollback', async () => {
  await migrate(pool);
  const db = getDatabase();
  await expect(db.transaction(async (client) => {
    await client.query(seed);
    expect((await client.query(`SELECT '{"enabled":true}'::jsonb ? $1 AS present, max(n) AS largest FROM (VALUES (1),(4)) v(n)`, ['enabled'])).rows[0]).toEqual({ present: true, largest: 4 });
    await client.query(seed);
  })).rejects.toMatchObject({ code: '23505' });
  expect((await pool.query('SELECT id FROM users')).rows).toEqual([]);
  await db.transaction((client) => client.query(seed));
  expect((await pool.query('SELECT id FROM users')).rows).toEqual([{ id: 'owner' }]);
});

it.each(['managed','github'])('serves a signed v1 upload through the %s storage path', async (storage) => {
  await migrate(pool);
  await pool.query(seed);
  await pool.query('UPDATE users SET storage_mode=$1', [storage]);
  await pool.query(`INSERT INTO devices (id,user_id,name,collector_version,device_code_hash,user_code_hash,device_token_hash,status,expires_at,created_at)
    VALUES ('fixture-device','owner','fixture','0.2.3','a','b',$1,'approved','2030-01-01','2026-12-01')`, [await sha256('fixture-token')]);
  const batch = { ...daily, batchId: 'fixture-batch', generatedAt: '2026-12-01T12:15:00Z', coverage: daily.coverage.map((row) => ({ ...row, lastSyncedAt: '2026-12-01T12:15:00Z' })) };
  batch.signature = await hmac(canonicalJson({ ...batch, signature: undefined }), 'fixture-token');
  const send = (payload: unknown = batch) => upload(new NextRequest('http://localhost/api/v1/metrics/batches', { method: 'POST', headers: { authorization: 'Bearer fixture-token' }, body: JSON.stringify(payload) }));
  const contaminated = { ...batch, daily: batch.daily.map((day) => ({ ...day, attempt: 1 })) };
  contaminated.signature = await hmac(canonicalJson({ ...contaminated, signature: undefined }), 'fixture-token');
  expect((await send(contaminated)).status).toBe(400);
  expect(persistGithubSnapshot).not.toHaveBeenCalled();
  expect((await pool.query('SELECT id FROM metric_batches')).rows).toEqual([]);
  expect((await send()).status).toBe(202);
  expect(await (await send()).json()).toEqual({ ok: true, duplicate: true });
  expect(persistGithubSnapshot).toHaveBeenCalledTimes(storage === 'github' ? 1 : 0);
  expect((await getPrivateProfileFromDatabase('owner'))?.lifetimeTokens).toBe(1000000);
});

async function accounts() {
  await migrate(pool);
  await pool.query(seed);
  await pool.query(seed.replace("'owner','fixture','builder'", "'other','second','second'"));
  const { rows } = await pool.query('SELECT id, account_generation FROM users ORDER BY id DESC');
  return rows.map((r): GitHubSession => ({ userId:r.id, generation:r.account_generation, login:'fixture', name:'Test', avatarUrl:'',
    exp:Math.floor(Date.now()/1000)+3600, authenticatedAt:Math.floor(Date.now()/1000) }));
}

it('binds consent to the account and server-side request and redeems a code exactly once', async () => {
  const [owner,other] = await accounts();
  const verifier = 'p'.repeat(43);
  const binding = { client:'personal', redirect:'https://client.invalid/callback', state:'one', challenge:await sha256(verifier), scopes:'profile:read' };
  await expect(startPersonalConsent(owner,{ ...binding,scopes:'decisions:read' })).rejects.toThrow();
  const consent = await startPersonalConsent(owner,binding);
  expect(await finishPersonalConsent(other,consent,true)).toBeNull();
  const target = await finishPersonalConsent(owner,consent,true);
  expect(target?.searchParams.get('state')).toBe('one');
  expect(await finishPersonalConsent(owner,consent,true)).toBeNull();
  const code = target!.searchParams.get('code')!;
  expect(await redeemPersonalCode(code,'another',binding.redirect,verifier)).toBeNull();
  expect(await redeemPersonalCode(code,binding.client,binding.redirect,'other')).toBeNull();
  const redeemed = await Promise.all(Array.from({ length: 2 }, () => redeemPersonalCode(code,binding.client,binding.redirect,verifier)));
  expect(redeemed.filter(Boolean)).toHaveLength(1);
  expect(redeemed.find(Boolean)?.scope).toBe('profile:read');
  expect((await pool.query('SELECT scope FROM oauth_tokens')).rows).toEqual([{ scope:'profile:read' }]);
  const denied = await finishPersonalConsent(owner,await startPersonalConsent(owner,binding),false);
  expect(denied?.searchParams.get('error')).toBe('access_denied');
});

it('checks generation, freshness, membership, repo, capability, expiry and revocation before a tenant action', async () => {
  const [owner, other] = await accounts();
  const stale = { ...owner, authenticatedAt:1 };
  await expect(createOrganization(stale,'a')).rejects.toThrow('unavailable');
  await createOrganization(owner,'a');
  await createOrganization(other,'b');
  const binding = { tenant:'a',repository:'repo-1',capability:'decisions:read' } as const;
  const expiry = new Date(Date.now()+60000);
  await expect(issueDecisionGrant(other,binding,expiry)).rejects.toThrow();
  await expect(issueDecisionGrant(owner,binding,expiry)).rejects.toThrow();
  await pool.query("INSERT INTO repository_access VALUES('a',$1,$2,'repo-1',1,'write',now()+interval '1 hour')",[owner.userId,owner.generation]);
  const grant = await issueDecisionGrant(owner,binding,expiry);
  const run = vi.fn(async (_tx: unknown, id: string) => id);
  for (const candidate of [{ ...binding,tenant:'b' },{ ...binding,repository:'repo-2' },{ ...binding,capability:'decisions:bind' as const }])
    await expect(withDecisionGrant(grant.token,candidate,run)).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  expect(await withDecisionGrant(grant.token,binding,run)).toBe(owner.userId);
  await pool.query("UPDATE repository_access SET installation_generation=2");
  await expect(withDecisionGrant(grant.token,binding,run)).rejects.toThrow();
  await pool.query("UPDATE repository_access SET installation_generation=1");
  await pool.query("UPDATE memberships SET role='billing' WHERE tenant_id='a'");
  await expect(withDecisionGrant(grant.token,binding,run)).rejects.toThrow();
  await pool.query("UPDATE memberships SET role='owner' WHERE tenant_id='a'");
  await pool.query("UPDATE tenant_grants SET expires_at=now() WHERE tenant_id='a'");
  await expect(withDecisionGrant(grant.token,binding,run)).rejects.toThrow();
  await pool.query("UPDATE tenant_grants SET expires_at=now()+interval '1 hour' WHERE tenant_id='a'");
  expect(await revokeDecisionGrant(other,'a',grant.id)).toBe(false);
  expect(await revokeDecisionGrant(owner,'a',grant.id)).toBe(true);
  await expect(withDecisionGrant(grant.token,binding,run)).rejects.toThrow();
  expect(await deletePersonalAccount(stale)).toBe('reauthenticate');
  expect(await deletePersonalAccount(owner)).toBe('transfer');
  await pool.query("INSERT INTO memberships(tenant_id,user_id,account_generation,role) VALUES('a',$1,$2,'owner')",[other.userId,other.generation]);
  expect(await deletePersonalAccount(owner)).toBe('deleted');
  expect((await pool.query("SELECT action FROM audit_events WHERE tenant_id='a'")).rowCount).toBe(4);
  await pool.query(seed);
  expect(await resolveAccountSession(owner)).toBeNull();
  expect(await resolveAccountSession({ ...owner,generation:undefined })).toBeNull();
});

it('retains migrated personal sessions while enforcing current settings revisions and preserving omitted preferences', async () => {
  await pool.query(file('./fixtures/legacy-bootstrap.sql'));
  await pool.query(seed);
  await migrate(pool,{ adoptLegacy:true });
  const user = await resolveAccountSession({ userId:'owner',login:'old',name:'',avatarUrl:'',exp:Date.now()/1000+60 });
  expect(user).toMatchObject({ login:'builder',generation:legacyGeneration });
  expect(await updatePrivacySettings(user!,{ publicEnabled:true,comparisonEnabled:true,revision:1 })).toMatchObject({ status:200,revision:2 });
  expect(await updatePrivacySettings(user!,{ revision:1,publicEnabled:false })).toMatchObject({ status:409 });
  expect(await updatePrivacySettings(user!,{ conversationEnabled:true })).toMatchObject({ status:200 });
  expect((await pool.query('SELECT public_enabled,conversation_enabled FROM users')).rows[0]).toEqual({ public_enabled:1,conversation_enabled:1 });
  expect((await pool.query('SELECT enabled FROM comparison_optins')).rows[0].enabled).toBe(1);
});

it('enforces tenant row policies and clears tenant context on rollback of a pooled connection', async () => {
  const [owner,other] = await accounts();
  await createOrganization(owner,'a'); await createOrganization(other,'b');
  const client = await pool.connect();
  const role = 'r_'+randomUUID().replaceAll('-','');
  try {
    await client.query('BEGIN');
    await client.query('CREATE ROLE '+role+' NOSUPERUSER NOBYPASSRLS');
    await client.query('GRANT SELECT ON memberships,audit_events TO '+role);
    await client.query('SET LOCAL ROLE '+role);
    expect((await client.query('SELECT * FROM memberships')).rowCount).toBe(0);
    await client.query("SELECT set_config('tokpop.tenant','a',true)");
    expect((await client.query('SELECT tenant_id FROM audit_events')).rows).toEqual([{ tenant_id:'a' }]);
    await expect(client.query('SELECT 1/0')).rejects.toThrow();
  } finally {
    await client.query('ROLLBACK');
    expect((await client.query("SELECT nullif(current_setting('tokpop.tenant',true),'') AS tenant")).rows[0].tenant).toBeNull();
    client.release();
  }
});

it('serializes concurrent owner deletions and retains one owner and the team audit', async () => {
  const [owner,other]=await accounts();
  await createOrganization(owner,'org');
  await pool.query("INSERT INTO memberships(tenant_id,user_id,account_generation,role) VALUES('org',$1,$2,'owner')",[other.userId,other.generation]);
  expect((await Promise.all([deletePersonalAccount(owner),deletePersonalAccount(other)])).sort()).toEqual(['deleted','transfer']);
  expect((await pool.query("SELECT user_id FROM memberships WHERE tenant_id='org' AND role='owner'")).rowCount).toBe(1);
  expect((await pool.query("SELECT id FROM audit_events WHERE tenant_id='org'")).rowCount).toBe(2);
});

it('accepts identity only from the signed account and preserves Unicode display names', async () => {
  const [owner]=await accounts();
  vi.stubEnv('SESSION_SECRET','synthetic-secret-for-session-roundtrip');
  const { signSession,verifySession }=await import('../lib/auth');
  const session={...owner,name:'李雪'};
  const signed=await signSession(session);
  expect(await verifySession(signed)).toEqual(session);
  expect(await verifySession(signed+'.unused')).toBeNull();
  expect(await resolveAccountSession({...session,generation:randomUUID()})).toBeNull();
});

async function evidenceFixture() {
  const { cellManifest } = await import('../packages/csv-evidence/src/grader.mjs');
  const { runtimes } = await import('../packages/csv-evidence/worker/stage.mjs');
  const suite = (await import('../packages/csv-evidence/fixtures/suite.json')).default;
  const pins = (await import('../packages/csv-evidence/fixtures/candidate-inputs.json')).default;
  const manifest = cellManifest(suite, {
    ...pins.artifacts[1],
    image: '1'.repeat(64),
    node: '22.13.0',
    platform: 'linux-x64-esm',
    locale: 'C.UTF-8',
    cpu: 1,
    memory_mib: 256,
    timeout_ms: 2500,
    seed: 1,
    options: pins.options,
    adapter: pins.adapter,
    verifier: pins.verifier,
  });
  return {
    schema: 'csv.snapshot.v1',
    observed_at: new Date().toISOString(),
    controller: '2'.repeat(64),
    base_image: runtimes['22.13.0'],
    manifest,
    summary: { parents: 100, passed: 100, complete: true, keep_ids: true },
    probe: { uid: 65532, readOnly: true, socketAbsent: true },
    observations: suite.parents.map((p) => ({
      id: p.id,
      grade: 'pass',
      measured: [1, 2, 3].map(() => ({ wall_ms: 1, peak_kib: 1, outcome: 'rows' })),
    })),
    cost: { jobs: [0, 1, 2, 3].map((repeat) => ({ repeat, status: 'completed' })) },
  };
}

it('requires two independent evidence reviewers and withdraws the pointer while retaining bytes and scheduling rechecks', async () => {
  await migrate(pool);
  const { storeSnapshot, summarize, approveSnapshot, publishSnapshot, withdrawSnapshot, currentEvidence } =
    await import('../packages/csv-evidence/worker/release.mjs');
  const { canonical } = await import('../packages/csv-evidence/worker/stage.mjs');
  const snapshot = await evidenceFixture();
  const cell = summarize(snapshot).cell,
    tx = getDatabase();
  const digest = await tx.transaction((c) => storeSnapshot(c, snapshot));
  expect(await tx.transaction((c) => storeSnapshot(c, snapshot))).toBe(digest);
  const stale = await tx.transaction((c) =>
    storeSnapshot(c, { ...snapshot, observed_at: new Date(Date.now() - 15 * 86400000).toISOString() }),
  );
  const unfavorable = await tx.transaction((c) =>
    storeSnapshot(c, {
      ...snapshot,
      observed_at: new Date().toISOString(),
      summary: { ...snapshot.summary, passed: 0, keep_ids: false },
      observations: snapshot.observations.map((p) => ({ ...p, grade: 'fail' })),
    }),
  );
  const reviewerNames = [0, 1].map((i) => 'review_' + randomUUID().replaceAll('-', '') + i);
  await expect(tx.transaction((c) => publishSnapshot(c, digest))).rejects.toThrow('Reviewed');
  await expect(tx.transaction((c) => approveSnapshot(c, digest))).rejects.toThrow('Independent');
  try {
    for (const principal of reviewerNames) {
      await pool.query(`CREATE ROLE ${principal}`);
      await pool.query(
        `GRANT SELECT ON evidence_snapshots,evidence_reviewers,evidence_approvals TO ${principal}`,
      );
      await pool.query(`GRANT INSERT ON evidence_approvals TO ${principal}`);
      await pool.query('INSERT INTO evidence_reviewers VALUES($1)', [principal]);
      await tx.transaction(async (c) => {
        await c.query(`SET LOCAL SESSION AUTHORIZATION ${principal}`);
        await approveSnapshot(c, digest);
        await approveSnapshot(c, stale);
        await approveSnapshot(c, unfavorable);
        await expect(approveSnapshot(c, digest)).rejects.toThrow('Independent');
      });
    }
    await expect(tx.transaction((c) => publishSnapshot(c, stale))).rejects.toThrow('Reviewed');
    await tx.transaction((c) => publishSnapshot(c, digest));
    expect((await currentEvidence(pool, cell))?.digest).toBe(digest);
    await pool.query("INSERT INTO evidence_dependents VALUES($1,'open-evaluation',false)", [digest]);
    await tx.transaction((c) => withdrawSnapshot(c, digest));
    expect(await currentEvidence(pool, cell)).toBeNull();
    expect((await pool.query('SELECT recheck FROM evidence_dependents')).rows[0].recheck).toBe(true);
    expect(
      (await pool.query('SELECT bytes FROM evidence_snapshots WHERE digest=$1', [digest])).rows[0].bytes,
    ).toBe(canonical(snapshot));
    await expect(pool.query("UPDATE evidence_snapshots SET bytes='changed'")).rejects.toThrow('immutable');
    await expect(tx.transaction((c) => publishSnapshot(c, digest))).rejects.toThrow('Withdrawn');
    await tx.transaction((c) => publishSnapshot(c, unfavorable));
    expect(await currentEvidence(pool, cell)).toBeNull();
    expect((await pool.query('SELECT 1 FROM evidence_releases WHERE digest=$1', [unfavorable])).rowCount).toBe(
      1,
    );
  } finally {
    for (const principal of reviewerNames) {
      if ((await pool.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [principal])).rowCount) {
        await pool.query(`DROP OWNED BY ${principal}`);
        await pool.query(`DROP ROLE ${principal}`);
      }
    }
  }
});

it('separates drafts from admission and atomically queues a single publication during competing updates', async () => {
  const { changePolicy, readPolicy, evaluatePublishedPolicy } = await import('./policy');
  const { baseline } = await import('../packages/decision-contracts/src/policy');
  const [owner, other] = await accounts();
  await createOrganization(owner, 'policy-org');
  await pool.query(
    "INSERT INTO policy_evaluations(tenant_id,repository,state) VALUES('policy-org','repo','open')",
  );
  const draft = await changePolicy(owner, 'policy-org', {
    op: 'draft',
    repository: null,
    rules: { ...baseline, deny_names: ['example'] },
  });
  if (!('draft' in draft)) throw new Error('Expected a draft receipt.');
  expect((await readPolicy(owner, 'policy-org', null)).rules.deny_names).toEqual([]);
  await expect(readPolicy(other, 'policy-org', null)).rejects.toMatchObject({ status: 404 });
  await expect(
    changePolicy(owner, 'policy-org', { op: 'publish', repository: null, draft: draft.draft, expected_revision: 0 }, '"' + draft.etag + '"'),
  ).rejects.toThrow('SIMULATION_REQUIRED');
  const simulation = await changePolicy(owner, 'policy-org', {
    op: 'simulate',
    repository: null,
    draft: draft.draft,
  });
  expect(simulation).toMatchObject({
    simulation: true,
    counts: { unknown: 1 },
    sampled: 1,
    coverage: 'partial',
  });
  const command = { op: 'publish', repository: null, draft: draft.draft, expected_revision: 0 };
  const outcomes = await Promise.allSettled(
    [1, 2].map(() => changePolicy(owner, 'policy-org', command, '"' + draft.etag + '"')),
  );
  expect(outcomes.filter((v) => v.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.find((v) => v.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
  expect((await readPolicy(owner, 'policy-org', null)).rules.deny_names).toEqual(['example']);
  expect((await pool.query('SELECT count(*)::int n FROM policy_rechecks')).rows[0].n).toBe(1);
  const auth = await import('../lib/auth');
  const session = vi.spyOn(auth, 'currentGitHubUser').mockResolvedValue(owner);
  try {
    vi.stubEnv('TOKPOP_POLICY', '1');
    vi.stubEnv('PUBLIC_APP_URL', 'https://fixture.invalid');
    const { POST } = await import('../app/api/v2/policies/[tenant]/[action]/route');
    const response = await POST(
      new Request('https://fixture.invalid/api/v2/policies/policy-org/publish', {
        method: 'POST',
        headers: { origin: 'https://fixture.invalid', 'if-match': '"' + draft.etag + '"' },
        body: JSON.stringify({ repository: null, draft: draft.draft, expected_revision: 0 }),
      }),
      { params: Promise.resolve({ tenant: 'policy-org', action: 'publish' }) },
    );
    expect(response.status).toBe(409);
  } finally {
    session.mockRestore();
  }
  const vectors = (await import('../packages/decision-contracts/fixtures/v1/decision-vectors.json')).default;
  const facts = {
    scope: {
      ...vectors.envelope.scope,
      tenant: 'policy-org',
      repository: 'repo',
      policy_rev: 1,
      policy_digest: (await readPolicy(owner, 'policy-org', null)).digest,
    },
    authority: 'pass' as const,
    installation: 'pass' as const,
    complete: true,
    items: [],
  };
  const evaluate = () =>
    getDatabase().transaction((tx) => evaluatePublishedPolicy(tx, 'policy-org', 'repo', facts));
  expect((await evaluate()).result).toBe('verified_noop');
  const weaker = await changePolicy(owner, 'policy-org', { op: 'draft', repository: null, rules: baseline });
  if (!('draft' in weaker)) throw new Error('Expected a draft receipt.');
  expect((await evaluate()).result).toBe('verified_noop');
  facts.scope.policy_digest = 'a'.repeat(64);
  expect((await evaluate()).reasons).toContain('POLICY_CHANGED');
  await expect(
    changePolicy(
      owner,
      'policy-org',
      { ...command, draft: weaker.draft, expected_revision: 1 },
      '"' + weaker.etag + '"',
    ),
  ).rejects.toMatchObject({ status: 403 });
});

it('admits only the configured fixture owner and repository through the staged installation rehearsal', async () => {
  const { GET: callback } = await import('../app/api/auth/github/callback/route');
  const { provisionFixtureOwner } = await import('../ops/staging/server.mjs');
  const { installationFixture } = await import('../lib/staging-fixture.mjs');
  const { verifySession, sessionCookieName } = await import('../lib/auth');
  const { startInstall, finishInstall } = await import('./github-installations');
  const { receiveGithub } = await import('./github-inbox');
  const { sign } = await import('@octokit/webhooks-methods');
  for (const [key, value] of Object.entries({
    RAILWAY_ENVIRONMENT_NAME: 'staging',
    RAILWAY_ENVIRONMENT_ID: 'fixture',
    TOKPOP_STAGE_ENVIRONMENT_ID: 'fixture',
    TOKPOP_GITHUB_APP: '1',
    TOKPOP_STAGE_FIXTURE_OWNER_ID: '101',
    TOKPOP_STAGE_FIXTURE_ORG_ID: '77',
    TOKPOP_STAGE_FIXTURE_REPO_ID: '90',
    TOKPOP_APP_ID: '8',
    TOKPOP_APP_SLUG: 'fixture',
    TOKPOP_APP_ORIGIN: 'https://fixture.invalid',
    PUBLIC_APP_URL: 'https://fixture.invalid',
    SESSION_SECRET: 'fixture-session',
    GITHUB_CLIENT_ID: 'fixture',
    GITHUB_CLIENT_SECRET: 'fixture',
    TOKPOP_APP_WEBHOOK_SECRET: 'fixture-webhook',
  }))
    vi.stubEnv(key, value);
  await migrate(pool);
  const provision = () => getDatabase().transaction((tx) => provisionFixtureOwner(tx, installationFixture()));
  await expect(provision()).rejects.toThrow('sign in');
  const signedState = 'fixture.' + (Math.floor(Date.now() / 1000) + 300);
  const cookie = 'anp_oauth_state=' + signedState + '.' + (await hmac(signedState, 'fixture-session'));
  const login = () =>
    callback(
      new NextRequest('https://fixture.invalid/api/auth/github/callback?state=fixture&code=fixture', {
        headers: { cookie: cookie + '; anp_auth_storage=1' },
      }),
    );
  let identity = 102;
  const fetcher = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (url) =>
      Response.json(
        String(url).endsWith('/user')
          ? { id: identity, login: 'fixture-owner', avatar_url: '', name: 'Fixture' }
          : { access_token: 'fixture-login-token', scope: 'read:user' },
      ),
    );
  try {
    expect((await login()).status).toBe(403);
    expect((await pool.query('SELECT 1 FROM users')).rowCount).toBe(0);
    identity = 101;
    const response = await login();
    expect(response.status).toBe(307);
    const owner = (await verifySession(response.cookies.get(sessionCookieName)?.value))!;
    expect(owner.userId).toBe('github:101');
    expect(
      (await pool.query('SELECT github_token_ciphertext FROM users')).rows[0].github_token_ciphertext,
    ).toBeNull();
    expect((await pool.query('SELECT 1 FROM github_storage')).rowCount).toBe(0);
    await Promise.all([provision(), provision()]);
    expect(
      (await pool.query("SELECT 1 FROM audit_events WHERE action='staging.fixture_owner'")).rowCount,
    ).toBe(1);
    await expect(startInstall(owner, '77', '91', 'main')).rejects.toMatchObject({ status: 404 });
    await createOrganization(owner, '78');
    await expect(startInstall(owner, '78', '90', 'main')).rejects.toMatchObject({ status: 404 });
    const state = new URL(await startInstall(owner, '77', '90', 'main')).searchParams.get('state')!;
    await finishInstall(owner, state, '42', 'fixture', async () => ({
      owner: '77',
      app: '8',
      installation: '42',
      repository: '90',
      githubUser: '101',
    }));
    const raw = JSON.stringify({ installation: { id: 42 }, repository: { id: 91, owner: { id: 77 } } });
    await expect(
      receiveGithub(raw, await sign('fixture-webhook', raw), 'push', randomUUID()),
    ).rejects.toMatchObject({ status: 404 });
    expect((await pool.query('SELECT 1 FROM github_inbox')).rowCount).toBe(0);
  } finally {
    fetcher.mockRestore();
  }
});

it('verifies a one-use installation and durably deduplicates signed, minimized deliveries before fencing suspended access', async () => {
  const { startInstall, finishInstall } = await import('./github-installations');
  const { POST } = await import('../app/api/v2/webhooks/github/route');
  const { sign } = await import('@octokit/webhooks-methods');
  const [owner] = await accounts();
  await pool.query("UPDATE users SET github_id='101' WHERE id=$1", [owner.userId]);
  await createOrganization(owner, '77');
  vi.stubEnv('TOKPOP_APP_ID', '8');
  vi.stubEnv('TOKPOP_APP_SLUG', 'fixture');
  vi.stubEnv('TOKPOP_APP_ORIGIN', 'https://fixture.invalid');
  vi.stubEnv('TOKPOP_GITHUB_APP', '1');
  vi.stubEnv('TOKPOP_APP_WEBHOOK_SECRET', 'fixture-secret');
  const begin = async () => new URL(await startInstall(owner, '77', '90', 'main')).searchParams.get('state')!;
  const proof = { owner: '77', app: '8', installation: '42', repository: '90', githubUser: '101' };
  const bad = await begin();
  await expect(finishInstall(owner, bad, '45', 'code', async () => proof)).rejects.toMatchObject({
    status: 403,
  });
  await expect(finishInstall(owner, bad, '42', 'code', async () => proof)).rejects.toMatchObject({
    status: 403,
  });
  const state = await begin();
  await finishInstall(owner, state, '42', 'code', async () => proof);
  await expect(finishInstall(owner, state, '42', 'code', async () => proof)).rejects.toMatchObject({
    status: 403,
  });
  const post = async (event: string, body: unknown, id = randomUUID(), signature?: string) => {
    const raw = JSON.stringify(body);
    return POST(
      new Request('https://fixture.invalid/api/v2/webhooks/github', {
        method: 'POST',
        body: raw,
        headers: {
          'x-hub-signature-256': signature ?? (await sign('fixture-secret', raw)),
          'x-github-delivery': id,
          'x-github-event': event,
        },
      }),
    );
  };
  const push = {
    ref: 'refs/heads/main',
    installation: { id: 42 },
    repository: { id: 90, owner: { id: 77 } },
    after: 'a'.repeat(40),
    before: 'b'.repeat(40),
    commits: [{ message: 'private fixture message' }],
  };
  expect((await post('push', push, randomUUID(), 'sha256=' + '0'.repeat(64))).status).toBe(401);
  expect((await post('push', { ...push, installation: { id: 888 } })).status).toBe(404);
  const delivery = randomUUID();
  const requests = await Promise.all([post('push', push, delivery), post('push', push, delivery)]);
  expect((await Promise.all(requests.map((r) => r.json()))).map((x) => x.status).sort()).toEqual([
    'accepted',
    'duplicate',
  ]);
  expect((await pool.query('SELECT count(*)::int n FROM github_outbox')).rows[0].n).toBe(1);
  expect(JSON.stringify((await pool.query('SELECT normalized FROM github_inbox')).rows)).not.toContain(
    'private fixture message',
  );
  const ignored = { ...push, action: 'created' };
  expect((await post('check_run', { ...ignored, installation: { id: 999 } })).status).toBe(404);
  expect(await (await post('check_run', ignored)).json()).toEqual({ status: 'ignored_action' });
  expect((await pool.query('SELECT count(*)::int n FROM github_outbox')).rows[0].n).toBe(1);
  const binding = { tenant: '77', repository: '90', capability: 'decisions:read' as const };
  const grant = await issueDecisionGrant(owner, binding, new Date(Date.now() + 600000));
  expect(
    (
      await post('installation', {
        installation: { id: 42, app_id: 8, account: { id: 77 } },
        action: 'suspend',
      })
    ).status,
  ).toBe(202);
  expect((await post('push', push)).status).toBe(403);
  await expect(withDecisionGrant(grant.token, binding, async () => true)).rejects.toThrow('unavailable');
  expect((await post('installation', { installation: { id: 42 }, action: 'unsuspend' })).status).toBe(202);
  expect((await post('push', push)).status).toBe(403);
});

it('scopes run enrollment, device, lease and contribution separately and commits only idempotent normalized events', async () => {
  const { createRun, linkMeterDevice, renewLease, recordRunChoice, revokeRun } = await import('./run-intake');
  const { POST } = await import('../app/api/v2/runs/[id]/batches/route');
  const vectors = (await import('../packages/decision-contracts/fixtures/v1/decision-vectors.json')).default;
  const replay = (await import('../packages/decision-contracts/fixtures/v1/meter-replay.json')).default;
  const [owner, other] = await accounts();
  const tenant = '77',
    repository = '90',
    installation = '42';
  await createOrganization(owner, tenant);
  await createOrganization(other, '88');
  await pool.query("INSERT INTO installation_routes VALUES('42','77')");
  await pool.query(
    "INSERT INTO app_installations(tenant_id,installation,app,generation,state) VALUES('77','42','8',1,'active')",
  );
  await pool.query("INSERT INTO installed_repositories VALUES('77','90','42',1,'main')");
  await pool.query("INSERT INTO repository_access VALUES($1,$2,$3,$4,1,'write',now()+interval '20 minutes')", [
    tenant,
    owner.userId,
    owner.generation,
    repository,
  ]);
  vi.stubEnv('TOKPOP_RUN_SHARE', '1');
  vi.stubEnv('TOKPOP_METER_SECRET', 'fixture-key-for-independent-device-credentials');
  const device = await linkMeterDevice(owner, tenant);
  const choice = {
    ...vectors.envelope,
    scope: { ...vectors.envelope.scope, tenant, repository, installation, actor: owner.userId },
    issued_at: new Date(Date.now() - 1000).toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString(),
    action: 'select',
    selected_id: 'art_A310',
    candidates: [
      {
        ...vectors.candidates.eligible,
        evidence: {
          ...vectors.candidates.eligible.evidence,
          observed_at: new Date(Date.now() - 86400000).toISOString(),
          expires_at: new Date(Date.now() + 86400000).toISOString(),
        },
      },
    ],
    candidate_set_complete: true,
    reasons: ['MANDATORY_PASS'],
  };
  await getDatabase().transaction((tx) => recordRunChoice(tx, choice));
  const input = {
    tenant,
    decision: choice.decision_id,
    source: 'claude',
    adapter: 1,
    model: 'demo-a',
    basis: 'subscription',
    share: true,
  };
  await expect(createRun(owner, device.token, 'register', input)).rejects.toMatchObject({ status: 422 });
  await pool.query("INSERT INTO meter_source_catalog VALUES('claude',1,'demo-a',true)");
  await expect(createRun(other, device.token, 'register', input)).rejects.toMatchObject({ status: 404 });
  const run = await createRun(owner, device.token, 'register', input);
  expect(await createRun(owner, device.token, 'register', input)).toEqual(run);
  await expect(createRun(owner, device.token, 'register', { ...input, basis: 'api' })).rejects.toMatchObject({
    status: 409,
  });
  const headers = {
    authorization: 'Bearer ' + run.grant,
    'x-tokpop-device': device.token,
    'x-tokpop-tenant': tenant,
    'x-tokpop-ticket': run.ticket,
    'x-tokpop-fence': '1',
  };
  const event = {
    ...replay.batches[0].events[0],
    event: 'a'.repeat(64),
    span: run.span,
    rate_key: null,
    basis: 'subscription',
    time_bucket_utc: new Date().toISOString(),
  };
  const batch = {
    schema: 'meter.batch.v1',
    first: 1,
    last: 1,
    stream: run.stream,
    run: run.run,
    grant_revision: 1,
    batch: 'b1',
    events: [event],
  };
  const submit = (key: string, body: string, extra: Record<string, string> = {}) =>
    POST(
      new Request('https://fixture.invalid/api/v2/runs/' + run.run + '/batches', {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': key, ...extra },
        body,
      }),
      { params: Promise.resolve({ id: run.run }) },
    );
  const raw = JSON.stringify(batch);
  const duplicate = await Promise.all([submit('key1', raw), submit('key1', raw)]);
  expect(duplicate.map((r) => r.status)).toEqual([202, 202]);
  expect(await duplicate[0].json()).toEqual(await duplicate[1].json());
  expect((await submit('key1', raw + ' ')).status).toBe(409);
  expect((await submit('key2', JSON.stringify({ ...batch, batch: 'b2' }))).status).toBe(202);
  expect((await submit('key3', raw, { 'x-tokpop-tenant': '88' })).status).toBe(404);
  expect((await submit('key3', raw, { authorization: 'Bearer personal' })).status).toBe(401);
  expect((await submit('key3', ' '.repeat(131073))).status).toBe(413);
  const bad = await submit('key3', JSON.stringify({ ...batch, prompt: 'private source marker' }));
  expect(bad.status).toBe(422);
  expect(await bad.text()).not.toContain('private source marker');
  expect(
    (
      await submit(
        'key3',
        JSON.stringify({ ...batch, batch: 'bad', events: [{ ...event, model: 'private source marker' }] }),
      )
    ).status,
  ).toBe(422);
  const correction = { ...event, seq: 2, rev: 2, supersedes: 1, units: { ...event.units, output: 8000 } };
  expect(
    (await submit('key3', JSON.stringify({ ...batch, batch: 'b3', first: 2, last: 2, events: [correction] })))
      .status,
  ).toBe(202);
  const partial = { ...event, event: 'later', seq: 3 };
  const conflict = { ...event, event: 'unused', rev: 2, supersedes: 1, seq: 4 };
  expect(
    (
      await submit(
        'key4',
        JSON.stringify({ ...batch, batch: 'b4', first: 3, last: 4, events: [partial, conflict] }),
      )
    ).status,
  ).toBe(409);
  expect((await pool.query('SELECT rev FROM usage_events ORDER BY rev')).rows).toEqual([
    { rev: 1 },
    { rev: 2 },
  ]);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM meter_outbox WHERE kind IN ('EVENT_CONFLICT','REVISION_GAP')",
      )
    ).rows[0].n,
  ).toBe(2);
  const newLease = await renewLease(run.run, {
    tenant,
    grant: run.grant,
    device: device.token,
    ticket: run.ticket,
    fence: 1,
  });
  expect((await submit('key1', raw)).status).toBe(409);
  const fresh = { 'x-tokpop-ticket': newLease.ticket, 'x-tokpop-fence': '2' };
  expect((await submit('key1', raw, fresh)).status).toBe(202);
  await pool.query("UPDATE source_leases SET expires_at=now()-interval '1 second'");
  expect((await submit('key1', raw, fresh)).status).toBe(403);
  await pool.query("UPDATE source_leases SET expires_at=now()+interval '10 minutes'");
  await pool.query("UPDATE app_installations SET state='suspended'");
  expect((await submit('key1', raw, fresh)).status).toBe(404);
  await pool.query("UPDATE app_installations SET state='active'");
  const later = { ...event, seq: 4, event: 'local-opaque-event-to-minimize' };
  expect(
    (
      await submit(
        'range4',
        JSON.stringify({ ...batch, batch: 'range4', first: 4, last: 4, events: [later] }),
        fresh,
      )
    ).status,
  ).toBe(202);
  expect((await pool.query('SELECT first_seq,last_seq FROM run_gaps')).rows).toEqual([
    { first_seq: 3, last_seq: 3 },
  ]);
  expect(
    (
      await submit(
        'range3',
        JSON.stringify({
          ...batch,
          batch: 'range3',
          first: 3,
          last: 3,
          events: [{ ...later, seq: 3, event: 'another-event' }],
        }),
        fresh,
      )
    ).status,
  ).toBe(202);
  expect((await pool.query('SELECT first_seq FROM run_gaps')).rows).toEqual([]);
  expect(JSON.stringify((await pool.query('SELECT event FROM usage_events')).rows)).not.toContain(later.event);
  await pool.query(
    `INSERT INTO meter_batches(tenant_id,run_id,stream_id,request_key,batch,body_hash,ack)
    SELECT $1,$2,$3,'q'||n,'q'||n,'fixture','{}' FROM generate_series(1,120) n`,
    [tenant, run.run, run.stream],
  );
  const quota = await submit('quota', JSON.stringify({ ...batch, batch: 'quota' }), fresh);
  expect(quota.status).toBe(429);
  expect(quota.headers.get('retry-after')).toBe('60');
  expect((await submit('key1', raw, fresh)).status).toBe(202);
  await pool.query('UPDATE effort_runs SET deleted_at=now()');
  expect((await submit('key1', raw, fresh)).status).toBe(403);
  await pool.query('UPDATE effort_runs SET deleted_at=null');
  const restricted = 'meter_reader_' + randomUUID().replaceAll('-', '');
  await pool.query(`CREATE ROLE ${restricted}`);
  try {
    await pool.query(`GRANT SELECT ON effort_runs,usage_events,source_leases,meter_grants TO ${restricted}`);
    await getDatabase().transaction(async (tx) => {
      await tx.query(`SET LOCAL ROLE ${restricted}`);
      await tx.query("SELECT set_config('tokpop.tenant','88',true)");
      for (const table of ['effort_runs', 'usage_events', 'source_leases', 'meter_grants'])
        expect((await tx.query('SELECT 1 FROM ' + table)).rowCount).toBe(0);
      await tx.query("SELECT set_config('tokpop.tenant','77',true)");
      expect((await tx.query('SELECT 1 FROM usage_events')).rowCount).toBe(4);
    });
  } finally {
    await pool.query(`DROP OWNED BY ${restricted}`);
    await pool.query(`DROP ROLE ${restricted}`);
  }
  await revokeRun(owner, tenant, run.run);
  expect((await submit('key1', raw, fresh)).status).toBe(403);
  expect((await pool.query('SELECT count(*)::int n FROM daily_metrics')).rows[0].n).toBe(0);
  await pool.query("INSERT INTO memberships VALUES($1,$2,$3,'owner')", [
    tenant,
    other.userId,
    other.generation,
  ]);
  expect(await deletePersonalAccount(owner)).toBe('deleted');
  expect((await pool.query('SELECT count(*)::int n FROM usage_events')).rows[0].n).toBe(0);
});

it('exchanges one device challenge, replays a decision and queues only a verified exact PR item', async () => {
  const { beginLink, confirmLink, exchangeLink, parseToken, revokeLink } = await import('./decision-links');
  const { writeDecision, readDecision } = await import('./decisions');
  const { publicCell, catalog, hash } = await import('../lib/decision-catalog');
  const { storeSnapshot, publishSnapshot, withdrawSnapshot, summarize } =
    await import('../packages/csv-evidence/worker/release.mjs');
  const { baseline } = await import('../packages/decision-contracts/src/policy');
  const { replay } = await import('../packages/resolver/src');
  const [owner, other] = await accounts();
  await createOrganization(owner, '77');
  await pool.query("INSERT INTO installation_routes VALUES('42','77')");
  await pool.query(
    "INSERT INTO app_installations(tenant_id,installation,app,generation,state) VALUES('77','42','8',1,'active')",
  );
  await pool.query("INSERT INTO installed_repositories VALUES('77','90','42',1,'main')");
  await pool.query(
    "INSERT INTO repository_access VALUES('77',$1,$2,'90',1,'write',now()+interval '20 minutes')",
    [owner.userId, owner.generation],
  );
  const challenge = await beginLink('example/fixture'),
    confirm = { tenant: '77', repository: '90', code: challenge.user_code, access: 'write' as const };
  const provider = async () => ({ name: 'example/fixture', owner: '77', read: async () => ({}) });
  expect((await exchangeLink(challenge.id, challenge.device_code)).state).toBe('pending');
  await expect(confirmLink(challenge.id, other, confirm, provider)).rejects.toThrow('INACCESSIBLE');
  await confirmLink(challenge.id, owner, confirm, provider);
  await expect(
    readDecision(parseToken('Bearer 77.' + challenge.id + '.' + challenge.device_code), 'id'),
  ).rejects.toThrow('UNAUTHENTICATED');
  const exchanges = await Promise.allSettled([
    exchangeLink(challenge.id, challenge.device_code),
    exchangeLink(challenge.id, challenge.device_code),
  ]);
  expect(exchanges.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const completed = exchanges.find((r) => r.status === 'fulfilled')!.value;
  const token = parseToken('Bearer ' + completed.token);
  const { authorize } = await import('./decision-links');
  for (const permission of ['create', 'bind'] as const) {
    const limited = await beginLink('example/fixture');
    await confirmLink(
      limited.id,
      owner,
      { ...confirm, code: limited.user_code, access: permission },
      provider,
    );
    const grant = await exchangeLink(limited.id, limited.device_code);
    const narrowed = parseToken('Bearer ' + grant.token);
    await expect(
      getDatabase().transaction((tx) => authorize(tx, narrowed, permission === 'create' ? 'bind' : 'create')),
    ).rejects.toThrow('CAPABILITY_REQUIRED');
    expect((await getDatabase().transaction((tx) => authorize(tx, narrowed, permission))).repository).toBe(
      '90',
    );
  }
  const base = 'a'.repeat(40),
    head = 'b'.repeat(40);
  const proof = {
    base,
    inventory: { manager: 'npm-lock-v3' as const, items: [], issues: [] },
    changes: null,
  };
  const choose = {
    task: 'csv.parse@1' as const,
    profile: 'node22.13.0-linux-x64-esm' as const,
    require: ['keep_ids'] as ['keep_ids'],
    importer: '.',
  };
  const unavailable = await writeDecision(token, 'key1', { choose }, async () => proof);
  expect(unavailable.receipt.action).toBe('review');
  // A replay after the decision expires still returns the originally issued envelope.
  const originalTime = Date.now;
  try {
    vi.spyOn(Date, 'now').mockReturnValue(originalTime() + 16 * 60000);
    expect(
      await writeDecision(token, 'key1', { choose }, async () => {
        throw Error('Unexpected provider fetch.');
      }),
    ).toEqual(unavailable);
  } finally {
    vi.restoreAllMocks();
  }
  const snapshot = await evidenceFixture(),
    db = getDatabase();
  const release = await db.transaction((tx) => storeSnapshot(tx, snapshot)),
    cell = hash(summarize(snapshot).cell);
  expect((await db.transaction(catalog)).every((x) => !x.cells.length)).toBe(true);
  for (const reviewer of ['fixture-one', 'fixture-two']) {
    await pool.query('INSERT INTO evidence_reviewers VALUES($1)', [reviewer]);
    await pool.query('INSERT INTO evidence_approvals(digest,principal) VALUES($1,$2)', [release, reviewer]);
  }
  await db.transaction((tx) => publishSnapshot(tx, release));
  const summary = await db.transaction((tx) => publicCell(tx, release, cell, false));
  expect(JSON.stringify(summary)).not.toContain('observations');
  await pool.query(
    "INSERT INTO policy_versions(tenant_id,scope,rev,rules,digest,parent_digest,actor) VALUES('77','organization',1,$1,$2,$2,$3)",
    [baseline, 'd'.repeat(64), owner.userId],
  );
  await pool.query("INSERT INTO policy_heads VALUES('77','organization',1)");
  const result = await writeDecision(token, 'key2', { choose }, async () => proof),
    receipt = result.receipt,
    ref = receipt.decision_id;
  expect(receipt.action).toBe('select');
  expect(await readDecision(token, ref)).toEqual(result);
  expect(
    await writeDecision(token, 'key2', { choose }, async () => {
      throw Error('Replayed requests must not fetch a new proof.');
    }),
  ).toEqual(result);
  await expect(
    writeDecision(token, 'key2', { choose: { ...choose, importer: 'other' } }, async () => proof),
  ).rejects.toThrow('IDEMPOTENCY_CONFLICT');
  const stored = (await pool.query('SELECT input,result FROM decision_records WHERE decision=$1', [ref]))
    .rows[0];
  expect(replay(stored.input, stored.result)).toBe(true);
  expect((await pool.query('SELECT 1 FROM meter_choices WHERE decision=$1', [ref])).rowCount).toBe(1);
  const artifact = receipt.candidates.find(
    (c: { artifact_id: string }) => c.artifact_id === receipt.selected_id,
  ).artifact;
  const change = {
    schema: 'dependency.change.v1' as const,
    manager: 'npm-lock-v3' as const,
    kind: 'add' as const,
    before: null,
    name: artifact.name,
    importer: '.',
    after: { artifact, scope: 'dependencies' as const, specifier: artifact.version },
  };
  const bind = { repository_id: '90', pull_request: 42, head_oid: head, importer: '.' };
  await expect(writeDecision(token, 'bind1', { ref, bind }, async () => proof)).rejects.toThrow(
    'ITEM_MISMATCH',
  );
  const bound = await writeDecision(token, 'bind1', { ref, bind }, async () => ({
    ...proof,
    changes: { status: 'complete' as const, issues: [], changes: [change] },
  }));
  expect(bound.check_state).toBe('queued');
  const { browserDecision } = await import('./decisions');
  await expect(browserDecision(other, ref)).rejects.toThrow('INACCESSIBLE');
  const browser = await browserDecision(owner, ref);
  expect(
    (
      await writeDecision(browser.binding, 'browser-bind', { ref, bind }, async () => ({
        ...proof,
        changes: { status: 'complete', issues: [], changes: [change] },
      }))
    ).binding_id,
  ).toBe(bound.binding_id);
  const { startTransfer, sendTransfer, consentScreen, transferStatus } = await import('./run-transfers');
  const { canonicalJson } = await import('../packages/decision-contracts/src/decision');
  const transferId = randomUUID(),
    secret = 'a'.repeat(43);
  vi.stubEnv('TOKPOP_METER_SECRET', 'fixture-key-for-independent-run-preview');
  await pool.query("INSERT INTO meter_source_catalog VALUES('claude',1,'fixture',true)");
  const now = new Date().toISOString(),
    times = [randomUUID(), randomUUID()];
  const events = times.map((span, i) => [
    {
      seq: 1,
      event: 'alias' + i,
      rev: 1,
      supersedes: null,
      kind: 'usage.final',
      attempt: i + 1,
      segment: 1,
      span,
      source: 'claude',
      adapter: 1,
      model: 'fixture',
      basis: 'api',
      rate_key: null,
      duration_ms: null,
      time_bucket_utc: now,
      units: { uncached: 10, read: 0, write_5m: 0, write_1h: 0, output: 2, reasoning_subset: null },
      coverage: 'complete',
      gap_codes: [],
    },
  ]);
  const plan = {
    schema: 'run.transfer.v1',
    timing: 'local_only',
    spans: times.map((span, i) => ({
      span,
      attempt: i + 1,
      segment: 1,
      reason: i ? 'assertion_failed' : 'start',
      decision: ref,
      artifact: receipt.selected_id,
      source: 'claude',
      adapter: 1,
      model: 'fixture',
      basis: 'api',
      started_at: now,
      count: 1,
      digest: hash(canonicalJson(events[i])),
      gaps: [],
    })),
  };
  await startTransfer(token, transferId, secret, plan);
  let read = false;
  await expect(
    sendTransfer(token, transferId, secret, async () => {
      read = true;
      return events;
    }),
  ).rejects.toThrow('NO_CONSENT');
  expect(read).toBe(false);
  await expect(consentScreen('77', transferId, other, true)).rejects.toThrow('INACCESSIBLE');
  await consentScreen('77', transferId, owner, true);
  await expect(sendTransfer(token, transferId, secret, async () => [[], []])).rejects.toThrow(
    'PREVIEW_CHANGED',
  );
  // Keep both span lengths intact. Only the second span's contents differ from the approved plan.
  const changedEvents = structuredClone(events);
  changedEvents[1][0].units.output += 1;
  await expect(sendTransfer(token, transferId, secret, async () => changedEvents)).rejects.toMatchObject({
    status: 409,
    code: 'PREVIEW_CHANGED',
  });
  // This fixture has a fresh database. Also catch orphaned writes without a transfer link.
  const transferEffects = async () =>
    (await pool.query(
      `SELECT run_id,
              (SELECT count(*)::int FROM effort_runs WHERE tenant_id = '77') AS runs,
              (SELECT count(*)::int FROM usage_events WHERE tenant_id = '77') AS events
         FROM meter_transfers WHERE tenant_id = '77' AND id = $1`,
      [transferId],
    )).rows;
  expect(await transferEffects()).toEqual([{ run_id: null, runs: 0, events: 0 }]);
  const sent = await sendTransfer(token, transferId, secret, async () => events);
  expect(sent.state).toBe('sent');
  expect((await pool.query('SELECT * FROM usage_events WHERE run_id=$1', [sent.run])).rowCount).toBe(2);
  expect(
    await sendTransfer(token, transferId, secret, async () => {
      throw Error('Duplicate upload');
    }),
  ).toEqual(sent);
  expect(await transferEffects()).toEqual([{ run_id: sent.run, runs: 1, events: 2 }]);
  await transferStatus(token, transferId, secret, true);
  expect(
    (await pool.query('SELECT revoked_at FROM meter_grants WHERE run_id=$1', [sent.run])).rows[0].revoked_at,
  ).toBeTruthy();
  await privateArchive(async()=>{
    const secondId=randomUUID();
    await startTransfer(token,secondId,secret,plan);
    await consentScreen('77',secondId,owner,true);
    const second=await sendTransfer(token,secondId,secret,async()=>events);
    for(let n=0;n<2;n++) expect(await transferStatus(token,secondId,secret,true)).toEqual({state:'revoked'});
    expect((await pool.query('SELECT 1 FROM effort_runs WHERE run_id=$1',[second.run])).rowCount).toBe(0);
    await pool.query('DELETE FROM transfer_withdrawals');
    const {reconcileErasureRestore}=await import('./erasure'),{sealErasureJournal}=await import('../lib/erasure-journal');
    const watermark=sealErasureJournal();
    await reconcileErasureRestore(watermark, watermark);
    await expect(startTransfer(token,secondId,secret,plan)).rejects.toThrow('CONSENT_WITHDRAWN');
  });
  await db.transaction((tx) => withdrawSnapshot(tx, release));
  expect(await db.transaction((tx) => publicCell(tx, release, cell, false))).toEqual(summary);
  expect((await db.transaction((tx) => publicCell(tx, release, cell, true))).state).toBe('withdrawn');
  await expect(writeDecision(token, 'bind2', { ref, bind }, async () => proof)).rejects.toThrow(
    'STALE_DECISION',
  );
  await revokeLink('77', challenge.id, token);
  await expect(readDecision(token, ref)).rejects.toThrow('UNAUTHENTICATED');
});

it('enforces the anonymous, link and tenant request budgets independently', async () => {
  await migrate(pool);
  const { budget } = await import('./decision-links');
  const db = getDatabase();
  for (const [key, limit] of [
    ['network:fixture', 60],
    ['client:fixture', 120],
    ['tenant:fixture', 1200],
  ] as const) {
    await db.transaction(async (tx) => {
      await budget(tx, key, limit);
      const { hash } = await import('../lib/decision-catalog');
      await tx.query('UPDATE decision_rate_windows SET used=$2 WHERE key=$1', [hash(key), limit]);
    });
    await expect(db.transaction((tx) => budget(tx, key, limit))).rejects.toMatchObject({
      status: 429,
      code: 'REQUEST_LIMIT',
    });
    await db.transaction((tx) => budget(tx, key + '-other', limit));
  }
});

async function enrollPreview() {
  const members = await accounts();
  for (const [key, value] of Object.entries({
    TOKPOP_GITHUB_APP: '1',
    TOKPOP_PREVIEW: '1',
    TOKPOP_APP_ID: '8',
    TOKPOP_APP_ORIGIN: 'https://fixture.invalid',
    TOKPOP_APP_SLUG: 'fixture',
    TOKPOP_APP_CLIENT_ID: 'fixture-client',
  }))
    vi.stubEnv(key, value);
  await createOrganization(members[0], '77');
  await pool.query("INSERT INTO installation_routes VALUES('42','77')");
  await pool.query(
    "INSERT INTO app_installations(tenant_id,installation,app,generation,state) VALUES('77','42','8',1,'active')",
  );
  await pool.query("INSERT INTO installed_repositories VALUES('77','90','42',1,'staging')");
  await pool.query(
    "INSERT INTO memberships(tenant_id,user_id,account_generation,role) VALUES('77',$1,$2,'reviewer')",
    [members[1].userId, members[1].generation],
  );
  for (const u of members)
    await pool.query(
      "INSERT INTO repository_access(tenant_id,user_id,account_generation,repository,installation_generation,access_level,expires_at) VALUES('77',$1,$2,'90',1,'write',now()+interval '1 hour')",
      [u.userId, u.generation],
    );
  return members;
}
it('renews an expired repository grant through a one-use GitHub user authorization for the same active enrollment', async () => {
  const { startInstall, finishInstall } = await import('./github-installations');
  const [owner] = await enrollPreview();
  await pool.query("UPDATE users SET github_id='101' WHERE id=$1", [owner.userId]);
  await pool.query("UPDATE repository_access SET expires_at=now() WHERE user_id=$1", [owner.userId]);
  const begin = async () => new URL(await startInstall(owner, '77', '90', 'staging'));
  const url = await begin();
  expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
  expect(url.searchParams.get('client_id')).toBe('fixture-client');
  expect(url.searchParams.get('redirect_uri')).toBe('https://fixture.invalid/api/v2/installations/callback');
  const verified = vi.fn(async () => ({
    owner: '77', app: '8', installation: '42', repository: '90', githubUser: '101',
  }));
  const state = url.searchParams.get('state')!;
  await expect(finishInstall(owner, state, '43', 'other-install', verified)).rejects.toThrow('INVALID_CALLBACK');
  await expect(finishInstall(owner, state, '', 'other-user', async () => ({
    owner: '77', app: '8', installation: '42', repository: '90', githubUser: '102',
  }))).rejects.toThrow('INSTALLATION_UNVERIFIED');
  expect((await pool.query(
    "SELECT 1 FROM repository_access WHERE user_id=$1 AND expires_at>now()", [owner.userId],
  )).rowCount).toBe(0);
  const retry = (await begin()).searchParams.get('state')!;
  await expect(finishInstall(owner, retry, '', 'renewal-code', verified)).resolves.toMatchObject({
    repository: '90', generation: 1,
  });
  expect(verified).toHaveBeenCalledWith('renewal-code', '42', '90');
  expect((await pool.query(
    "SELECT repository FROM repository_access WHERE user_id=$1 AND expires_at>now()", [owner.userId],
  )).rows).toEqual([{ repository: '90' }]);
  await expect(finishInstall(owner, retry, '', 'renewal-code', verified)).rejects.toThrow('INVALID_CALLBACK');
  const pending = (await begin()).searchParams.get('state')!;
  await pool.query("UPDATE app_installations SET state='suspended' WHERE installation='42'");
  await expect(finishInstall(owner, pending, '', 'later-code', verified)).rejects.toThrow('INSTALLATION_CHANGED');
  expect(verified).toHaveBeenCalledTimes(1);
});
async function queuePreview() {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO github_inbox(tenant_id,delivery,installation,generation,event,normalized) VALUES('77',$1,'42',1,'pull_request',$2)",
    [id, { repository: '90', number: '7' }],
  );
  await pool.query(
    "INSERT INTO github_outbox(tenant_id,delivery,generation,lane) VALUES('77',$1,1,'preview')",
    [id],
  );
}
it('keeps verifier evidence append-only and enforces tenant scope for the application table owner', async () => {
  await enrollPreview();
  const tables = [
    'artifact_observation_history',
    'artifact_observations',
    'repository_previews',
    'repository_setup',
    'review_cases',
    'policy_draft_simulations',
    'meter_rate_catalogs',
  ];
  expect(
    (
      await pool.query(
        'SELECT 1 FROM pg_class WHERE relname=ANY($1::text[]) AND relrowsecurity AND relforcerowsecurity',
        [tables],
      )
    ).rowCount,
  ).toBe(tables.length);
  const role = 'preview_owner_' + randomUUID().replaceAll('-', '');
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    await tx.query('CREATE ROLE ' + role + ' NOSUPERUSER NOBYPASSRLS');
    await tx.query('GRANT CREATE ON SCHEMA public TO ' + role);
    await tx.query('ALTER TABLE artifact_observation_history OWNER TO ' + role);
    await tx.query('SET LOCAL ROLE ' + role);
    await tx.query("SELECT set_config('tokpop.tenant','77',true)");
    await tx.query(
      "INSERT INTO artifact_observation_history(tenant_id,repository,digest,report) VALUES('77','90','fixture','{}')",
    );
    expect((await tx.query('SELECT digest FROM artifact_observation_history')).rows).toEqual([
      { digest: 'fixture' },
    ]);
    expect((await tx.query("UPDATE artifact_observation_history SET report='{}'")).rowCount).toBe(0);
    expect((await tx.query('DELETE FROM artifact_observation_history')).rowCount).toBe(0);
    await tx.query("SELECT set_config('tokpop.tenant','78',true)");
    expect((await tx.query('SELECT 1 FROM artifact_observation_history')).rowCount).toBe(0);
    await expect(
      tx.query(
        "INSERT INTO artifact_observation_history(tenant_id,repository,digest,report) VALUES('77','90','other','{}')",
      ),
    ).rejects.toThrow(/row-level security/);
  } finally {
    await tx.query('ROLLBACK');
    tx.release();
  }
});
it('consumes durable pull previews once and recovers a provider acknowledgement lost after creation', async () => {
  const { previewProvider } = await import('./fixtures/preview-provider');
  const { workPreview } = await import('./repository-preview');
  await enrollPreview();
  await queuePreview();
  const { state, connect } = previewProvider();
  state.ambiguous = true;
  await expect(workPreview('77', '90', connect)).rejects.toThrow('TIMEOUT');
  expect((await pool.query('SELECT * FROM github_outbox')).rowCount).toBe(1);
  expect(await workPreview('77', '90', connect)).toEqual({ state: 'processed', pulls: 1 });
  expect(state.writes).toHaveLength(1);
  expect((await pool.query('SELECT outcome,provider_check FROM repository_previews')).rows[0]).toMatchObject({
    provider_check: '22',
    outcome: { result: 'incomplete' },
  });
  expect((await workPreview('77', '90', connect)).state).toBe('idle');
  state.hidden = true;
  await queuePreview();
  await workPreview('77', '90', connect);
  expect(state.writes).toHaveLength(1);
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM policy_evaluations WHERE state='open'")).rows[0].n,
  ).toBe(1);
  vi.stubEnv('TOKPOP_PREVIEW', '0');
  await expect(workPreview('77', '90', connect)).rejects.toThrow('UNAVAILABLE');
});
it('checks queued decision bindings immediately and rechecks them at expiry', async () => {
  await enrollPreview();
  const { previewProvider } = await import('./fixtures/preview-provider');
  const { workPreview } = await import('./repository-preview');
  const { select } = await import('../packages/resolver/src');
  const { baseline } = await import('../packages/decision-contracts/src/policy');
  const { envelope } = (await import('../packages/decision-contracts/fixtures/v1/decision-vectors.json'))
    .default;
  const { connect, state } = previewProvider();
  const scope = { ...envelope.scope, tenant: '77', repository: '90', installation: '42', target: 'staging' };
  const input = {
    scope,
    decision_id: 'queued-binding',
    issued_at: new Date().toISOString(),
    profiles: [scope.profile],
    policy: baseline,
    entries: [],
    set_complete: false,
    mapped: false,
    context_ready: false,
    context_expires_at: null,
  };
  await pool.query(
    "INSERT INTO decision_records(tenant_id,decision,repository,actor,input,result) VALUES('77',$1,'90',$2,$3,$4)",
    [input.decision_id, scope.actor, input, select(input)],
  );
  await pool.query(
    "INSERT INTO decision_bindings(tenant_id,decision,repository,pr,head_oid,importer,task,state,recheck_at) VALUES('77',$1,'90',7,$2,'.',$3,'queued',now()+interval '1 day')",
    [input.decision_id, state.head, scope.task],
  );
  const bindingState = async () =>
    (await pool.query('SELECT state FROM decision_bindings WHERE decision=$1', [input.decision_id])).rows[0]
      .state;
  expect((await workPreview('77', '90', connect)).state).toBe('processed');
  expect(await bindingState()).toBe('checked');
  expect((await workPreview('77', '90', connect)).state).toBe('idle');
  await pool.query("UPDATE decision_bindings SET recheck_at=now()-interval '1 second' WHERE decision=$1", [
    input.decision_id,
  ]);
  expect((await workPreview('77', '90', connect)).state).toBe('processed');
  expect(await bindingState()).toBe('expired');
  expect((await workPreview('77', '90', connect)).state).toBe('idle');
});
it('restarts denied installations with a fresh state and fences repository inventory by owner, generation and current base', async () => {
  const [owner, reviewer] = await enrollPreview();
  const { startInstall, abandonInstall, finishInstall } = await import('./github-installations');
  const { getSetup, scanSetup, classifySetup } = await import('./repository-setup');
  const { previewProvider } = await import('./fixtures/preview-provider');
  const old = new URL(await startInstall(owner, '77', '90', 'staging')).searchParams.get('state')!;
  await abandonInstall(owner, old);
  const next = new URL(await startInstall(owner, '77', '90', 'staging')).searchParams.get('state')!;
  expect(next).not.toBe(old);
  await expect(finishInstall(owner, old, '42', 'unused')).rejects.toThrow('INVALID_CALLBACK');
  const { repo, state } = previewProvider(),
    connect = async () => ({
      ...repo,
      read: (p: string) => (p.startsWith('/rules/') ? Promise.resolve([]) : repo.read(p)),
    });
  await expect(scanSetup(reviewer, '77', '90', connect)).rejects.toThrow('OWNER_REQUIRED');
  const { digest } = await scanSetup(owner, '77', '90', connect);
  expect((await getSetup(owner, '77', '90')).setup?.observation.rules.bypass).toBe('unknown');
  expect(await classifySetup(owner, '77', '90', { digest, items: {} }, connect)).toMatchObject({
    classified: 0,
  });
  state.base = 'c'.repeat(40);
  await expect(classifySetup(owner, '77', '90', { digest, items: {} }, connect)).rejects.toThrow(
    'BASE_CHANGED',
  );
  await expect(getSetup(owner, '78', '90')).rejects.toThrow('INACCESSIBLE');
});
it('binds an independent exception to one artifact, head, base, policy and evidence and serializes competing dispositions', async () => {
  const [owner, reviewer] = await enrollPreview();
  const { baseline } = await import('../packages/decision-contracts/src/policy');
  const { canonicalJson } = await import('../packages/decision-contracts/src/shared');
  const { hash } = await import('../lib/decision-catalog');
  const { workPreview } = await import('./repository-preview');
  const { reviewAction, reviewAudit, reviewWorkspace } = await import('./review-cases');
  const { previewProvider, enrollmentFixture } = await import('./fixtures/preview-provider');
  const { currentPull, previewDiff } = await import('../lib/preview-github');
  const { state, connect, repo } = previewProvider();
  state.change = true;
  const pull = (await currentPull(repo, enrollmentFixture, 7))!,
    diff = await previewDiff(repo, enrollmentFixture, pull);
  const artifact = diff.changes[0].after!.artifact;
  await pool.query(
    "INSERT INTO policy_versions(tenant_id,scope,rev,rules,digest,parent_digest,actor) VALUES('77','repo/90',1,$1,$2,$2,'editor')",
    [{ ...baseline, allow_exceptions: ['UNMAPPED_TASK'] }, 'a'.repeat(64)],
  );
  await pool.query("INSERT INTO policy_heads VALUES('77','repo/90',1)");
  const { importObservation } = await import('./preview-observations');
  const { activePolicy } = await import('./policy');
  const policy = await getDatabase().transaction((tx) => activePolicy(tx, '77', '90'));
  const observation = {
    schema: 'artifact.observation.v1',
    ...enrollmentFixture,
    policy_digest: policy.digest,
    artifact,
    facts: { integrity: 'pass', mandatory: 'pass', security: 'pass', license: 'MIT' },
    source_reference: 'fixture-verifier',
    observed_at: new Date(Date.now() - 1000).toISOString(),
    expires_at: new Date(Date.now() + 3600000).toISOString(),
  };
  const { app: fixtureApp, ...report } = observation;
  expect(fixtureApp).toBe('8');
  const observationDigest = hash(canonicalJson(report));
  await expect(importObservation(report, '0'.repeat(64))).rejects.toThrow('OBSERVATION_DIGEST_MISMATCH');
  expect((await importObservation(report, observationDigest)).imported).toBe(true);
  expect((await importObservation(report, observationDigest)).imported).toBe(false);
  await queuePreview();
  await workPreview('77', '90', connect);
  const item = (await reviewWorkspace(owner, '77', '90')).eligible[0];
  expect(item.item.reasons).toEqual(['UNMAPPED_TASK']);
  const cmd = {
    op: 'request',
    reason: 'UNMAPPED_TASK',
    item: item.index,
    evaluation: item.evaluation,
    hours: 4,
  };
  const c = await reviewAction(owner, '77', '90', cmd, connect),
    approve = { op: 'approve', reason: 'BOUNDED_EXCEPTION', case: c.id };
  await expect(reviewAction(owner, '77', '90', approve, connect)).rejects.toThrow('SELF_REVIEW');
  state.shared = true;
  await expect(reviewAction(reviewer, '77', '90', approve, connect)).rejects.toThrow(
    'HEAD_CHANGED_OR_SHARED',
  );
  state.shared = false;
  state.head = 'd'.repeat(40);
  await expect(reviewAction(reviewer, '77', '90', approve, connect)).rejects.toThrow(
    'HEAD_CHANGED_OR_SHARED',
  );
  state.head = pull.head;
  await pool.query("UPDATE artifact_observations SET source_reference='other'");
  await expect(reviewAction(reviewer, '77', '90', approve, connect)).rejects.toThrow('EVIDENCE_CHANGED');
  await pool.query("UPDATE artifact_observations SET source_reference='fixture-verifier'");
  const competing = await Promise.allSettled([
    reviewAction(reviewer, '77', '90', approve, connect),
    reviewAction(reviewer, '77', '90', approve, connect),
  ]);
  expect(competing.filter((v) => v.status === 'fulfilled')).toHaveLength(1);
  expect(
    (await reviewAudit(reviewer, '77', '90')).events.filter((r) => r.action === 'review.approved'),
  ).toHaveLength(1);
  await workPreview('77', '90', connect);
  const current = () =>
    pool
      .query(
        "SELECT p.outcome FROM repository_previews p JOIN policy_evaluations v USING(tenant_id,id) WHERE v.state='open'",
      )
      .then((r) => r.rows[0].outcome);
  expect(await current()).toMatchObject({ result: 'allow', reasons: ['SCOPED_EXCEPTION'] });
  await pool.query("UPDATE artifact_observations SET facts=jsonb_set(facts,'{mandatory}','\"fail\"')");
  await queuePreview();
  await workPreview('77', '90', connect);
  expect(await current()).toMatchObject({ result: 'deny', reasons: ['MANDATORY_FAILURE'] });
});
it('isolates approved tariff revisions, handles concurrent repeats, and retains retired provenance', async () => {
  const [owner, other] = await enrollPreview();
  const { workspaceRates } = await import('./meter-rates');
  const c = {
    schema: 'rates.v1',
    revision: 'r1',
    basis: 'customer_estimate',
    tenant: '77',
    currency: 'USD',
    source_reference: 'fixture-contract',
    cards: [
      {
        id: 'card-a',
        source: 'claude',
        adapter: 1,
        model: 'fixture',
        from: '2026-01-01T00:00:00Z',
        until: '2027-01-01T00:00:00Z',
        dimensions: { tier: null, region: null, channel: null, context_band: null },
        per_million: { uncached: '2', read: '0.5', output: '10', write_5m: null, write_1h: null },
      },
    ],
  };
  const approve = { op: 'approve', catalog: c };
  await expect(workspaceRates(other, '77', approve)).rejects.toThrow('RATE_ACCESS_REQUIRED');
  await expect(workspaceRates(owner, '99', approve)).rejects.toThrow('INACCESSIBLE');
  const pair = await Promise.all([
    workspaceRates(owner, '77', approve),
    workspaceRates(owner, '77', approve),
  ]);
  expect(pair[0]).toEqual(pair[1]);
  await expect(
    workspaceRates(owner, '77', { op: 'approve', catalog: { ...c, currency: 'EUR' } }),
  ).rejects.toThrow('RATE_REVISION_CONFLICT');
  await workspaceRates(owner, '77', { op: 'retire', revision: 'r1' });
  await expect(workspaceRates(owner, '77', approve)).rejects.toThrow('RATE_REVISION_CONFLICT');
  expect((await workspaceRates(owner, '77')).catalogs?.[0]).toMatchObject({
    catalog: c,
    retired_at: expect.any(Date),
  });
});

async function stageAdmissionFixture() {
  const [owner, reviewer] = await enrollPreview();
  vi.stubEnv('TOKPOP_ADMISSION', '1');
  const { admissionFixture, oid } = await import('./fixtures/admission-provider');
  const { configureAdmission, workAdmission } = await import('./admission');
  const { baseline } = await import('../packages/decision-contracts/src/policy');
  const { canonicalJson } = await import('../packages/decision-contracts/src/shared');
  const { hash } = await import('../lib/decision-catalog');
  const { previewDiff, currentPull } = await import('../lib/preview-github');
  const { enrollmentFixture: e } = await import('./fixtures/preview-provider');
  const { activePolicy } = await import('./policy');
  const f = admissionFixture(),
    base = f.state.tip,
    denied = f.commit(2, [base], ['denied-parser']),
    allowed = f.commit(3, [base], ['approved-parser']);
  const artifacts = [];
  for (const head of [denied, allowed]) {
    f.pull(7, head);
    const change = await previewDiff(f.repo, e, (await currentPull(f.repo, e, 7))!);
    artifacts.push(change.changes[0].after!.artifact);
  }
  await pool.query(
    "INSERT INTO policy_versions(tenant_id,scope,rev,rules,digest,parent_digest,actor) VALUES('77','repo/90',1,$1,$2,$2,'editor')",
    [
      {
        ...baseline,
        deny_names: ['denied-parser'],
        approvals: [
          {
            repository: '90',
            target: 'staging',
            importer: '.',
            artifact: artifacts[1],
            expires_at: new Date(Date.now() + 3600000).toISOString(),
          },
        ],
      },
      'a'.repeat(64),
    ],
  );
  await pool.query("INSERT INTO policy_heads VALUES('77','repo/90',1)");
  const policy = await getDatabase().transaction((tx) => activePolicy(tx, '77', '90'));
  for (const artifact of artifacts)
    await pool.query(
      "INSERT INTO artifact_observations(tenant_id,repository,artifact_digest,facts,source_reference,expires_at,generation,policy_digest) VALUES('77','90',$1,$2,'verifier',now()+interval '1 hour',1,$3)",
      [
        hash(canonicalJson(artifact)),
        { integrity: 'pass', mandatory: 'pass', security: 'pass', license: 'MIT' },
        policy.digest,
      ],
    );
  f.pull(7, denied);
  const stage = () => configureAdmission(owner, '77', '90', { op: 'stage_admission' }, f.connect);
  const poll = () => workAdmission('77', '90', f.connect);
  const wake = () => pool.query('UPDATE admission_subjects SET due_at=now() WHERE active');
  return { ...f, owner, reviewer, poll, wake, stage, denied, allowed, base, oid, e };
}

it('publishes App-sourced failing and corrected checks, reconciles an unknown write and verifies a current strict rule', async () => {
  const f = await stageAdmissionFixture();
  const { configureAdmission, admissionStatus } = await import('./admission');
  await expect(
    configureAdmission(f.reviewer, '77', '90', { op: 'stage_admission' }, f.connect),
  ).rejects.toThrow('OWNER_REQUIRED');
  await f.stage();
  f.state.loseAck = true;
  await expect(f.poll()).rejects.toThrow('PROVIDER_UNAVAILABLE');
  expect(f.checks.size).toBe(1);
  expect(await f.poll()).toMatchObject({ state: 'idle' });
  await f.wake();
  expect(await f.poll()).toMatchObject({ conclusion: 'failure', result: 'deny' });
  const fail = (await pool.query('SELECT id FROM admission_runs')).rows[0].id;
  f.pull(7, f.allowed);
  await f.wake();
  expect(await f.poll()).toMatchObject({ conclusion: 'success', result: 'allow' });
  const pass = (await pool.query("SELECT id FROM admission_runs WHERE conclusion='success'")).rows[0].id;
  const verify = { op: 'verify_admission', failure: fail, success: pass, blocked: true };
  f.state.app = 99;
  await expect(configureAdmission(f.owner, '77', '90', verify, f.connect)).rejects.toThrow('RULE_UNVERIFIED');
  f.state.app = 8;
  expect(await configureAdmission(f.owner, '77', '90', verify, f.connect)).toMatchObject({
    verified: 'strict',
    bypass: 'unknown',
  });
  expect((await admissionStatus(f.owner, '77', '90')).coverage).toBe('verified');
  const writes = f.state.writes.length;
  await f.wake();
  await f.poll();
  expect(f.state.writes).toHaveLength(writes);
  expect((await pool.query('SELECT 1 FROM admission_runs')).rowCount).toBe(2);
  expect(
    f.state.writes.every(
      (v) => v.name === 'Tokpop / admission' && !['neutral', 'skipped'].includes(String(v.conclusion)),
    ),
  ).toBe(true);
  expect(JSON.stringify(f.state.writes)).not.toContain('denied-parser');
  await pool.query("UPDATE admission_targets SET rule_checked_at=now()-interval '31 minutes'");
  expect((await admissionStatus(f.owner, '77', '90')).coverage).toBe('stale');
  f.state.ruleVisible = false;
  await f.wake();
  expect(await f.poll()).toMatchObject({ conclusion: 'success' });
  expect((await admissionStatus(f.owner, '77', '90')).coverage).toBe('unverified');
  vi.stubEnv('TOKPOP_ADMISSION', '0');
  await expect(f.poll()).rejects.toThrow('UNAVAILABLE');
});

it('blocks a stale base, incompatible shared SHA and unreadable fork and never credits a verified no-op', async () => {
  const f = await stageAdmissionFixture();
  f.pull(7, f.allowed);
  await f.stage();
  const newer = f.commit(4, [f.base], []);
  f.state.tip = newer;
  expect(await f.poll()).toMatchObject({ conclusion: 'failure', issue: 'BASE_NOT_CURRENT' });
  f.state.tip = f.base;
  f.pull(8, f.allowed, 'another-target');
  await f.wake();
  expect(await f.poll()).toMatchObject({ conclusion: 'failure', issue: 'SHARED_HEAD_CONFLICT' });
  f.pulls.delete(8);
  f.state.hidden = f.allowed;
  f.pulls.get(7)!.head.repo.id = 91;
  await f.wake();
  expect(await f.poll()).toMatchObject({ conclusion: 'failure' });
  f.state.hidden = '';
  const noop = f.commit(5, [f.base], []);
  f.pull(7, noop);
  await f.wake();
  expect(await f.poll()).toMatchObject({ result: 'verified_noop', conclusion: 'success' });
  expect(
    (await pool.query('SELECT proof FROM admission_runs WHERE head_oid=$1', [noop])).rows[0].proof.decisions,
  ).toEqual([]);
});

it('checks the combined group tree and each live member, rejects conflicting tuples and ignores a destroyed group on replay', async () => {
  const f = await stageAdmissionFixture();
  const { queueAdmission } = await import('./admission');
  f.pull(7, f.allowed);
  const second = f.commit(4, [f.base], []);
  f.pull(8, second);
  f.state.queue = true;
  await f.stage();
  await f.poll();
  await f.poll();
  const mid = f.commit(5, [f.base, f.allowed], ['approved-parser']);
  const group = async (n: number, names: string[]) => {
    const head = f.commit(n, [mid, second], names),
      ref = 'refs/heads/gh-readonly-queue/staging/pr-8-' + head;
    f.refs.set(ref, head);
    f.state.queueRows = [
      {
        baseCommit: { oid: f.base },
        headCommit: { oid: mid },
        pullRequest: { number: 7, headRefOid: f.allowed, baseRefName: 'staging' },
      },
      {
        baseCommit: { oid: mid },
        headCommit: { oid: head },
        pullRequest: { number: 8, headRefOid: second, baseRefName: 'staging' },
      },
    ];
    const s = { kind: 'group' as const, head, base: f.base, ref };
    await getDatabase().transaction((tx) => queueAdmission(tx, '77', '90', 1, s));
    return s;
  };
  const broken = await group(6, []);
  expect(await f.poll()).toMatchObject({ conclusion: 'failure', issue: 'GROUP_TUPLE_MISMATCH' });
  const good = await group(7, ['approved-parser']);
  expect(await f.poll()).toMatchObject({ conclusion: 'success', result: 'allow' });
  expect(
    (
      await pool.query('SELECT proof FROM admission_runs WHERE head_oid=$1', [good.head])
    ).rows[0].proof.members.map((p: { number: number }) => p.number),
  ).toEqual([7, 8]);
  await getDatabase().transaction(async (tx) => {
    await queueAdmission(tx, '77', '90', 1, broken, true);
    await queueAdmission(tx, '77', '90', 1, broken);
  });
  expect(await f.poll()).toMatchObject({ state: 'idle' });
  const receipts = (await pool.query("SELECT id,head_oid FROM admission_runs WHERE subject->>'kind'='group'"))
    .rows;
  const { configureAdmission } = await import('./admission');
  expect(
    await configureAdmission(
      f.owner,
      '77',
      '90',
      {
        op: 'verify_admission',
        blocked: true,
        failure: receipts.find((r) => r.head_oid === broken.head)!.id,
        success: receipts.find((r) => r.head_oid === good.head)!.id,
      },
      f.connect,
    ),
  ).toMatchObject({ verified: 'queue' });
  f.state.queueRows = [];
  await getDatabase().transaction((tx) => queueAdmission(tx, '77', '90', 1, good));
  expect(await f.poll()).toMatchObject({ conclusion: 'failure', issue: 'GROUP_MEMBERS_UNVERIFIED' });
});

type AdmissionFixture = Awaited<ReturnType<typeof stageAdmissionFixture>>;
async function closeFixturePull(f: AdmissionFixture, number: number, merged: string, commits = [merged]) {
  const mergedAt = (
    await pool.query("SELECT clock_timestamp()+interval '1 millisecond' AS at")
  ).rows[0].at.toISOString();
  Object.assign(f.pulls.get(number)!, {
    state: 'closed',
    merged: true,
    merge_commit_sha: merged,
    merged_at: mergedAt,
  });
  for (const c of commits) f.associated.set(c, [...new Set([...(f.associated.get(c) ?? []), number])]);
}
async function startReconciliation(f: AdmissionFixture) {
  vi.stubEnv('TOKPOP_RECONCILE', '1');
  const { reconcileBranch, reconciliationStatus } = await import('./reconciliation');
  const tick = () => reconcileBranch('77', '90', f.connect, true),
    status = () => reconciliationStatus(f.owner, '77', '90');
  expect(await tick()).toMatchObject({ state: 'current', head: f.base });
  return { tick, status };
}
async function deliverFixture(event: string, body: object, guid: string = randomUUID()) {
  const { sign } = await import('@octokit/webhooks-methods'),
    { receiveGithub } = await import('./github-inbox');
  vi.stubEnv('TOKPOP_APP_WEBHOOK_SECRET', 'fixture-hook');
  const raw = JSON.stringify({
    installation: { id: 42 },
    repository: { id: 90, owner: { id: 77 } },
    ...body,
  });
  return receiveGithub(raw, await sign('fixture-hook', raw), event, guid);
}
it('recovers a missed push and open PR, coalesces a rebase, and deduplicates delayed signed delivery', async () => {
  const f = await stageAdmissionFixture();
  f.pull(7, f.allowed);
  await f.stage();
  expect(await f.poll()).toMatchObject({ conclusion: 'success' });
  const { tick, status } = await startReconciliation(f);
  const intermediate = f.commit(10, [f.base], []),
    landed = f.commit(11, [intermediate], ['approved-parser']);
  await closeFixturePull(f, 7, landed, [intermediate, landed]);
  f.state.tip = landed;
  f.pull(8, f.commit(12, [landed], ['approved-parser']));
  expect(await tick()).toMatchObject({ head: landed });
  const view = await status();
  expect(view).toMatchObject({
    coverage: 'current',
    cursor: { cursor_oid: landed, inventory: { items: [{ name: 'approved-parser' }] } },
    landings: [
      {
        landed_oid: landed,
        before_oid: f.base,
        outcome: 'admitted',
        record: { decisions: [null], admission: expect.any(String) },
      },
    ],
    alerts: [],
  });
  expect((await pool.query('SELECT pr,preview_pending FROM branch_open_heads')).rows).toEqual([
    { pr: 8, preview_pending: true },
  ]);
  const { workPreview } = await import('./repository-preview');
  expect(await workPreview('77', '90', f.connect)).toMatchObject({ pulls: 1 });
  expect(await workPreview('77', '90', f.connect)).toMatchObject({ state: 'idle' });
  const writes = f.checks.size;
  const id = randomUUID(),
    push = { ref: 'refs/heads/staging', before: f.base, after: landed };
  expect(await deliverFixture('push', push, id)).toEqual({ status: 'accepted' });
  expect(await deliverFixture('push', push, id)).toEqual({ status: 'duplicate' });
  await Promise.all([tick(), tick()]);
  await tick();
  expect((await status()).landings).toHaveLength(1);
  expect((await pool.query("SELECT 1 FROM github_outbox WHERE lane='reconcile'")).rowCount).toBe(0);
  expect(f.checks.size).toBe(writes);
  const { reconciliationStatus } = await import('./reconciliation');
  await expect(reconciliationStatus(f.owner, '78', '90')).rejects.toThrow('INACCESSIBLE');
  vi.stubEnv('TOKPOP_RECONCILE', '0');
  await expect(tick()).rejects.toThrow('UNAVAILABLE');
});

it('retains inventory for a direct push, rejects a mismatched squash, and opens a new epoch after a force push', async () => {
  const f = await stageAdmissionFixture();
  f.pull(7, f.allowed);
  await f.stage();
  await f.poll();
  const { tick, status } = await startReconciliation(f);
  const wrong = f.commit(20, [f.base], ['different-parser']);
  await closeFixturePull(f, 7, wrong);
  f.state.tip = wrong;
  await tick();
  expect((await status()).landings[0]).toMatchObject({
    outcome: 'unverified',
    record: { reason: 'NO_MATCHING_ADMISSION', decisions: [] },
  });
  f.state.tip = f.commit(21, [wrong], ['direct-parser']);
  await tick();
  expect(await status()).toMatchObject({
    coverage: 'partial',
    cursor: { inventory: { items: [{ name: 'direct-parser' }] } },
  });
  expect((await status()).alerts.some((a) => a.reason === 'UNVERIFIED_PUSH')).toBe(true);
  f.state.tip = f.commit(25, [], ['replacement']);
  await tick();
  expect(await status()).toMatchObject({
    coverage: 'partial',
    cursor: { epoch: 2, inventory: { items: [{ name: 'replacement' }] } },
    landings: [],
    alerts: [{ reason: 'NON_FAST_FORWARD' }],
  });
  expect((await pool.query('SELECT count(*)::int AS n FROM landed_changes WHERE epoch=1')).rows[0].n).toBe(2);
  const inaccessible = f.commit(26, [f.state.tip], ['replacement']);
  f.state.hidden = inaccessible;
  f.state.tip = inaccessible;
  await tick();
  expect(await status()).toMatchObject({
    cursor: {
      epoch: 3,
      inventory: { issues: ['INCOMPLETE_TREE'], last_complete: { items: [{ name: 'replacement' }] } },
    },
    alerts: [{ reason: 'HISTORY_UNAVAILABLE' }],
  });
  f.state.hidden = '';
  await tick();
  expect(await status()).toMatchObject({
    cursor: { epoch: 3, inventory: { issues: [], items: [{ name: 'replacement' }] } },
    coverage: 'partial',
  });
});

it('resumes a long first-parent walk with a bounded batch and progresses independently of open-PR inventory', async () => {
  const f = await stageAdmissionFixture();
  await f.stage();
  const { tick, status } = await startReconciliation(f);
  for (let i = 30; i < 66; i++) f.state.tip = f.commit(i, [f.state.tip], []);
  f.state.openVisible = false;
  await tick();
  expect(await status()).toMatchObject({ cursor: { cursor_oid: f.base, phase: 'walk' }, landings: [] });
  const first = (await pool.query('SELECT count(*)::int AS n FROM branch_path')).rows[0].n;
  expect(first).toBe(16);
  for (let i = 0; i < 6; i++) await tick();
  const history = await status();
  expect(history).toMatchObject({ cursor: { cursor_oid: f.state.tip, phase: 'idle' } });
  expect(history.alerts.some((a) => a.reason === 'OPEN_HEAD_INVENTORY_UNAVAILABLE')).toBe(true);
  expect(history.landings).toHaveLength(36);
  expect(new Set(history.landings.map((l) => l.landed_oid)).size).toBe(36);
  expect((await pool.query('SELECT 1 FROM branch_path')).rowCount).toBe(0);
  expect((await pool.query('SELECT pr FROM branch_open_heads')).rows).toEqual([{ pr: 7 }]);
});

it('recovers original webhook identities with isolated pagination, deduplication and bounded retries', async () => {
  const f = await stageAdmissionFixture();
  await f.stage();
  const { status } = await startReconciliation(f);
  const { recoverDeliveries } = await import('./delivery-recovery');
  const guids = Array.from({ length: 7 }, () => randomUUID());
  const rows = guids.map((guid, i) => ({
    id: 101 + i,
    guid,
    repository_id: 90,
    installation_id: 42,
    event: 'push',
    delivered_at: new Date().toISOString(),
  }));
  const sent: string[] = [],
    cursors: (string | null)[] = [];
  const api = {
    async list(c: string | null) {
      cursors.push(c);
      return c
        ? { rows: [], next: null }
        : {
            rows: [
              { ...rows[0], repository_id: 99, id: 200 },
              { ...rows[0], installation_id: 99, id: 201 },
              { ...rows[0], event: 'issues', id: 202 },
              { ...rows[0], delivered_at: '2000-01-01T00:00:00Z', id: 203 },
              ...rows,
              rows[0],
            ],
            next: 'next-page',
          };
    },
    async redeliver(id: string) {
      sent.push(id);
    },
  };
  const repair = () => recoverDeliveries('77', '90', async () => api, true);
  expect(await repair()).toMatchObject({ requested: 5 });
  expect(await repair()).toMatchObject({ requested: 2 });
  expect(await repair()).toMatchObject({ state: 'scanned', requested: 0 });
  expect(cursors).toEqual([null, null, 'next-page']);
  expect(sent).toEqual(rows.map((r) => String(r.id)));
  const push = { ref: 'refs/heads/staging', before: f.base, after: f.base };
  await deliverFixture('push', push, guids[0]);
  for (let i = 0; i < 5; i++) {
    await pool.query("UPDATE delivery_repairs SET requested_at=now()-interval '1 hour'");
    await repair();
  }
  const repairs = (await status()).repairs!;
  expect(repairs).toHaveLength(6);
  expect(repairs.every((r) => r.attempts === 3)).toBe(true);
  expect(sent.filter((id) => id === '101')).toHaveLength(1);
  expect(sent.filter((id) => id === '102')).toHaveLength(3);
  await pool.query("UPDATE app_installations SET state='suspended'");
  await expect(repair()).rejects.toThrow('INSTALLATION_INACTIVE');
});

// Use a PostgreSQL timestamp as the origin for both clocks. Each case has its own database.
async function startDeliveryClock() {
  const f = await stageAdmissionFixture();
  await f.stage();
  await startReconciliation(f);
  const { rows } = await pool.query<{ generation: number; checked_at: Date }>(
    `UPDATE branch_cursors
        SET delivery_cursor = NULL, deliveries_checked_at = date_trunc('milliseconds', clock_timestamp())
      WHERE tenant_id = '77' AND repository = '90'
      RETURNING generation, deliveries_checked_at AS checked_at`,
  );
  expect(rows).toHaveLength(1);
  return rows[0];
}

it.each([
  { elapsed: 899_999, scan: false },
  { elapsed: 900_000, scan: true },
  { elapsed: 900_001, scan: true },
])('gates the webhook history scan at $elapsed ms without force', async ({ elapsed, scan }) => {
  const { recoverDeliveries } = await import('./delivery-recovery');
  const { checked_at } = await startDeliveryClock();
  const api = {
    list: vi.fn(async () => ({ rows: [], next: null })),
    redeliver: vi.fn(async () => undefined),
  };
  const clock = vi.spyOn(Date, 'now').mockReturnValue(checked_at.getTime() + elapsed);
  try {
    const result = await recoverDeliveries('77', '90', async () => api);
    expect(result).toEqual(scan ? { state: 'scanned', requested: 0 } : { state: 'idle' });
    expect(api.list).toHaveBeenCalledTimes(scan ? 1 : 0);
    expect(api.redeliver).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it.each([
  { elapsed: 899_999, prior: 1, requests: 0 },
  { elapsed: 900_000, prior: 1, requests: 1 },
  { elapsed: 900_001, prior: 1, requests: 1 },
  { elapsed: 3_600_000, prior: 3, requests: 0 },
])('gates webhook redelivery at $elapsed ms after $prior attempts', async ({ elapsed, prior, requests }) => {
  const { recoverDeliveries } = await import('./delivery-recovery');
  const { generation, checked_at } = await startDeliveryClock();
  const guid = randomUUID();
  await pool.query(
    `INSERT INTO delivery_repairs
       (tenant_id, repository, generation, delivery, provider_id, attempts, requested_at)
     VALUES ('77', '90', $1, $2, '101', $3, $4)`,
    [generation, guid, prior, checked_at],
  );
  const delivery = {
    id: 101,
    guid,
    repository_id: 90,
    installation_id: 42,
    event: 'push',
    delivered_at: checked_at.toISOString(),
  };
  const sent: string[] = [];
  const api = {
    list: vi.fn(async () => ({ rows: [delivery], next: null })),
    async redeliver(id: string) {
      sent.push(id);
    },
  };
  const clock = vi.spyOn(Date, 'now').mockReturnValue(checked_at.getTime() + elapsed);
  try {
    // Force bypasses the scan cooldown only. Every case must reach the provider list.
    const result = await recoverDeliveries('77', '90', async () => api, true);
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ state: 'scanned', requested: requests });
    expect(sent).toEqual(requests ? ['101'] : []);
    const { rows } = await pool.query(
      `SELECT attempts FROM delivery_repairs
        WHERE tenant_id = '77' AND repository = '90' AND generation = $1 AND delivery = $2`,
      [generation, guid],
    );
    expect(rows).toEqual([{ attempts: prior + requests }]);
  } finally {
    clock.mockRestore();
  }
});

it('reconstructs a checked queue chain as one landing and keeps deferred destroy events terminal', async () => {
  const f = await stageAdmissionFixture();
  f.pull(7, f.allowed);
  const other = f.commit(70, [f.base], []);
  f.pull(8, other);
  await f.stage();
  await f.poll();
  await f.poll();
  const { tick, status } = await startReconciliation(f);
  const mid = f.commit(71, [f.base, f.allowed], ['approved-parser']),
    head = f.commit(72, [mid, other], ['approved-parser']);
  const ref = 'refs/heads/gh-readonly-queue/staging/pr-8-' + head;
  f.refs.set(ref, head);
  f.state.queueRows = [
    {
      baseCommit: { oid: f.base },
      headCommit: { oid: mid },
      pullRequest: { number: 7, headRefOid: f.allowed, baseRefName: 'staging' },
    },
    {
      baseCommit: { oid: mid },
      headCommit: { oid: head },
      pullRequest: { number: 8, headRefOid: other, baseRefName: 'staging' },
    },
  ];
  const body = {
    merge_group: { base_ref: 'refs/heads/staging', base_sha: f.base, head_ref: ref, head_sha: head },
  };
  await deliverFixture('merge_group', { action: 'checks_requested', ...body });
  // Open-head recovery may have queued the individual PRs as well.
  for (let i = 0; i < 3; i++) await f.poll();
  expect((await pool.query('SELECT conclusion FROM admission_runs WHERE head_oid=$1', [head])).rows).toEqual([
    { conclusion: 'success' },
  ]);
  await closeFixturePull(f, 7, mid);
  await closeFixturePull(f, 8, head);
  f.state.tip = head;
  await tick();
  await tick();
  expect(await status()).toMatchObject({
    landings: [
      {
        landed_oid: head,
        before_oid: f.base,
        outcome: 'admitted',
        record: {
          prs: [
            { number: 7, head: f.allowed },
            { number: 8, head: other },
          ],
        },
      },
    ],
    alerts: [],
  });
  await deliverFixture('merge_group', { action: 'destroyed', ...body });
  await deliverFixture('merge_group', { action: 'checks_requested', ...body });
  expect(
    (await pool.query('SELECT active FROM admission_subjects WHERE subject_key=$1', ['group/' + head])).rows,
  ).toEqual([{ active: false }]);
});

it('links a squash only to proof preceding the trusted merge time and suppresses ambiguous attribution', async () => {
  const f = await stageAdmissionFixture();
  f.pull(7, f.allowed);
  await f.stage();
  await f.poll();
  const { tick, status } = await startReconciliation(f);
  const squash = f.commit(80, [f.base], ['approved-parser']);
  await closeFixturePull(f, 7, squash);
  f.state.tip = squash;
  await tick();
  expect((await status()).landings[0]).toMatchObject({
    outcome: 'admitted',
    record: { admission: expect.any(String) },
  });
  const p8 = f.commit(81, [squash], ['approved-parser']);
  f.pull(8, p8);
  await tick();
  await f.poll();
  await f.poll();
  const merged = f.commit(82, [squash], ['approved-parser']);
  await closeFixturePull(f, 8, merged);
  f.pulls.get(8)!.merged_at = '2000-01-01T00:00:00Z';
  f.state.tip = merged;
  await tick();
  expect((await status()).landings.find((r) => r.landed_oid === merged)).toMatchObject({
    outcome: 'unverified',
    record: { reason: 'NO_MATCHING_ADMISSION', decisions: [] },
  });
  const ambiguous = f.commit(83, [merged], ['parser']);
  f.pull(9, ambiguous);
  f.pull(10, ambiguous);
  await closeFixturePull(f, 9, ambiguous);
  await closeFixturePull(f, 10, squash, [ambiguous]);
  f.state.tip = ambiguous;
  await tick();
  expect((await status()).landings.find((r) => r.landed_oid === ambiguous)).toMatchObject({
    outcome: 'unverified',
    record: { reason: 'AMBIGUOUS_LINEAGE', decisions: [] },
  });
});

it('wakes staged checks for signed rule changes only within the active installation', async () => {
  const f = await stageAdmissionFixture();
  await f.stage();
  await f.poll();
  const { admissionStatus } = await import('./admission');
  await expect(
    deliverFixture('repository_ruleset', { action: 'edited', repository: null, organization: { id: 78 } }),
  ).rejects.toThrow('UNAVAILABLE');
  expect(
    await deliverFixture('repository_ruleset', {
      action: 'edited',
      repository: null,
      organization: { id: 77 },
    }),
  ).toEqual({ status: 'accepted' });
  expect(await admissionStatus(f.owner, '77', '90')).toMatchObject({ pending: 1, coverage: 'stale' });
  await f.poll();
  expect(await deliverFixture('branch_protection_rule', { action: 'created' })).toEqual({
    status: 'accepted',
  });
  expect(await admissionStatus(f.owner, '77', '90')).toMatchObject({ pending: 1 });
});

it('requires fresh staging after a target change or reinstall and keeps prior history private to its enrollment', async () => {
  const f = await stageAdmissionFixture();
  await f.stage();
  await f.poll();
  const { tick, status } = await startReconciliation(f);
  f.state.tip = f.commit(95, [f.base], ['initial-parser']);
  await tick();
  const { startInstall, finishInstall } = await import('./github-installations');
  const { admissionStatus } = await import('./admission');
  const githubUser = (await pool.query('SELECT github_id FROM users WHERE id=$1', [f.owner.userId])).rows[0]
    .github_id;
  async function reconnect(target: string, installation: string) {
    const url = await startInstall(f.owner, '77', '90', target);
    return finishInstall(
      f.owner,
      new URL(url).searchParams.get('state')!,
      installation,
      'fixture',
      async () => ({ owner: '77', app: '8', installation, repository: '90', githubUser }),
    );
  }
  const original = (await pool.query('SELECT verified_at::text AS verified FROM app_installations')).rows[0]
    .verified;
  await reconnect('staging', '42');
  expect(
    (await pool.query('SELECT verified_at::text AS verified FROM app_installations')).rows[0].verified,
  ).toBe(original);
  expect((await status()).landings).toHaveLength(1);
  await reconnect('new-target', '42');
  await reconnect('staging', '42');
  expect(await admissionStatus(f.owner, '77', '90')).toMatchObject({ staged: false, runs: [] });
  expect(await status()).toMatchObject({ coverage: 'pending', landings: [] });
  await tick();
  expect(await status()).toMatchObject({
    coverage: 'current',
    landings: [],
    cursor: { cursor_oid: f.state.tip },
  });
  expect(await f.poll()).toMatchObject({ state: 'idle' });
  await f.stage();
  await deliverFixture('installation', { action: 'deleted' });
  await reconnect('staging', '43');
  expect(await admissionStatus(f.owner, '77', '90')).toMatchObject({ staged: false, runs: [] });
  expect(await status()).toMatchObject({ coverage: 'pending', landings: [] });
  expect(
    (await pool.query('SELECT enrollment_epoch,generation FROM installed_repositories')).rows[0],
  ).toEqual({ enrollment_epoch: 4, generation: 1 });
});

it('measures a hundred distinct landed choices with the same filters and pagination as the private drilldown', async () => {
  vi.stubEnv('TOKPOP_COVERAGE', '1');
  const f = await stageAdmissionFixture();
  await f.stage();
  await startReconciliation(f);
  const { organizationCoverage, recordReviewTime } = await import('./coverage');
  const { measureLanding } = await import('./coverage-observations');
  const { getDatabase } = await import('./client');
  const { previewDiff, currentPull } = await import('../lib/preview-github');
  const { context } = await import('./tenant-authority');
  f.pull(7, f.allowed);
  await f.poll();
  const change = (await previewDiff(f.repo, f.e, (await currentPull(f.repo, f.e, 7))!)).changes[0];
  const changes = Array.from({ length: 100 }, (_, i) => ({ ...change, name: 'unit-' + i }));
  const run = (await pool.query('SELECT id,proof FROM admission_runs ORDER BY evaluated_at DESC LIMIT 1'))
    .rows[0];
  const choices = changes.map((_, i) => (i < 60 ? 'choice-' + i : null));
  const items = changes.map((_, i) => ({
    result: 'allow',
    reasons: [i < 60 ? 'EXACT_MATCH' : i < 80 ? 'APPROVED_REUSE' : 'SCOPED_EXCEPTION'],
  }));
  await pool.query('UPDATE admission_runs SET proof=$2 WHERE id=$1', [
    run.id,
    { ...run.proof, decisions: choices, items },
  ]);
  await pool.query(`INSERT INTO decision_records(tenant_id,repository,decision,actor,input,result,created_at,client_source)
    SELECT '77','90','choice-'||i,'fixture','{}','{"receipt":{"scope":{"task":"csv.parse@1"},"action":"select"}}',now()-interval '1 hour','linked-client' FROM generate_series(0,59) i`);
  await pool.query(`INSERT INTO coverage_proposals(tenant_id,repository,generation,pr,importer,name,first_seen_at,failed_at,fixed_at)
    SELECT '77','90',1,7,'.','unit-'||i,now()-interval '15 minutes',now()-interval '10 minutes',now()-interval '5 minutes' FROM generate_series(0,59) i`);
  const merged = new Date().toISOString(),
    keys = ['77', '90', 1, 1];
  await getDatabase().transaction(async (tx) => {
    await context(tx, '77');
    for (const [i, rows] of [changes.slice(0, 85), changes.slice(85)].entries()) {
      const measurements = await measureLanding(
        tx,
        f.e,
        1,
        i ? [] : [{ number: 7, time: merged }],
        rows,
        i ? null : run.id,
      );
      await tx.query(
        'INSERT INTO landed_changes(tenant_id,repository,generation,epoch,landed_oid,before_oid,outcome,record) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [
          ...keys,
          f.oid(70 + i),
          f.base,
          i ? 'unverified' : 'admitted',
          { changes: rows, measurements, reason: i ? 'UNVERIFIED_PUSH' : null, issues: [], prs: [] },
        ],
      );
    }
  });
  await recordReviewTime(f.owner, '77', { op: 'baseline', repository: '90', minutes: 16, samples: 20 });
  await recordReviewTime(f.owner, '77', {
    op: 'review',
    repository: '90',
    minutes: 4,
    epoch: 1,
    oid: f.oid(70),
    importer: '.',
    name: 'unit-0',
  });
  const report = await organizationCoverage(f.owner, '77', {});
  expect(report).toMatchObject({
    total: 100,
    admitted: 85,
    earlyPercent: 60,
    admissionPercent: 85,
    counts: { early: 60, review: 20, exception: 5, unmatched: 15 },
    times: { fix_samples: 60, fix_minutes: 5, review_samples: 1, review_minutes: 4 },
    targets: [{ baselineMinutes: 16, sampleCount: 20 }],
  });
  expect(report.changes).toHaveLength(50);
  const next = await organizationCoverage(f.owner, '77', { page: 2 });
  expect(new Set([...report.changes, ...next.changes].map((c) => c.name)).size).toBe(100);
  expect(
    await organizationCoverage(f.owner, '77', {
      task: 'csv.parse@1',
      source: 'linked-client',
      target: 'staging',
      category: 'early',
    }),
  ).toMatchObject({ total: 60, earlyPercent: 100 });
  const past = await organizationCoverage(f.owner, '77', { from: '2002-01-01', to: '2002-01-01' });
  expect(past).toMatchObject({ total: 0, admissionPercent: null, changes: [] });
  await expect(organizationCoverage(f.owner, '77', { repository: '999' })).rejects.toThrow('INACCESSIBLE');
  await expect(
    recordReviewTime(f.reviewer, '77', { op: 'baseline', repository: '90', minutes: 1, samples: 1 }),
  ).rejects.toThrow('OWNER_REQUIRED');
  await pool.query(
    "INSERT INTO branch_alerts(tenant_id,repository,generation,id,reason,before_oid,head_oid,epoch) VALUES ('77','90',1,'gap','HISTORY_UNAVAILABLE',$1,$2,1)",
    [f.base, f.oid(71)],
  );
  expect(await organizationCoverage(f.owner, '77', {})).toMatchObject({
    total: 100,
    earlyPercent: null,
    admissionPercent: null,
    gaps: [{ reason: 'HISTORY_UNAVAILABLE' }],
  });
  await pool.query(
    "INSERT INTO installed_repositories(tenant_id,repository,installation,generation,target) VALUES('77','91','42',1,'other')",
  );
  await pool.query(
    "INSERT INTO repository_access VALUES('77',$1,$2,'91',1,'write',now()+interval '1 hour')",
    [f.owner.userId, f.owner.generation],
  );
  await pool.query(
    "INSERT INTO branch_cursors(tenant_id,repository,generation,target,cursor_oid,inventory) VALUES('77','91',1,'other',$1,$2)",
    [f.base, { issues: [], items: [] }],
  );
  await pool.query(
    "INSERT INTO landed_changes(tenant_id,repository,generation,epoch,landed_oid,before_oid,outcome,record) VALUES('77','91',1,1,$1,$2,'admitted',$3)",
    [f.oid(72), f.base, { changes: [change], issues: [], prs: [] }],
  );
  expect(await organizationCoverage(f.owner, '77', { target: 'other' })).toMatchObject({
    total: 1,
    admissionPercent: 100,
    earlyPercent: null,
    unknownTiming: 1,
    counts: { timing_unknown: 1 },
    changes: [{ repository: '91' }],
  });
  expect(await organizationCoverage(f.reviewer, '77', {})).toMatchObject({ total: 100 });
});

it('records proposal failures and corrections, historical rules, bypass, reversals and no-op operational load', async () => {
  vi.stubEnv('TOKPOP_COVERAGE', '1');
  const f = await stageAdmissionFixture();
  await f.stage();
  await f.poll();
  const { tick } = await startReconciliation(f);
  f.pull(7, f.allowed);
  await f.wake();
  await f.poll();
  expect(
    (await pool.query('SELECT name,first_seen_at,failed_at FROM coverage_proposals ORDER BY name')).rows,
  ).toEqual([
    expect.objectContaining({ name: 'approved-parser', failed_at: null }),
    expect.objectContaining({ name: 'denied-parser', failed_at: expect.any(Date) }),
  ]);
  const squash = f.commit(21, [f.base], ['approved-parser']);
  await closeFixturePull(f, 7, squash);
  f.state.tip = squash;
  await tick();
  const remove = f.commit(22, [squash], []);
  f.state.tip = remove;
  await tick();
  const noop = f.commit(23, [remove], []);
  f.state.tip = noop;
  await tick();
  await tick();
  const { organizationCoverage } = await import('./coverage');
  const report = await organizationCoverage(f.owner, '77', {});
  expect(report).toMatchObject({
    total: 1,
    admitted: 1,
    counts: { review: 1, revert: 1, noop: 1 },
    required: 0,
    gaps: [],
  });
  expect((await pool.query('SELECT count(*)::int AS n FROM coverage_rules')).rows[0].n).toBeGreaterThan(0);
});

async function assertionRunFixture(workflow = false) {
  vi.stubEnv('TOKPOP_RUN_PROOF', '1');
  vi.stubEnv('TOKPOP_RUN_SHARE', '1');
  vi.stubEnv('TOKPOP_METER_SECRET', 'local-fixture-independent-run-credentials');
  const f = await stageAdmissionFixture();
  f.pull(7, f.allowed);
  await f.stage();
  await f.poll();
  const { tick } = await startReconciliation(f);
  const { assertionFixture, assertionDeclaration } = await import('./fixtures/assertion-provider');
  const provider = assertionFixture(f.repo);
  if (workflow) {
    vi.stubEnv('TOKPOP_ASSERTION_ACTIONS', '1');
    provider.state.definition = {
      ...assertionDeclaration,
      kind: 'workflow',
      workflow_id: '31',
      workflow_path: '.github/workflows/application.yml',
      step: 'Run quoted case',
    };
  }
  const { registerAssertion, readRunProof } = await import('./run-assertions');
  const { workRunProof } = await import('./run-proof');
  await expect(
    registerAssertion(f.reviewer, '77', '90', { task: 'csv.parse@1' }, provider.connect),
  ).rejects.toThrow('OWNER_REQUIRED');
  await registerAssertion(f.owner, '77', '90', { task: 'csv.parse@1' }, provider.connect);
  const { recordRunChoice, linkMeterDevice, createRun } = await import('./run-intake');
  const { currentPull, previewDiff } = await import('../lib/preview-github');
  const artifact = (await previewDiff(f.repo, f.e, (await currentPull(f.repo, f.e, 7))!)).changes[0].after!
    .artifact;
  const v = (await import('../packages/decision-contracts/fixtures/v1/decision-vectors.json')).default;
  const choice = {
    ...v.envelope,
    action: 'select',
    selected_id: v.candidates.eligible.artifact_id,
    candidate_set_complete: true,
    reasons: ['MANDATORY_PASS'],
    scope: {
      ...v.envelope.scope,
      tenant: '77',
      repository: '90',
      installation: '42',
      actor: f.owner.userId,
      target: 'staging',
      base_oid: f.base,
      importer: '.',
    },
    issued_at: new Date(Date.now() - 1000).toISOString(),
    expires_at: new Date(Date.now() + 60000).toISOString(),
    candidates: [
      {
        ...v.candidates.eligible,
        artifact,
        evidence: {
          ...v.candidates.eligible.evidence,
          observed_at: new Date(Date.now() - 86400000).toISOString(),
          expires_at: new Date(Date.now() + 86400000).toISOString(),
        },
      },
    ],
  };
  await getDatabase().transaction((tx) => recordRunChoice(tx, choice));
  const device = await linkMeterDevice(f.owner, '77');
  const { source, adapter, model, basis } = (await import('../packages/decision-contracts/fixtures/v1/meter-replay.json')).default.spans[0];
  const input = {
    tenant: '77',
    decision: choice.decision_id,
    source,
    adapter,
    model,
    basis,
    share: true,
  };
  await pool.query(
    "INSERT INTO meter_source_catalog(source,adapter,model,active) VALUES($1,$2,$3,true) ON CONFLICT DO NOTHING",
    [source, adapter, model],
  );
  const run = (await createRun(f.owner, device.token, 'assertion-fixture', input, provider.connect)).run;
  await pool.query(
    "INSERT INTO decision_records(tenant_id,decision,repository,actor,input,result) VALUES('77',$1,'90',$2,'{}',$3)",
    [choice.decision_id, f.owner.userId, { receipt: choice, evidence: [] }],
  );
  await pool.query(
    "INSERT INTO decision_bindings(tenant_id,decision,repository,pr,head_oid,importer,task,state,recheck_at) VALUES('77',$1,'90',7,$2,'.','csv.parse@1','bound',now())",
    [choice.decision_id, f.allowed],
  );
  const view = () => readRunProof(f.owner, '77', '90', run);
  const work = () => workRunProof('77', '90', run, provider.connect);
  const external = (await view()).externalId!;
  return { f, tick, provider, run, choice, work, view, external, input, device };
}
it('verifies only the trusted final artifact and assertion, preserves failed attempts and reports a subsequent reversal', async () => {
  const { f, tick, provider: p, run, choice, work, view, external } = await assertionRunFixture();
  expect(await work()).toMatchObject({ outcome: 'unknown', reason: 'ASSERTION_UNVERIFIED' });
  p.receipt(1, f.allowed, external, 'success', { app: { id: 8 } });
  p.receipt(2, f.denied, external);
  p.receipt(3, f.allowed, 'unrelated-run');
  expect(await work()).toMatchObject({ outcome: 'unknown' });
  p.receipt(4, f.allowed, external, 'neutral');
  expect(await work()).toMatchObject({ outcome: 'unknown' });
  p.receipt(5, f.allowed, external, 'failure');
  expect(await work()).toMatchObject({
    outcome: 'assertion_failed',
    reason: 'ASSERTION_FAILED_CAUSE_UNKNOWN',
  });
  p.receipt(6, f.allowed, external);
  expect(await work()).toMatchObject({ outcome: 'awaiting_merge' });
  p.changedTests.add(f.allowed);
  expect(await work()).toMatchObject({ reason: 'ASSERTION_INPUT_CHANGED' });
  p.changedTests.clear();
  const final = f.commit(31, [f.base], ['approved-parser']);
  await closeFixturePull(f, 7, final);
  f.state.tip = final;
  await tick();
  expect(await work()).toMatchObject({ outcome: 'unknown' });
  p.receipt(7, final, external);
  expect(await work()).toMatchObject({ outcome: 'verified', durability: 'observing' });
  await work();
  expect(await view()).toMatchObject({
    outcome: 'verified',
    delivery: { oid: final, tested: final, check: '7' },
  });
  expect((await view()).checks.map((c) => c.conclusion)).toEqual(['unknown', 'fail', 'pass', 'pass']);
  const reversal = f.commit(32, [final], []);
  f.state.tip = reversal;
  await tick();
  expect(await work()).toMatchObject({ outcome: 'verified', durability: 'reversed' });
  expect(
    (await pool.query('SELECT count(*)::int AS n FROM effort_runs WHERE decision=$1', [choice.decision_id]))
      .rows[0].n,
  ).toBe(1);
  const { revokeRun } = await import('./run-intake');
  await revokeRun(f.owner, '77', run);
  expect(await work()).toMatchObject({ state: 'idle' });
  await expect(view()).rejects.toThrow('INACCESSIBLE');
});
it('attributes an equal-tree queue remap only to the registered workflow, repository, job and expected test', async () => {
  const { f, tick, provider: p, work, view } = await assertionRunFixture(true);
  p.state.workflowHead = f.allowed;
  p.receipt(41, f.allowed, '');
  p.state.step = 'Generic build';
  expect(await work()).toMatchObject({ outcome: 'unknown' });
  // A rerun gets a distinct immutable provider check ID.
  p.state.step = 'Run quoted case';
  p.state.workflowId = 999;
  p.receipt(42, f.allowed, '');
  expect(await work()).toMatchObject({ outcome: 'unknown' });
  p.state.workflowId = 31;
  p.state.workflowRepo = 91;
  p.receipt(43, f.allowed, '');
  expect(await work()).toMatchObject({ outcome: 'unknown' });
  p.checks.clear();
  p.state.workflowRepo = 90;
  p.receipt(44, f.allowed, '');
  expect(await work()).toMatchObject({ outcome: 'awaiting_merge' });
  const other = f.commit(70, [f.base], []);
  f.pull(8, other);
  await f.stage();
  await f.wake();
  await f.poll();
  await f.poll();
  const mid = f.commit(71, [f.base, f.allowed], ['approved-parser']),
    head = f.commit(72, [mid, other], ['approved-parser']),
    ref = 'refs/heads/gh-readonly-queue/staging/pr-8-' + head;
  f.refs.set(ref, head);
  f.state.queueRows = [
    {
      baseCommit: { oid: f.base },
      headCommit: { oid: mid },
      pullRequest: { number: 7, headRefOid: f.allowed, baseRefName: 'staging' },
    },
    {
      baseCommit: { oid: mid },
      headCommit: { oid: head },
      pullRequest: { number: 8, headRefOid: other, baseRefName: 'staging' },
    },
  ];
  await deliverFixture('merge_group', {
    action: 'checks_requested',
    merge_group: { base_ref: 'refs/heads/staging', base_sha: f.base, head_ref: ref, head_sha: head },
  });
  for (let i = 0; i < 3; i++) await f.poll();
  await closeFixturePull(f, 7, mid);
  await closeFixturePull(f, 8, head);
  f.state.tip = head;
  await tick();
  await tick();
  p.aliases.set(head, f.allowed);
  expect(await work()).toMatchObject({ outcome: 'verified' });
  expect(await view()).toMatchObject({ delivery: { oid: head, tested: f.allowed, workflow: '88' } });
});
it('withholds proof for missing permission, intervening history and late results and leaves pre-registration runs unknown', async () => {
  const { f, provider: p, work, view, run, external, input, device } = await assertionRunFixture();
  p.state.permission = false;
  expect(await work()).toMatchObject({ state: 'deferred' });
  expect(await view()).toMatchObject({ outcome: 'unknown' });
  p.state.permission = true;
  await pool.query(
    "INSERT INTO branch_alerts(tenant_id,repository,generation,id,reason,before_oid,head_oid,epoch) VALUES('77','90',1,'fixture-gap','HISTORY_UNAVAILABLE',$1,$1,1)",
    [f.base],
  );
  expect(await work()).toMatchObject({ reason: 'INCOMPLETE_HISTORY' });
  await pool.query("DELETE FROM branch_alerts WHERE id='fixture-gap'");
  p.receipt(11, f.allowed, external);
  await pool.query("UPDATE run_assertions SET anchor_at=now()-interval '15 days' WHERE run_id=$1", [run]);
  expect(await work()).toMatchObject({ outcome: 'no_delivery' });
  await pool.query("DELETE FROM assertion_registrations WHERE repository='90'");
  const { createRun } = await import('./run-intake'),
    { registerAssertion, readRunProof } = await import('./run-assertions');
  const unregistered = await createRun(f.owner, device.token, 'without-verifier', input, p.connect);
  await registerAssertion(f.owner, '77', '90', { task: 'csv.parse@1' }, p.connect);
  expect(await readRunProof(f.owner, '77', '90', unregistered.run)).toMatchObject({
    outcome: 'unknown',
    reason: 'NO_BASELINE_VERIFIER',
  });
  await pool.query("UPDATE app_installations SET state='suspended' WHERE installation='42'");
  await expect(view()).rejects.toThrow();
  await expect(work()).rejects.toThrow('INSTALLATION_INACTIVE');
});

it('keeps the pre-merge required-rule snapshot and keeps transitive work outside the choice denominator', async () => {
  vi.stubEnv('TOKPOP_COVERAGE', '1');
  const f = await stageAdmissionFixture();
  await f.stage();
  await f.poll();
  const fail = (await pool.query("SELECT id FROM admission_runs WHERE conclusion='failure'")).rows[0].id;
  f.pull(7, f.allowed);
  await f.wake();
  await f.poll();
  const pass = (await pool.query("SELECT id FROM admission_runs WHERE conclusion='success'")).rows[0].id;
  const { configureAdmission } = await import('./admission');
  await configureAdmission(
    f.owner,
    '77',
    '90',
    { op: 'verify_admission', failure: fail, success: pass, blocked: true },
    f.connect,
  );
  const { tick } = await startReconciliation(f),
    head = f.commit(27, [f.base], ['approved-parser']);
  await closeFixturePull(f, 7, head);
  f.state.tip = head;
  await tick();
  const { organizationCoverage } = await import('./coverage');
  await getDatabase().transaction(async (tx) => {
    const { context } = await import('./tenant-authority');
    await context(tx, '77');
    await tx.query(
      "UPDATE admission_targets SET rule_checked_at=null,canary_proof=null WHERE repository='90'",
    );
  });
  const change = (
    await pool.query("SELECT record->'changes'->0 AS c FROM landed_changes WHERE landed_oid=$1", [head])
  ).rows[0].c;
  const after = structuredClone(change.after);
  after.artifact.closure_digest = 'b'.repeat(64);
  await pool.query(
    "INSERT INTO landed_changes(tenant_id,repository,generation,epoch,landed_oid,before_oid,outcome,record) VALUES('77','90',1,1,$1,$2,'incomplete',$3)",
    [
      f.oid(28),
      head,
      {
        changes: [{ ...change, kind: 'update', before: change.after, after }],
        issues: ['CLOSURE_CHANGED'],
        inventory_complete: true,
      },
    ],
  );
  const report = await organizationCoverage(f.owner, '77', { repository: '90' });
  expect(report).toMatchObject({
    total: 1,
    required: 1,
    requiredPercent: 100,
    counts: { review: 1, transitive: 1 },
    targets: [{ fresh: false }],
  });
  expect(report.rules.some((r) => r.checked_at === null)).toBe(true);
  expect(await organizationCoverage(f.owner, '77', { category: 'transitive' })).toMatchObject({
    total: 0,
    required: 0,
    requiredPercent: null,
  });
});
it('preserves the proof window across delayed observation and keeps switches and security withdrawals separate', async () => {
  const { f, tick, provider: p, work, view, run, external } = await assertionRunFixture();
  const end = f.commit(45, [f.base], ['approved-parser']);
  await closeFixturePull(f, 7, end);
  f.state.tip = end;
  await tick();
  const ago = (n: number) => new Date(Date.now() - n * 86400000).toISOString(),
    mergeAt = ago(3);
  await pool.query('UPDATE run_assertions SET anchor_at=$2 WHERE run_id=$1', [run, ago(16)]);
  await pool.query('UPDATE decision_bindings SET created_at=$1', [ago(6)]);
  await pool.query(
    "UPDATE coverage_rules SET observed_at=$1::timestamptz-interval '2 minutes',checked_at=$1::timestamptz-interval '2 minutes' WHERE rule IS NOT NULL",
    [mergeAt],
  );
  await pool.query(
    "UPDATE landed_changes SET record=jsonb_set(record,'{merges,0,time}',to_jsonb($2::text)) WHERE landed_oid=$1",
    [end, mergeAt],
  );
  p.receipt(751, end, external, 'success', { completed_at: ago(1) });
  expect(await work()).toMatchObject({ outcome: 'unknown' });
  p.receipt(752, end, external, 'success', { completed_at: ago(3) });
  expect(await work()).toMatchObject({ outcome: 'verified' });
  const archived = await view();
  expect(archived).toMatchObject({ delivery: { check: '752' }, withdrawals: [] });
  const release = (
    await pool.query("SELECT snapshot->'releases'->>0 AS digest FROM run_assertions WHERE run_id=$1", [run])
  ).rows[0].digest;
  await pool.query("INSERT INTO evidence_snapshots VALUES($1,'fixture-cell','{}','fixture',now(),true)", [
    release,
  ]);
  await pool.query('INSERT INTO evidence_releases(digest) VALUES($1)', [release]);
  const { withdrawSnapshot } = await import('../packages/csv-evidence/worker/release.mjs');
  await getDatabase().transaction((tx) => withdrawSnapshot(tx, release, 'security_withdrawal'));
  expect(await view()).toMatchObject({
    outcome: 'verified',
    withdrawals: [{ digest: release, withdrawal_reason: 'security_withdrawal' }],
  });
  await pool.query(
    "UPDATE run_assertions SET delivery=jsonb_set(delivery,'{landed_at}',to_jsonb($2::text)) WHERE run_id=$1",
    [run, ago(31)],
  );
  expect(await work()).toMatchObject({ outcome: 'verified', durability: 'retained_30d' });
  p.state.permission = false;
  await work();
  expect(await view()).toMatchObject({ outcome: 'verified', durability: 'retained_30d' });
  p.state.permission = true;
  await pool.query("UPDATE run_assertions SET outcome='pending',delivery=null WHERE run_id=$1", [run]);
  await pool.query(
    "INSERT INTO run_segments SELECT tenant_id,run_id,2,2,'alternate',jsonb_set(identity,'{name}',to_jsonb('alternative'::text)),decision FROM run_segments WHERE run_id=$1 AND segment=1",
    [run],
  );
  expect(await work()).toMatchObject({ outcome: 'switched' });
});

it('requires a check on the delivered tree when a pull request workflow reports its branch head', async () => {
  const { f, tick, provider, work, view } = await assertionRunFixture(true);
  const final = f.commit(31, [f.base], ['approved-parser']);
  await closeFixturePull(f, 7, final);
  f.state.tip = final;
  await tick();
  provider.state.workflowHead = final;
  provider.receipt(81, final, '', 'success', {}, { run: 101, event: 'pull_request' });
  expect(await work()).toMatchObject({ outcome: 'unknown' });
  expect((await view()).checks).toEqual([]);

  provider.receipt(82, final, '', 'success', {}, { run: 102, event: 'push' });
  expect(await work()).toMatchObject({ outcome: 'verified' });
  expect(await view()).toMatchObject({
    delivery: { tested: final, check: '82' },
    checks: [{ provider_id: '82' }],
  });
});

it('records both workflow attempts and resolves a successful retry on the final commit', async () => {
  const { f, tick, provider, work, view } = await assertionRunFixture(true);
  const final = f.commit(31, [f.base], ['approved-parser']);
  await closeFixturePull(f, 7, final);
  f.state.tip = final;
  await tick();
  provider.state.workflowHead = final;
  const completed_at = new Date().toISOString();
  provider.receipt(91, final, '', 'failure', { completed_at }, { attempt: 1, event: 'push' });
  expect(await work()).toMatchObject({ outcome: 'assertion_failed' });
  provider.receipt(92, final, '', 'success', { completed_at }, { attempt: 2, event: 'push' });
  expect(await work()).toMatchObject({ outcome: 'verified' });
  expect(await view()).toMatchObject({
    delivery: { check: '92', workflow: '88', workflow_attempt: 2 },
    checks: [
      { provider_id: '91', workflow_attempt: 1, conclusion: 'fail' },
      { provider_id: '92', workflow_attempt: 2, conclusion: 'pass' },
    ],
  });
});

it('rechecks a cached workflow delivery before serving it or waiting for its next scheduled scan', async () => {
  const { f, tick, provider, work, view, run } = await assertionRunFixture(true);
  const final = f.commit(31, [f.base], ['approved-parser']);
  await closeFixturePull(f, 7, final);
  f.state.tip = final;
  await tick();
  provider.state.workflowHead = final;
  provider.receipt(93, final, '', 'success', {}, { run: 101, event: 'push' });
  expect(await work()).toMatchObject({ outcome: 'verified' });

  await pool.query(
    "UPDATE run_assertions SET proof_version=1,durability='retained_30d',due_at=now()+interval '30 days' WHERE run_id=$1",
    [run],
  );
  await pool.query('UPDATE assertion_checks SET workflow_attempt=null WHERE run_id=$1', [run]);
  expect(await view()).toMatchObject({
    outcome: 'unknown', reason: 'WORKFLOW_RECHECK_REQUIRED', delivery: null, durability: 'unknown',
    checks: [{ provider_id: '93', conclusion: 'unknown' }],
  });
  const { workRunProof } = await import('./run-proof');
  provider.state.permission = false;
  expect(await workRunProof('77', '90', undefined, provider.connect)).toMatchObject({ state: 'deferred' });
  expect(await view()).toMatchObject({ outcome: 'unknown', delivery: null, durability: 'unknown' });

  provider.state.permission = true;
  expect(await work()).toMatchObject({ outcome: 'verified' });
  expect(await view()).toMatchObject({
    delivery: { check: '93', workflow_attempt: 1 },
    checks: [{ provider_id: '93', conclusion: 'pass', workflow_attempt: 1 }],
  });
});

it('reports a coalesced queue landing on the final UTC date regardless of pull-number order', async () => {
  vi.stubEnv('TOKPOP_COVERAGE', '1');
  const f = await stageAdmissionFixture();
  f.pull(7, f.allowed);
  await f.stage();
  await startReconciliation(f);
  const { organizationCoverage } = await import('./coverage');
  const { currentPull, previewDiff } = await import('../lib/preview-github');
  const change = (await previewDiff(f.repo, f.e, (await currentPull(f.repo, f.e, 7))!)).changes[0];
  const midnight = new Date();
  midnight.setUTCHours(0, 0, 0, 0);
  const before = new Date(Number(midnight) - 1000), after = new Date(Number(midnight) + 1000);
  const merges = [
    { number: 7, head: f.oid(71), merge: f.oid(73), time: before.toISOString() },
    { number: 8, head: f.oid(72), merge: f.oid(74), time: after.toISOString() },
  ];
  for (const [i, members] of [merges, [...merges].reverse()].entries()) {
    await pool.query(
      "INSERT INTO landed_changes(tenant_id,repository,generation,epoch,landed_oid,before_oid,outcome,record,observed_at) VALUES('77','90',1,1,$1,$2,'admitted',$3,$4)",
      [f.oid(80 + i), f.base, { merges: members, changes: [change], issues: [], inventory_complete: true }, after],
    );
  }
  const report = (date: Date) => {
    const day = date.toISOString().slice(0, 10);
    return organizationCoverage(f.owner, '77', { repository: '90', from: day, to: day });
  };
  expect(await report(before)).toMatchObject({ admitted: 0, total: 0, changes: [] });
  const current = await report(after);
  expect(current).toMatchObject({ admitted: 2, total: 2 });
  expect(current.changes.map((c) => new Date(c.event_at).toISOString())).toEqual([
    after.toISOString(),
    after.toISOString(),
  ]);
});

it('uses the final queue merge time for reversals at the 30-day boundary', async () => {
  const { f, tick, provider, work, run, external } = await assertionRunFixture();
  const final = f.commit(31, [f.base], ['approved-parser']);
  await closeFixturePull(f, 7, final);
  f.state.tip = final;
  await tick();
  provider.receipt(81, final, external);
  expect(await work()).toMatchObject({ outcome: 'verified' });

  const deliveredAt = Date.now() - 31 * 86400000;
  const cutoff = deliveredAt + 30 * 86400000;
  await pool.query(
    "UPDATE run_assertions SET delivery=jsonb_set(delivery,'{landed_at}',to_jsonb($2::text)) WHERE run_id=$1",
    [run, new Date(deliveredAt).toISOString()],
  );
  const reversal = f.commit(32, [final], []);
  f.state.tip = reversal;
  await tick();
  const members = [
    { number: 8, head: f.oid(71), merge: f.oid(72), time: new Date(cutoff - 1000).toISOString() },
    { number: 9, head: f.oid(73), merge: reversal, time: new Date(cutoff + 1000).toISOString() },
  ];
  await pool.query(
    "UPDATE landed_changes SET record=jsonb_set(record,'{merges}',$2::jsonb) WHERE landed_oid=$1",
    [reversal, JSON.stringify(members)],
  );
  expect(await work()).toMatchObject({ outcome: 'verified', durability: 'retained_30d' });
  members[1].time = new Date(cutoff).toISOString();
  await pool.query(
    "UPDATE landed_changes SET record=jsonb_set(record,'{merges}',$2::jsonb) WHERE landed_oid=$1",
    [reversal, JSON.stringify(members)],
  );
  expect(await work()).toMatchObject({ outcome: 'verified', durability: 'reversed' });
});

async function billingFixture() {
  const f = await stageAdmissionFixture();
  vi.stubEnv('TOKPOP_BILLING_TEST', '1');
  vi.stubEnv('TOKPOP_BILLING_CHECKOUT', '1');
  vi.stubEnv('TOKPOP_STRIPE_PRO_YEAR', 'price_fixture');
  const now = Math.floor(Date.now() / 1000),
    sessions = new Set<string>();
  const receipt = {
    id: 'in_fixture',
    currency: 'usd' as const,
    status: 'paid' as const,
    paid: 12000,
    refunded: 0,
    disputed: false,
    issued: now,
  };
  const snapshot = {
    subscription: 'sub_fixture',
    customer: 'cus_fixture',
    reservation: '',
    price: 'price_fixture',
    currency: 'usd',
    quantity: 1,
    unit: 12000,
    interval: 'year',
    periodEnd: now + 365 * 86400,
    status: 'active',
    cancelAt: null as number | null,
    ended: null as number | null,
    latest: receipt.id,
    receipts: [receipt],
  };
  const provider: import('../lib/billing').BillingProvider = {
    async customer() {
      return 'cus_fixture';
    },
    async checkout(a) {
      snapshot.reservation = a.reservation;
      sessions.add(a.reservation);
      return { id: 'cs_fixture', status: 'open', url: 'https://checkout.stripe.com/c/pay/fixture' };
    },
    async current() {
      return snapshot;
    },
    async cancel() {
      snapshot.cancelAt = snapshot.periodEnd;
    },
    async chargeCustomer() {
      return 'cus_fixture';
    },
  };
  const api = await import('./billing');
  const checkout = () => api.startCheckout(f.owner, '77', { plan: 'pro', interval: 'year' }, provider);
  return { f, api, provider, receipt, snapshot, sessions, checkout, now };
}
it('serializes test checkout, reconciles duplicate and reordered invoice events, and revises refunds', async () => {
  const { f, api, provider, receipt, snapshot, sessions, checkout, now } = await billingFixture();
  await Promise.all([checkout(), checkout()]);
  expect(sessions.size).toBe(1);
  expect(await api.readBilling(f.owner, '77')).toMatchObject({ state: 'pending', occupied: 0 });
  await expect(f.stage()).rejects.toThrow('ACTIVATION_FROZEN');
  const event = { id: 'evt_one', kind: 'invoice.paid', customer: 'cus_fixture', charge: null };
  await Promise.all([api.enqueueBilling(event), api.enqueueBilling(event)]);
  expect(await api.workBilling(provider)).toBe('reconciled');
  expect(await api.workBilling(provider)).toBe('idle');
  await api.reconcileBilling('77', provider);
  expect(await api.readBilling(f.owner, '77')).toMatchObject({
    state: 'active',
    invoices: [{ paid_minor: 12000 }],
  });
  const next = { ...receipt, id: 'in_renewed', issued: now + 1 };
  snapshot.receipts.push(next);
  snapshot.latest = next.id;
  snapshot.periodEnd += 365 * 86400;
  await api.enqueueBilling({ ...event, id: 'evt_old', kind: 'invoice.payment_failed' });
  await api.workBilling(provider);
  expect(await api.readBilling(f.owner, '77')).toMatchObject({
    state: 'active',
    invoices: [{ invoice_id: next.id }, { invoice_id: receipt.id }],
  });
  next.refunded = 12000;
  next.issued = now - 90 * 86400;
  await api.reconcileBilling('77', provider);
  expect(await api.readBilling(f.owner, '77')).toMatchObject({
    state: 'past_due',
    invoices: [{ refunded_minor: 12000 }, { refunded_minor: 0 }],
  });
  expect(
    Number((await pool.query('SELECT unpaid_since FROM billing_accounts')).rows[0].unpaid_since),
  ).toBeGreaterThanOrEqual(now * 1000);
  expect((await pool.query('SELECT COUNT(*)::int AS n FROM billing_notices')).rows[0].n).toBe(3);
  expect(await api.readBilling(f.reviewer, '77')).not.toHaveProperty('invoices');
  await expect(api.readBilling(f.owner, '78')).rejects.toThrow('INACCESSIBLE');
});
it('locks the last repository slot and continues denied checks through protected cancellation', async () => {
  const { f, api, provider, snapshot, checkout, now } = await billingFixture();
  await checkout();
  await api.reconcileBilling('77', provider);
  const { reserveProtection, releaseProtection } = await import('./billing-protection');
  const { context } = await import('./tenant-authority');
  const reserve = (repository: string) =>
    getDatabase().transaction(async (tx) => {
      await context(tx, '77');
      await reserveProtection(tx, { ...f.e, repository });
    });
  const races = await Promise.allSettled([reserve('90'), reserve('91')]);
  expect(races.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const winner = (await pool.query('SELECT repository FROM protected_slots')).rows[0].repository;
  if (winner === '91') await pool.query("UPDATE protected_slots SET repository='90' WHERE repository='91'");
  await reserve('90');
  f.pull(7, f.denied);
  await f.stage();
  await f.poll();
  await expect(api.cancelBilling(f.owner, '77', [], provider)).rejects.toThrow('CONFIRM_RETAINED_TARGETS');
  expect(await api.cancelBilling(f.owner, '77', ['90'], provider)).toMatchObject({ state: 'canceling' });
  await expect(reserve('91')).rejects.toThrow('ACTIVATION_FROZEN');
  snapshot.status = 'canceled';
  snapshot.ended = now - 5 * 86400;
  await api.reconcileBilling('77', provider);
  await f.wake();
  await f.poll();
  expect(await api.readBilling(f.owner, '77')).toMatchObject({ state: 'safety', occupied: 1 });
  expect(
    (await pool.query('SELECT conclusion FROM admission_runs ORDER BY evaluated_at DESC LIMIT 1')).rows[0]
      .conclusion,
  ).toBe('failure');
  await expect(releaseProtection(f.owner, '77', '90', f.connect)).rejects.toThrow();
  snapshot.ended = now - 31 * 86400;
  await api.reconcileBilling('77', provider);
  f.pull(7, f.allowed);
  await f.wake();
  await f.poll();
  expect(
    (
      await pool.query(
        "SELECT conclusion,proof->>'issue' AS issue FROM admission_runs ORDER BY evaluated_at DESC LIMIT 1",
      )
    ).rows[0],
  ).toMatchObject({ conclusion: 'failure', issue: 'SERVICE_ENDED' });
  const removed = async () => ({
    ...f.repo,
    read: async (path: string) =>
      path.startsWith('/branches/') ? { name: f.e.target, protected: false } : [],
  });
  expect(await releaseProtection(f.owner, '77', '90', removed)).toEqual({ released: true });
  expect(await api.readBilling(f.owner, '77')).toMatchObject({ occupied: 0 });
  await f.wake();
  expect(await f.poll()).toMatchObject({ state: 'released' });
});

async function privateArchive<T>(fn: () => Promise<T>) {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    path = await import('node:path');
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tokpop-erasure-')));
  vi.stubEnv('TOKPOP_PRIVACY_OPS', '1');
  vi.stubEnv('TOKPOP_ERASURE_DIRECTORY', directory);
  vi.stubEnv('TOKPOP_ERASURE_JOURNAL_KEY', 'local-fixture-only-erasure-journal-32');
  try {
    return await fn();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
it('invalidates an export on removal, fences a rejoined membership and retains organization audit', async () => {
  const [owner, reviewer] = await enrollPreview();
  await privateArchive(async () => {
    const { privacyOperation } = await import('./privacy-operations'),
      { sealErasureJournal } = await import('../lib/erasure-journal');
    const { reconcileErasureRestore } = await import('./erasure');
    const grant = await privacyOperation(reviewer, '77', { op: 'export' });
    expect(
      await privacyOperation(reviewer, '77', { op: 'download', token: grant.token, category: 'runs' }),
    ).toMatchObject({ rows: [] });
    await expect(
      privacyOperation(reviewer, '77', { op: 'download', token: grant.token, category: 'invoices' }),
    ).rejects.toThrow('EXPORT_SCOPE');
    const old = (
      await pool.query('SELECT membership_epoch FROM memberships WHERE tenant_id=$1 AND user_id=$2', [
        '77',
        reviewer.userId,
      ])
    ).rows[0];
    await privacyOperation(owner, '77', {
      op: 'remove_member',
      user: reviewer.userId,
      membership: old.membership_epoch,
    });
    await pool.query(
      "INSERT INTO memberships(tenant_id,user_id,account_generation,role) VALUES('77',$1,$2,'reviewer')",
      [reviewer.userId, reviewer.generation],
    );
    const manifest = sealErasureJournal();
    await reconcileErasureRestore(manifest, manifest);
    await reconcileErasureRestore(manifest, manifest);
    await expect(
      privacyOperation(reviewer, '77', { op: 'download', token: grant.token, category: 'runs' }),
    ).rejects.toThrow('INACCESSIBLE');
    expect(
      (
        await pool.query("SELECT count(*)::int AS n FROM memberships WHERE tenant_id='77' AND user_id=$1", [
          reviewer.userId,
        ])
      ).rows[0].n,
    ).toBe(1);
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE action='membership.removed'"))
        .rows[0].n,
    ).toBe(1);
  });
});
it('closes access immediately, purges tenant content on schedule and preserves separate finance receipts', async () => {
  const { f, api, provider, checkout } = await billingFixture();
  await checkout();
  await api.reconcileBilling('77', provider);
  await privateArchive(async () => {
    const { privacyOperation } = await import('./privacy-operations'),
      { purgeDue } = await import('./erasure');
    await privacyOperation(f.owner, '77', { op: 'close', confirm: 'close_workspace' });
    await expect(f.stage()).rejects.toThrow('INACCESSIBLE');
    await expect(checkout()).rejects.toThrow('WORKSPACE_CLOSED');
    expect(await api.cancelBilling(f.owner, '77', [], provider)).toMatchObject({ state: 'canceling' });
    await pool.query("UPDATE tenant_closures SET closed_at=now()-interval '31 days'");
    expect(await purgeDue('77')).toBe('purged');
    expect((await pool.query('SELECT count(*)::int AS n FROM installed_repositories')).rows[0].n).toBe(0);
    expect(await api.readBilling(f.owner, '77')).toMatchObject({ invoices: [{ paid_minor: 12000 }] });
    await expect(privacyOperation(f.owner, '77', { op: 'export' })).rejects.toThrow('INACCESSIBLE');
  });
});
it('withdraws a shared run, rejects registration replay and reapplies the withdrawal to a stale restore', async () => {
  const { f, run, input, device, provider } = await assertionRunFixture();
  await privateArchive(async () => {
    const { revokeRun, createRun } = await import('./run-intake'),
      { sealErasureJournal } = await import('../lib/erasure-journal');
    const { reconcileErasureRestore } = await import('./erasure');
    const row = (await pool.query('SELECT to_jsonb(r) AS value FROM effort_runs r WHERE run_id=$1', [run]))
      .rows[0].value;
    await revokeRun(f.owner, '77', run);
    await expect(
      createRun(f.owner, device.token, 'assertion-fixture', input, provider.connect),
    ).rejects.toThrow('RUN_WITHDRAWN');
    await pool.query('DELETE FROM run_withdrawals');
    await pool.query('INSERT INTO effort_runs SELECT * FROM jsonb_populate_record(null::effort_runs,$1)', [
      row,
    ]);
    const watermark=sealErasureJournal();
    await reconcileErasureRestore(watermark, watermark);
    expect(
      (await pool.query('SELECT count(*)::int AS n FROM effort_runs WHERE run_id=$1', [run])).rows[0].n,
    ).toBe(0);
    expect((await pool.query('SELECT count(*)::int AS n FROM run_withdrawals')).rows[0].n).toBe(1);
  });
});

it('balances signed provider and CI statements, fences corrections and withholds shared or withdrawn scope', async () => {
  const { f, run, provider, input, device } = await assertionRunFixture();
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { importCharges, runCharges } = await import('./charges');
  const { canonicalJson } = await import('../packages/decision-contracts/src/shared');
  const { digest } = await import('../lib/charge-import');
  const { context } = await import('./tenant-authority');
  vi.stubEnv('TOKPOP_PRICE_IMPORT', '1');
  vi.stubEnv('TOKPOP_FINANCE_DATA_KEY', 'private-fixture-data-key-32-characters');
  const signer = (purpose: string) => {
    const key = generateKeyPairSync('ed25519');
    vi.stubEnv(
      'TOKPOP_FINANCE_' + purpose + '_PUBLIC_KEY',
      key.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    );
    return (payload: unknown) => ({
      payload,
      signature: sign(null, Buffer.from(canonicalJson(payload)), key.privateKey).toString('base64url'),
    });
  };
  const seal = signer('STATEMENT'),
    attest = signer('BINDING');
  await pool.query(
    "INSERT INTO billing_accounts(tenant_id,plan,interval,price_id,state,period_end) VALUES('77','team','month','price_fixture','active',now()+interval '30 days')",
  );
  const scope = { kind: 'exclusive_bucket', ref: 'opaque_scope' },
    now = Date.now();
  const entity = {
    tenant: '77',
    provider: 'organization_cost',
    account: 'opaque_account',
    from: new Date(now - 86400000).toISOString(),
    until: new Date(now).toISOString(),
  };
  const lines = [
    { id: 'first', component: 'model', amount: '0.66', scope, credit_for: null },
    { id: 'other', component: 'model', amount: '0.20', scope: null, credit_for: null },
    { id: 'tax', component: 'tax', amount: '0.04', scope: null, credit_for: null },
  ];
  const s = {
    schema: 'charge-window.v1',
    ...entity,
    currency: 'USD',
    revision: 1,
    previous: null,
    basis: 'net',
    final: true,
    total: '0.90',
    pages: [{ cursor: null, next: null, lines }],
  };
  const b = {
    schema: 'charge-binding.v1',
    ...entity,
    scope,
    run,
    attempt: null,
    component: 'model',
    entire_component: true,
    evidence: 'a'.repeat(64),
  };
  const ingest = (op: 'statement' | 'binding' | 'report', body: unknown) =>
    importCharges(f.owner, '77', op, body);
  await expect(ingest('statement', attest(s))).rejects.toThrow('IMPORT_SIGNATURE');
  const id = (await ingest('statement', seal(s))).window;
  expect(await ingest('statement', seal(s))).toMatchObject({ duplicate: true });
  expect(await ingest('report', id)).toMatchObject({
    total: '0.9',
    matched: '0',
    unassigned: '0.86',
    excluded: '0.04',
  });
  await ingest('binding', attest(b));
  expect(await ingest('report', id)).toMatchObject({ matched: '0.66', unassigned: '0.2', excluded: '0.04' });
  const corrected = {
    ...s,
    revision: 2,
    previous: digest(s),
    total: '0.86',
    pages: [
      {
        cursor: null,
        next: null,
        lines: [...lines, { ...lines[0], id: 'adjust', amount: '-0.04', credit_for: 'first' }],
      },
    ],
  };
  await ingest('statement', seal(corrected));
  await ingest('statement', seal(s));
  expect(await ingest('report', id)).toMatchObject({ revision: 2, matched: '0.62' });
  const ci = {
    ...s,
    provider: 'dedicated_ci',
    total: '0.06',
    pages: [
      {
        cursor: null,
        next: null,
        lines: [
          {
            id: 'job1',
            component: 'dedicated_ci',
            amount: '0.06',
            scope: { kind: 'ci_job', ref: 'job1' },
            credit_for: null,
          },
        ],
      },
    ],
  };
  const ciWindow = (await ingest('statement', seal(ci))).window;
  await ingest(
    'binding',
    attest({
      ...b,
      provider: 'dedicated_ci',
      scope: { kind: 'ci_job', ref: 'job1' },
      component: 'dedicated_ci',
    }),
  );
  expect(await ingest('report', ciWindow)).toMatchObject({ matched: '0.06', unassigned: '0' });
  const get = () =>
    getDatabase().transaction(async (tx) => {
      await context(tx, '77');
      return runCharges(tx, '77', run);
    });
  expect((await get()).amounts.some((a) => a.component === 'dedicated_ci' && a.amount === '0.06')).toBe(true);
  const later = {
    ...s,
    from: s.until,
    until: new Date(Date.parse(s.until) + 86400000).toISOString(),
    total: '-0.02',
    pages: [
      {
        cursor: null,
        next: null,
        lines: [{ ...lines[0], id: 'later-credit', amount: '-0.02', credit_for: 'first' }],
      },
    ],
  };
  const lateId = (await ingest('statement', seal(later))).window;
  expect(await ingest('report', lateId)).toMatchObject({ total: '-0.02', matched: '-0.02', unassigned: '0' });
  expect((await get()).amounts.some((a) => a.amount === '-0.02' && a.attempt === b.attempt)).toBe(true);
  await expect(
    ingest(
      'statement',
      seal({
        ...later,
        revision: 2,
        previous: digest(later),
        pages: [{ cursor: null, next: null, lines: [{ ...later.pages[0].lines[0], credit_for: 'missing' }] }],
      }),
    ),
  ).rejects.toThrow('CREDIT_SOURCE_UNVERIFIED');
  const { createRun, revokeRun } = await import('./run-intake');
  const second = (await createRun(f.owner, device.token, 'overlapping', input, provider.connect)).run;
  await ingest('binding', attest({ ...b, run: second, from: new Date(now - 1000).toISOString() }));
  expect(await ingest('report', id)).toMatchObject({ matched: '0', unassigned: '0.82' });
  await revokeRun(f.owner, '77', second);
  expect(await ingest('report', id)).toMatchObject({ matched: '0' });
  await expect(importCharges(f.reviewer, '77', 'report', id)).rejects.toThrow('BILLING_ACCESS_REQUIRED');
  vi.stubEnv('TOKPOP_FINANCE_BINDING_PUBLIC_KEY', process.env.TOKPOP_FINANCE_STATEMENT_PUBLIC_KEY);
  await expect(ingest('binding', seal(b))).rejects.toThrow('INDEPENDENT_BINDING_KEY_REQUIRED');
});

it('separates receipt proof, effort and cost permissions and clears them on revocation or access loss', async () => {
  const { f, run } = await assertionRunFixture(true);
  vi.stubEnv('TOKPOP_RUN_RECEIPTS', '1');
  const { readReceipt } = await import('./run-receipts'),
    { costOverview } = await import('./cost-views'),
    { changeCostAccess } = await import('./receipt-access');
  expect(await costOverview(f.owner, '77')).toMatchObject({ team: false, runs: [{ id: run }] });
  expect(await readReceipt(f.owner, '77', run)).toMatchObject({
    view: 'receipt',
    own: true,
    coverage: 'unknown',
    costs: null,
  });
  const proof = await readReceipt(f.reviewer, '77', run);
  expect(proof.view).toBe('proof');
  expect(proof).not.toHaveProperty('usage');
  expect(proof).not.toHaveProperty('costs');
  await expect(
    changeCostAccess(f.reviewer, '77', { op: 'grant', repository: '90', user: f.reviewer.userId }),
  ).rejects.toThrow('OWNER_REQUIRED');
  const cmd = { repository: '90', user: f.reviewer.userId };
  await changeCostAccess(f.owner, '77', { op: 'grant', ...cmd });
  expect(await readReceipt(f.reviewer, '77', run)).toMatchObject({
    view: 'receipt',
    own: false,
    costs: { matched: [] },
  });
  await pool.query("UPDATE run_assertions SET proof_version=1,outcome='verified' WHERE run_id=$1", [run]);
  expect(await readReceipt(f.owner, '77', run)).toMatchObject({
    outcome: 'unknown',
    reason: 'WORKFLOW_RECHECK_REQUIRED',
  });
  await changeCostAccess(f.owner, '77', { op: 'revoke', ...cmd });
  expect((await readReceipt(f.reviewer, '77', run)).view).toBe('proof');
  await expect(readReceipt(f.reviewer, '78', run)).rejects.toThrow('INACCESSIBLE');
  await pool.query("UPDATE effort_runs SET started_at=now()-interval '15 days' WHERE run_id=$1", [run]);
  await expect(readReceipt(f.owner, '77', run)).rejects.toThrow('INACCESSIBLE');
  await pool.query(
    "INSERT INTO billing_accounts(tenant_id,plan,interval,price_id,state,period_end) VALUES('77','pro','year','price_fixture','active',now()+interval '30 days')",
  );
  expect((await readReceipt(f.owner, '77', run)).view).toBe('receipt');
  await pool.query("UPDATE effort_runs SET expires_at=now()-interval '1 second' WHERE run_id=$1", [run]);
  await expect(readReceipt(f.owner, '77', run)).rejects.toThrow('INACCESSIBLE');
  expect((await costOverview(f.owner, '77')).runs).toHaveLength(0);
});
it('locks prospective comparison windows before enrollment and suppresses sparse, erased and unauthorized results', async () => {
  const { f, choice, input, device, provider } = await assertionRunFixture();
  vi.stubEnv('TOKPOP_RUN_RECEIPTS', '1');
  vi.stubEnv('TOKPOP_COST_COHORTS', '1');
  const { createRun } = await import('./run-intake'),
    { changeCostAccess } = await import('./receipt-access');
  const { costOverview, registerCohort, readCohort } = await import('./cost-views'),
    { digest } = await import('../lib/charge-import');
  await changeCostAccess(f.owner, '77', { op: 'grant', user: f.owner.userId, repository: '90' });
  const cmd = {
    op: 'register' as const,
    repository: '90',
    start: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
    definition: {
      task: choice.scope.task,
      runtime: choice.scope.profile,
      source: input.source as 'claude',
      adapter: input.adapter,
      model: input.model,
      billing_basis: input.basis as 'api',
      complexity: 'small' as const,
      currency: 'USD',
      basis: 'matched_net' as const,
      components: ['model' as const],
      constraints_digest: choice.scope.constraints_digest,
      artifacts: [digest(choice.candidates[0].artifact), digest('another')],
    },
  };
  await expect(registerCohort(f.owner, '77', cmd)).rejects.toThrow('TEAM_COHORT_REQUIRED');
  await pool.query(
    "INSERT INTO billing_accounts(tenant_id,plan,interval,price_id,state,period_end) VALUES('77','team','month','price_fixture','active',now()+interval '30 days')",
  );
  const { cohort } = await registerCohort(f.owner, '77', cmd);
  expect(await registerCohort(f.owner, '77', cmd)).toEqual({ cohort });
  await expect(
    registerCohort(f.owner, '77', { ...cmd, definition: { ...cmd.definition, currency: 'EUR' } }),
  ).rejects.toThrow('FIXED_WINDOW_REQUIRED');
  expect(await readCohort(f.owner, '77', cohort)).toMatchObject({
    status: 'withheld',
    reason: 'WAITING_FOR_14_DAY_OUTCOMES',
  });
  expect((await costOverview(f.owner, '77')).windows[0].id).toBe(cohort);
  await expect(readCohort(f.reviewer, '77', cohort)).rejects.toThrow('INACCESSIBLE');
  await pool.query(
    "UPDATE cost_cohorts SET registered_at=now()-interval '2 days',starts_at=now()-interval '1 day',ends_at=now()+interval '13 days'",
  );
  const r = await createRun(f.owner, device.token, 'new-cohort-start', input, provider.connect);
  await createRun(f.owner, device.token, 'new-cohort-start', input, provider.connect);
  expect((await pool.query('SELECT enrolled FROM cost_cohorts')).rows[0].enrolled).toBe(1);
  await pool.query("UPDATE cost_cohorts SET ends_at=now()-interval '15 days'");
  expect(await readCohort(f.owner, '77', cohort)).toMatchObject({ reason: 'MINIMUM_TEN_STARTS_PER_OPTION' });
  await pool.query('DELETE FROM effort_runs WHERE run_id=$1', [r.run]);
  expect(await readCohort(f.owner, '77', cohort)).toMatchObject({
    reason: 'INPUTS_WITHDRAWN_OR_UNAVAILABLE',
  });
});
it('keeps required reviews held through provider throttling and recovers an equivalent failing check under contention', async () => {
  const f = await stageAdmissionFixture();
  await f.stage();
  const { workAdmission } = await import('./admission'),
    { ServiceError } = await import('../lib/staged-api');
  const unavailable = () => Promise.reject(new ServiceError(429, 'FIXTURE_RATE_LIMIT'));
  await expect(workAdmission('77', '90', unavailable)).rejects.toMatchObject({ status: 429 });
  expect(f.checks.size).toBe(0);
  expect(await f.poll()).toMatchObject({ state: 'idle' });
  await f.wake();
  const tick = await Promise.all(Array.from({ length: 8 }, () => f.poll()));
  expect(tick.filter((t) => t.state === 'processed')).toHaveLength(1);
  expect(tick.some((t) => t.conclusion === 'failure')).toBe(true);
  expect(f.checks.size).toBe(1);
  f.pull(7, f.allowed);
  await f.wake();
  expect(await f.poll()).toMatchObject({ conclusion: 'success' });
});

if (['full', 'smoke'].includes(process.env.TOKPOP_PRESSURE_DRILL ?? ''))
  it(
    'runs synthetic metering pressure alongside held and approved repository checks',
    async () => {
      const { f, input, choice } = await assertionRunFixture();
      const { linkMeterDevice, createRun, recordRunChoice } = await import('./run-intake');
      const { pressure } = await import('../ops/drills/meter-pressure');
      const streams: import('../ops/drills/meter-pressure').LoadStream[] = [];
      vi.stubEnv('TOKPOP_RUN_PROOF', '0');
      await createOrganization(f.owner, '78');
      await pool.query("INSERT INTO installation_routes VALUES('43','78')");
      await pool.query(
        "INSERT INTO app_installations(tenant_id,installation,app,generation,state) VALUES('78','43','8',1,'active')",
      );
      await pool.query("INSERT INTO installed_repositories VALUES('78','91','43',1,'staging')");
      await pool.query(
        "INSERT INTO repository_access VALUES('78',$1,$2,'91',1,'write',now()+interval '1 hour')",
        [f.owner.userId, f.owner.generation],
      );
      await getDatabase().transaction((tx) =>
        recordRunChoice(tx, {
          ...choice,
          scope: { ...choice.scope, tenant: '78', repository: '91', installation: '43' },
        }),
      );
      for (const tenant of ['77', '78']) {
        const device = await linkMeterDevice(f.owner, tenant);
        for (let n = 0; n < 30; n++) {
          const lease = await createRun(f.owner, device.token, 'pressure-' + n, { ...input, tenant });
          streams.push({
            tenant,
            device: device.token,
            next: 1,
            lease,
            source: input.source,
            adapter: input.adapter,
            model: input.model,
            basis: input.basis,
          });
        }
      }
      // Alternate tenants each batch. Each stream stays within its real sequence and lease limits.
      const interleaved = streams.slice(0, 30).flatMap((s, n) => [s, streams[n + 30]]);
      const seconds = process.env.TOKPOP_PRESSURE_DRILL === 'full' ? 1800 : 8;
      const result = await pressure(
        interleaved,
        async (n) => {
          const denied = n % 2 === 0;
          f.pull(7, denied ? f.denied : f.allowed);
          await f.wake();
          expect((await f.poll()).conclusion).toBe(denied ? 'failure' : 'success');
        },
        seconds,
      );
      const counts = (
        await pool.query(
          'SELECT tenant_id,count(*)::int n FROM usage_events GROUP BY tenant_id ORDER BY tenant_id',
        )
      ).rows;
      expect(counts.map((r) => r.n)).toEqual([result.events / 2, result.events / 2]);
      expect(Number((await pool.query('SELECT count(*) FROM run_gaps')).rows[0].count)).toBe(0);
    },
    32 * 60 * 1000,
  );

if (process.env.TOKPOP_BROWSER_DRILL === '1')
  it('exercises the private receipt browser at phone width through local authentication, partial and verified proof, export and revocation', async () => {
    const { f, input, choice, device, run, provider, tick, external, work } = await assertionRunFixture();
    const { createRun, acceptBatch } = await import('./run-intake');
    const { receiptBrowser } = await import('../ops/drills/receipt-browser');
    const lease = await createRun(f.owner, device.token, 'assertion-fixture', input, provider.connect);
    const base = (await import('../packages/decision-contracts/fixtures/v1/meter-replay.json')).default
      .batches[0].events[0];
    const event = {
      ...base,
      event: 'browser-fixture',
      seq: 1,
      rev: 1,
      supersedes: null,
      span: lease.span,
      source: input.source,
      model: input.model,
      adapter: input.adapter,
      basis: input.basis,
      time_bucket_utc: choice.issued_at,
      rate_key: null,
    };
    await acceptBatch(
      run,
      { tenant: '77', grant: lease.grant, device: device.token, ticket: lease.ticket, fence: 1 },
      'browser-fixture',
      async () =>
        JSON.stringify({
          schema: 'meter.batch.v1',
          run,
          stream: lease.stream,
          grant_revision: 1,
          batch: 'fixture',
          first: 1,
          last: 1,
          events: [event],
        }),
    );
    await receiptBrowser(f.owner, f.reviewer, run, async () => {
      const final = f.commit(31, [f.base], ['approved-parser']);
      await closeFixturePull(f, 7, final);
      f.state.tip = final;
      await tick();
      provider.receipt(7, final, external);
      expect(await work()).toMatchObject({ outcome: 'verified' });
    });
  }, 90000);

if (process.env.TOKPOP_ADMISSION_DRILL === '1')
  it('measures synthetic admission throughput for sustained heads and a one-minute burst', async () => {
    const f = await stageAdmissionFixture();
    await f.stage();
    await f.poll();
    const { performance } = await import('node:perf_hooks'),
      { setTimeout: delay } = await import('node:timers/promises');
    const { queueAdmission } = await import('./admission'),
      { context } = await import('./tenant-authority');
    let index = 0;
    for (const rate of [5, 20]) {
      const seconds = 60,
        started = performance.now(),
        latency: number[] = [];
      for (let n = 0; n < rate * seconds; n++) {
        const target = started + (n * 1000) / rate;
        await delay(Math.max(0, target - performance.now()));
        const denied = n % 2 === 0,
          head = f.commit(++index + 1000, [f.base], [denied ? 'denied-parser' : 'approved-parser']);
        f.pull(7, head);
        await getDatabase().transaction(async (tx) => {
          await context(tx, '77');
          await queueAdmission(tx, '77', '90', 1, { kind: 'pull', number: 7 });
        });
        expect((await f.poll()).conclusion).toBe(denied ? 'failure' : 'success');
        latency.push(Math.max(0, performance.now() - target));
      }
      const elapsed = (performance.now() - started) / 1000;
      latency.sort((a, b) => a - b);
      console.log(
        JSON.stringify({
          surface: 'loopback admission with provider double',
          rate,
          heads: latency.length,
          elapsedSeconds: Math.round(elapsed * 100) / 100,
          p95Ms: Math.ceil(latency[Math.ceil(latency.length * 0.95) - 1]),
        }),
      );
      expect(elapsed).toBeLessThan(seconds * 1.05);
    }
  }, 190000);

it('keeps held admissions independent during a metering storage outage and recovers one corrected receipt', async () => {
  const { f, run, input, device, provider } = await assertionRunFixture();
  vi.stubEnv('TOKPOP_RUN_RECEIPTS', '1');
  const { createRun, acceptBatch } = await import('./run-intake'),
    { readReceipt } = await import('./run-receipts');
  const lease = await createRun(f.owner, device.token, 'assertion-fixture', input, provider.connect);
  const event = {
    ...(await import('../packages/decision-contracts/fixtures/v1/meter-replay.json')).default.batches[0]
      .events[0],
    event: 'offline-final',
    rev: 1,
    seq: 1,
    supersedes: null,
    span: lease.span,
    attempt: 1,
    segment: 1,
    source: input.source,
    adapter: input.adapter,
    model: input.model,
    basis: input.basis,
    time_bucket_utc: new Date().toISOString(),
    rate_key: null,
  };
  const batch = {
    schema: 'meter.batch.v1',
    run,
    stream: lease.stream,
    batch: 'offline-1',
    first: 1,
    last: 1,
    grant_revision: 1,
    events: [event],
  };
  const auth = { tenant: '77', grant: lease.grant, ticket: lease.ticket, device: device.token, fence: 1 };
  const submit = () => acceptBatch(run, auth, 'offline-1', async () => JSON.stringify(batch));
  const gate = await pool.connect();
  let queued: ReturnType<typeof submit> | undefined;
  try {
    await gate.query('BEGIN');
    await gate.query('LOCK TABLE usage_events IN ACCESS EXCLUSIVE MODE');
    queued = submit();
    const observed = async () =>
      !!(
        await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%usage_events%'",
        )
      ).rowCount;
    for (let i = 0; i < 200 && !(await observed()); i++) await new Promise((r) => setTimeout(r, 10));
    expect(await observed()).toBe(true);
    f.pull(7, f.denied);
    await f.wake();
    expect((await f.poll()).conclusion).toBe('failure');
  } finally {
    await gate.query('ROLLBACK');
    gate.release();
    await queued;
  }
  expect((await submit()).accepted).toEqual([1, 1]);
  const correction = {
    ...event,
    seq: 2,
    rev: 2,
    supersedes: 1,
    units: { ...event.units, output: 0, reasoning_subset: 0 },
  };
  const start = Date.now();
  await acceptBatch(run, auth, 'offline-2', async () =>
    JSON.stringify({ ...batch, batch: 'offline-2', first: 2, last: 2, events: [correction] }),
  );
  expect(await readReceipt(f.owner, '77', run)).toMatchObject({
    view: 'receipt',
    usage: { events: 1, revisions: 2, quantities: { output: { known: '0' } } },
  });
  expect(Date.now() - start).toBeLessThan(60000);
  f.pull(7, f.allowed);
  await f.wake();
  expect((await f.poll()).conclusion).toBe('success');
});

it('preserves a replacement checkout reservation across an uncertain provider response and enforces Free preview capacity', async () => {
  const { f, api, provider, checkout } = await billingFixture();
  const { startInstall, finishInstall } = await import('./github-installations');
  const additional = async () =>
    new URL(await startInstall(f.owner, '77', '91', 'staging')).searchParams.get('state')!;
  const verify = async () => ({
    owner: '77',
    githubUser: 'fixture',
    app: '8',
    installation: '42',
    repository: '91',
  });
  const pending = await additional();
  await expect(finishInstall(f.owner, pending, '42', 'local-code', verify)).rejects.toThrow(
    'PREVIEW_CAPACITY',
  );
  await checkout();
  const first = (await pool.query('SELECT reservation FROM billing_accounts')).rows[0].reservation;
  const tries: string[] = [];
  const unstable = {
    ...provider,
    checkout: async (a: import('../lib/billing').Account) => {
      if (a.session_id) return { id: a.session_id, url: null, status: 'expired' };
      tries.push(a.reservation);
      if (tries.length === 1) throw Error('Synthetic connection interrupted');
      return { id: 'cs_replacement', url: 'https://checkout.stripe.com/c/pay/fixture', status: 'open' };
    },
  };
  const again = () => api.startCheckout(f.owner, '77', { plan: 'pro', interval: 'year' }, unstable);
  await expect(again()).rejects.toThrow('Synthetic connection interrupted');
  expect(await again()).toMatchObject({ state: 'pending' });
  expect(tries[0]).not.toBe(first);
  expect(new Set(tries).size).toBe(1);
  const { requirePaidPolicy } = await import('./billing-protection'),
    { context } = await import('./tenant-authority');
  const policy = (team: boolean) =>
    getDatabase().transaction(async (tx) => {
      await context(tx, '77');
      await requirePaidPolicy(tx, '77', team);
    });
  await expect(policy(true)).rejects.toThrow('POLICY_EXPANSION_FROZEN');
  await pool.query("UPDATE billing_accounts SET state='active',period_end=now()+interval '1 month'");
  await expect(policy(false)).resolves.toBeUndefined();
  await expect(policy(true)).rejects.toThrow('POLICY_EXPANSION_FROZEN');
  await pool.query("UPDATE billing_accounts SET plan='team'");
  await expect(policy(true)).resolves.toBeUndefined();
});

it('defers an unavailable billing event, reconciles the next one and retries the original exactly once', async () => {
  const { api, provider, checkout, f } = await billingFixture();
  await checkout();
  const event = { id: 'evt_a', kind: 'invoice.paid', customer: 'cus_fixture', charge: null };
  await api.enqueueBilling(event);
  await api.enqueueBilling({ ...event, id: 'evt_b' });
  let down = true;
  const flaky = {
    ...provider,
    current: async (...args: Parameters<typeof provider.current>) => {
      if (down) throw Error('fixture temporarily unavailable');
      return provider.current(...args);
    },
  };
  expect(await api.workBilling(flaky)).toBe('deferred');
  expect(await api.readBilling(f.owner, '77')).toMatchObject({ state: 'pending', invoices: [] });
  down = false;
  expect(await api.workBilling(flaky)).toBe('reconciled');
  expect(await api.workBilling(flaky)).toBe('idle');
  const queued = (
    await pool.query(
      "SELECT attempts,processed_at,received_at,retry_at FROM billing_events WHERE event_id='evt_a'",
    )
  ).rows[0];
  expect(queued.attempts).toBe(1);
  expect(queued.processed_at).toBeNull();
  expect(queued.retry_at > queued.received_at).toBe(true);
  await pool.query("UPDATE billing_events SET retry_at=now() WHERE event_id='evt_a'");
  expect(await api.workBilling(flaky)).toBe('reconciled');
  expect(await api.workBilling(flaky)).toBe('idle');
  expect((await api.readBilling(f.owner, '77')).invoices).toHaveLength(1);
});

it('enforces tenant isolation for billing, withdrawals, charges and cohort access under the application role', async () => {
  const [user, other] = await accounts();
  await createOrganization(user, '77');
  await createOrganization(other, '78');
  const tx = await pool.connect(),
    role = 'r_' + randomUUID().replaceAll('-', '');
  const tables = [
    'billing_accounts',
    'billing_notices',
    'billing_receipts',
    'protected_slots',
    'tenant_closures',
    'privacy_exports',
    'run_withdrawals',
    'transfer_withdrawals',
    'charge_adjustments',
    'charge_windows',
    'charge_line_sources',
    'charge_bindings',
    'charge_scope_claims',
    'receipt_cost_grants',
    'cohort_starts',
    'cost_cohorts',
  ];
  try {
    await tx.query('BEGIN');
    const policies = await tx.query(
      "SELECT relname FROM pg_class JOIN pg_namespace n ON n.oid=relnamespace WHERE n.nspname='public' AND relname=ANY($1::text[]) AND relrowsecurity AND relforcerowsecurity",
      [tables],
    );
    expect(policies.rows.map((r) => r.relname).sort()).toEqual([...tables].sort());
    await tx.query(
      "INSERT INTO billing_accounts(tenant_id,plan,interval,price_id) VALUES ('77','pro','month','price_fixture'),('78','team','month','price_fixture')",
    );
    await tx.query('CREATE ROLE ' + role + ' NOSUPERUSER NOBYPASSRLS');
    await tx.query('GRANT SELECT,UPDATE ON billing_accounts TO ' + role);
    await tx.query('SET LOCAL ROLE ' + role);
    expect((await tx.query('SELECT plan FROM billing_accounts')).rows).toEqual([]);
    await tx.query("SELECT set_config('tokpop.tenant','77',true)");
    expect((await tx.query('SELECT plan FROM billing_accounts')).rows).toEqual([{ plan: 'pro' }]);
    expect((await tx.query("UPDATE billing_accounts SET plan='pro' WHERE tenant_id='78'")).rowCount).toBe(0);
    await tx.query("SELECT set_config('tokpop.tenant','78',true)");
    expect((await tx.query('SELECT plan FROM billing_accounts')).rows).toEqual([{ plan: 'team' }]);
  } finally {
    await tx.query('ROLLBACK');
    tx.release();
  }
});

it('requires the owner to release excess targets before a lower-capacity reactivation', async () => {
  const { f, api, checkout } = await billingFixture();
  await checkout();
  await pool.query(
    "UPDATE billing_accounts SET state='ended',ended_at=now(),plan='team' WHERE tenant_id='77'",
  );
  await pool.query(
    "INSERT INTO protected_slots(tenant_id,repository,installation,target,generation) VALUES('77','90','42','staging',1),('77','91','42','staging',1)",
  );
  await expect(checkout()).rejects.toThrow('RELEASE_EXCESS_TARGETS');
  expect(await api.readBilling(f.owner, '77')).toMatchObject({ state: 'safety', plan: 'team', occupied: 2 });
});
