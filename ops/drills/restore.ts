import { execFileSync } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { closeDatabase, getDatabase } from '../../db/client';
import { migrate } from '../../db/release/migrate.mjs';
import { recordErasure, sealErasureJournal } from '../../lib/erasure-journal';
import { reconcileErasureRestore } from '../../db/erasure';
const url = new URL(process.env.TEST_POSTGRES_URL ?? 'invalid:');
if (
  !['postgres:', 'postgresql:'].includes(url.protocol) ||
  !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
  url.pathname !== '/postgres' ||
  [...url.searchParams.keys()].some((k) => k !== 'host') ||
  (url.searchParams.has('host') && !url.searchParams.get('host')!.startsWith('/'))
)
  throw Error('Use an isolated loopback fixture cluster.');
const admin = new Pool({ connectionString: url.href }),
  suffix = randomUUID().replaceAll('-', '');
const source = 'tokpop_drill_src_' + suffix,
  dest = 'tokpop_drill_restore_' + suffix;
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tokpop-restore-'))),
  archive = join(dir, 'erasure');
mkdirSync(archive, { mode: 0o700 });
process.env.TOKPOP_ERASURE_DIRECTORY = archive;
process.env.TOKPOP_ERASURE_JOURNAL_KEY = randomBytes(32).toString('hex');
const dbUrl = (name: string) => {
  const u = new URL(url);
  u.pathname = '/' + name;
  return u.href;
};
const clients = new Pool({ connectionString: dbUrl(source) });
const bin = (tool: string) =>
  process.env.TEST_POSTGRES_BIN ? join(process.env.TEST_POSTGRES_BIN, tool) : tool;
const env = {
  ...process.env,
  PGHOST: url.searchParams.get('host') ?? url.hostname,
  PGPORT: url.port || '5432',
  PGUSER: decodeURIComponent(url.username),
  PGPASSWORD: decodeURIComponent(url.password),
};
try {
  await admin.query('CREATE DATABASE ' + source + ' TEMPLATE template0');
  await admin.query('CREATE DATABASE ' + dest + ' TEMPLATE template0');
  await migrate(clients);
  await clients.query("INSERT INTO organizations(tenant_id) VALUES('77'),('78')");
  execFileSync(bin('pg_dump'), ['--format=custom', '--file', join(dir, 'fixture.dump'), source], {
    env,
    stdio: 'pipe',
  });
  const seal = sealErasureJournal();
  recordErasure({ kind: 'workspace', tenant: '77' });
  const watermark = sealErasureJournal();
  const start = performance.now();
  execFileSync(
    bin('pg_restore'),
    [
      '--exit-on-error',
      '--single-transaction',
      '--no-owner',
      '--no-acl',
      '--dbname',
      dest,
      join(dir, 'fixture.dump'),
    ],
    { env, stdio: 'pipe' },
  );
  process.env.DATABASE_URL = dbUrl(dest);
  process.env.DATABASE_SSL = 'disable';
  const db = getDatabase().driver(),
    result = await migrate(db);
  if (result.applied !== 0 || result.adopted !== 0) throw Error('Unexpected restored schema.');
  if ((await db.query('SELECT 1 FROM tenant_closures')).rowCount)
    throw Error('Expected pre-withdrawal backup.');
  await reconcileErasureRestore(seal, watermark);
  await reconcileErasureRestore(seal, watermark);
  const rows = (await db.query('SELECT tenant_id FROM tenant_closures ORDER BY tenant_id')).rows;
  if (
    rows.length !== 1 ||
    rows[0].tenant_id !== '77' ||
    (await db.query('SELECT 1 FROM organizations')).rowCount !== 2
  )
    throw Error('Restored privacy or tenant isolation failed.');
  console.log(
    JSON.stringify({
      fixture: 'logical PostgreSQL restore',
      revision: result.revision,
      replayed: 1,
      unaffectedTenants: 1,
      elapsed_ms: Math.round(performance.now() - start),
    }),
  );
} finally {
  await closeDatabase();
  await clients.end();
  for (const name of [dest, source]) await admin.query('DROP DATABASE IF EXISTS ' + name);
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
}
