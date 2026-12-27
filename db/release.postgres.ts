import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { closeDatabase, getDatabase } from './client';
import { ensureDb } from './ensure';
import { migrate } from './release/migrate.mjs';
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
  expect(releases.map((release) => release.applied).sort()).toEqual([0, 2]);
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
  expect(result.applied).toBe(layout === 'unrecorded serial' ? 0 : 1);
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
