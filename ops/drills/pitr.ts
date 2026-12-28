import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { migrate } from '../../db/release/migrate.mjs';
import { getDatabase, closeDatabase } from '../../db/client';
import { recordErasure, sealErasureJournal } from '../../lib/erasure-journal';
import { reconcileErasureRestore } from '../../db/erasure';

const root = mkdtempSync(join(realpathSync('/tmp'), 'tokpop-pitr-'));
const location = (n: string) => join(root, n);
const bin = process.env.TEST_POSTGRES_BIN;
if (!bin || !existsSync(join(bin, 'initdb')))
  throw Error('Set TEST_POSTGRES_BIN to the local PostgreSQL binary directory.');
const pg = (name: string, args: string[]) =>
  execFileSync(join(bin, name), args, { stdio: 'pipe', timeout: 90000 });
const socket = location('socket'),
  archive = location('wal'),
  backup = location('backup'),
  vault = location('vault'),
  restoredWal = location('restored-wal');
const primary = location('primary'),
  restored = location('restored'),
  port = '55155',
  key = randomBytes(32);
function start(data: string, writable: boolean) {
  const log = location(writable ? 'primary.log' : 'restored.log');
  if (writable)
    writeFileSync(join(data, 'postgresql.auto.conf'), "archive_command = 'cp %p " + archive + "/%f'\n", {
      flag: 'a',
    });
  const options =
    '-F -p ' +
    port +
    ' -k ' +
    socket +
    " -c listen_addresses='' -c max_connections=20 -c shared_buffers=16MB -c max_wal_senders=3 -c archive_mode=" +
    (writable ? 'on' : 'off');
  try {
    pg('pg_ctl', ['-D', data, '-l', log, '-o', options, '-w', 'start']);
  } catch {
    throw Error(
      'Disposable PostgreSQL startup failed: ' + readFileSync(log, 'utf8').split('\n').slice(-9).join('\n'),
    );
  }
}
function stop(data: string) {
  pg('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
}
function protect(file: string, destination: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  const bytes = Buffer.concat([cipher.update(readFileSync(file)), cipher.final()]);
  writeFileSync(destination, Buffer.concat([iv, cipher.getAuthTag(), bytes]), { flag: 'wx', mode: 0o600 });
}
function recover(file: string, destination: string) {
  const ciphertext = readFileSync(file),
    cipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12));
  cipher.setAuthTag(ciphertext.subarray(12, 28));
  writeFileSync(destination, Buffer.concat([cipher.update(ciphertext.subarray(28)), cipher.final()]), {
    flag: 'wx',
    mode: 0o600,
  });
}
let active: string | undefined, pool: Pool | undefined;
try {
  for (const dir of [socket, archive, backup, vault, restoredWal, restored, location('erasures')])
    mkdirSync(dir, { mode: 0o700 });
  process.env.TOKPOP_ERASURE_DIRECTORY = location('erasures');
  process.env.TOKPOP_ERASURE_JOURNAL_KEY = randomBytes(32).toString('hex');
  pg('initdb', [
    '-D',
    primary,
    '--encoding=UTF8',
    '--locale=C',
    '--auth-local=trust',
    '--auth-host=reject',
    '--username=fixture',
  ]);
  start(primary, true);
  active = primary;
  const url = new URL('postgresql://fixture@localhost:' + port + '/postgres');
  url.searchParams.set('host', socket);
  pool = new Pool({ connectionString: url.href });
  await migrate(pool);
  await pool.query("INSERT INTO organizations(tenant_id) VALUES ('77'),('78')");
  pg('pg_basebackup', [
    '-h',
    socket,
    '-p',
    port,
    '-U',
    'fixture',
    '-D',
    backup,
    '-F',
    't',
    '-X',
    'none',
    '--checkpoint=fast',
  ]);
  await pool.query("INSERT INTO organizations(tenant_id) VALUES('79')");
  await pool.query("SELECT pg_create_restore_point('tokpop_verified_boundary')");
  const journal = sealErasureJournal();
  recordErasure({ kind: 'workspace', tenant: '77' });
  const watermark = sealErasureJournal();
  await pool.query("INSERT INTO organizations(tenant_id) VALUES('80')");
  const segment = (await pool.query('SELECT pg_walfile_name(pg_current_wal_insert_lsn()) AS name')).rows[0]
    .name;
  await pool.query('SELECT pg_switch_wal()');
  for (let i = 0; i < 200 && !existsSync(join(primary, 'pg_wal/archive_status', segment + '.done')); i++)
    await delay(100);
  if (!existsSync(join(primary, 'pg_wal/archive_status', segment + '.done')))
    throw Error('WAL archiving did not complete');
  await pool.end();
  pool = undefined;
  stop(primary);
  active = undefined;
  protect(join(backup, 'base.tar'), join(vault, 'base.enc'));
  const segments = readdirSync(archive).filter((n) => /^[A-F0-9]{24}$/.test(n));
  for (const s of segments) protect(join(archive, s), join(vault, s + '.enc'));
  const startAt = Date.now();
  recover(join(vault, 'base.enc'), location('recovered.tar'));
  execFileSync('tar', ['-xf', location('recovered.tar'), '-C', restored]);
  for (const s of segments) recover(join(vault, s + '.enc'), join(restoredWal, s));
  writeFileSync(join(restored, 'recovery.signal'), '');
  writeFileSync(
    join(restored, 'postgresql.auto.conf'),
    "restore_command = 'cp " +
      restoredWal +
      "/%f %p'\nrecovery_target_name = 'tokpop_verified_boundary'\nrecovery_target_action = 'promote'\n",
    { flag: 'a' },
  );
  start(restored, false);
  active = restored;
  process.env.DATABASE_URL = url.href;
  process.env.DATABASE_SSL = 'disable';
  const db = getDatabase().driver();
  for (
    let i = 0;
    i < 100 && (await db.query('SELECT pg_is_in_recovery() AS recovering')).rows[0].recovering;
    i++
  )
    await delay(100);
  if ((await db.query('SELECT pg_is_in_recovery() AS recovering')).rows[0].recovering)
    throw Error('Target never promoted');
  const tenants = (await db.query('SELECT tenant_id FROM organizations ORDER BY tenant_id')).rows
    .map((r) => r.tenant_id)
    .join(',');
  if (tenants !== '77,78,79') throw Error('The restore did not stop at the requested boundary');
  await reconcileErasureRestore(journal, watermark);
  await reconcileErasureRestore(journal, watermark);
  const closed = (await db.query('SELECT tenant_id FROM tenant_closures')).rows
    .map((r) => r.tenant_id)
    .join(',');
  if (closed !== '77') throw Error('Post-backup withdrawal did not survive recovery');
  const rto = Date.now() - startAt;
  console.log(
    JSON.stringify({
      drill: 'local physical point-in-time recovery',
      encryptedWalSegments: segments.length,
      beforeMarkerPreserved: true,
      laterCommitExcluded: true,
      withdrawalsReapplied: 1,
      recoveryMs: rto,
    }),
  );
  if (rto >= 3600000) throw Error('Local recovery missed the 60-minute objective');
} finally {
  await pool?.end();
  await closeDatabase();
  if (active) stop(active);
  key.fill(0);
  rmSync(root, { recursive: true, force: true });
}
