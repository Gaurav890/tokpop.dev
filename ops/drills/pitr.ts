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
import { RehearsalVault, retentionMs, inventoryDigest } from './backup-vault';
import { Pool } from 'pg';
import { migrate } from '../../db/release/migrate.mjs';
import { getDatabase, closeDatabase } from '../../db/client';
import { recordErasure, sealErasureJournal, verifiedErasureJournal } from '../../lib/erasure-journal';
import { reconcileErasureRestore } from '../../db/erasure';

const flags = process.argv.slice(2);
if (flags.length > 1 || (flags.length === 1 && flags[0] !== '--off-service'))
  throw Error('Use --off-service or omit the option');
const offService = flags.length ? new RehearsalVault() : null;
const bin = process.env.TEST_POSTGRES_BIN;
if (!bin || !existsSync(join(bin, 'initdb')))
  throw Error('Set TEST_POSTGRES_BIN to the local PostgreSQL binary directory.');
const root = mkdtempSync(join(realpathSync('/tmp'), 'tokpop-pitr-'));
const location = (n: string) => join(root, n);
const pg = (name: string, args: string[]) =>
  execFileSync(join(bin, name), args, { stdio: 'pipe', timeout: 90000 });
const socket = location('socket'),
  archive = location('wal'),
  backup = location('backup'),
  vault = location('vault'),
  restoredWal = location('restored-wal');
const primary = location('primary'),
  restored = location('restored'),
  port = '55155';
let key = randomBytes(32);
const custody = location('custody'),
  erasures = location('erasures');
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
  offService?.open();
  for (const dir of [socket, archive, backup, vault, restoredWal, restored, erasures, custody])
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
  const sourceSchema = await migrate(pool);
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
  const recoveredPoint = Date.now();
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
  protect(join(backup, 'base.tar'), join(vault, 'base.enc'));
  const segments = readdirSync(archive).filter((n) => /^[A-F0-9]{24}$/.test(n));
  for (const s of segments) protect(join(archive, s), join(vault, s + '.enc'));
  writeFileSync(location('manifest.json'), JSON.stringify(journal), { mode: 0o600 });
  protect(location('manifest.json'), join(vault, 'manifest.enc'));
  for (const name of readdirSync(erasures)) protect(join(erasures, name), join(vault, name + '.enc'));
  writeFileSync(join(custody, 'base.key'), key, { mode: 0o600 });
  writeFileSync(join(custody, 'journal.key'), process.env.TOKPOP_ERASURE_JOURNAL_KEY!, { mode: 0o600 });
  writeFileSync(join(custody, 'watermark.json'), JSON.stringify(watermark), { mode: 0o600 });
  writeFileSync(join(custody, 'inventory'), inventoryDigest(vault), { mode: 0o600 });
  const snapshot = offService?.save(recoveredPoint, vault, custody);
  await pool.end();
  pool = undefined;
  const startAt = Date.now();
  stop(primary);
  active = undefined;
  const recoveryPointAgeMs = startAt - recoveredPoint;
  // Simulate loss of primary storage before retrieving the backup and the independent withdrawal watermark.
  for (const dir of [primary, backup, archive, erasures]) rmSync(dir, { recursive: true });
  rmSync(location('manifest.json'));
  key.fill(0);
  delete process.env.TOKPOP_ERASURE_JOURNAL_KEY;
  if (offService && snapshot) {
    for (const dir of [vault, custody]) {
      rmSync(dir, { recursive: true });
      mkdirSync(dir, { mode: 0o700 });
    }
    offService.restore(snapshot, vault, custody);
  }
  if (inventoryDigest(vault) !== readFileSync(join(custody, 'inventory'), 'utf8'))
    throw Error('Incomplete or changed backup');
  key = readFileSync(join(custody, 'base.key'));
  process.env.TOKPOP_ERASURE_JOURNAL_KEY = readFileSync(join(custody, 'journal.key'), 'utf8');
  mkdirSync(erasures, { mode: 0o700 });
  const withdrawalObjects = readdirSync(vault).filter((n) => /^[0-9a-f]{64}[.]json[.]enc$/.test(n));
  recover(join(vault, 'manifest.enc'), location('manifest.json'));
  const restoredManifest = JSON.parse(readFileSync(location('manifest.json'), 'utf8'));
  const restoredWatermark = JSON.parse(readFileSync(join(custody, 'watermark.json'), 'utf8'));
  let blocked = false;
  try {
    verifiedErasureJournal(restoredManifest, restoredWatermark);
  } catch (e) {
    if (!(e instanceof Error) || e.message !== 'ERASURE_ARCHIVE_INCOMPLETE') throw e;
    blocked = true;
  }
  if (!blocked) throw Error('An incomplete post-backup withdrawal archive was accepted');
  for (const name of withdrawalObjects) recover(join(vault, name), join(erasures, name.slice(0, -4)));
  recover(join(vault, 'base.enc'), location('recovered.tar'));
  execFileSync('tar', ['-xf', location('recovered.tar'), '-C', restored]);
  const restoredSegments = readdirSync(vault).filter((name) => /^[A-F0-9]{24}[.]enc$/.test(name));
  for (const name of restoredSegments) recover(join(vault, name), join(restoredWal, name.slice(0, -4)));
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
  const restoredSchema = await migrate(db);
  if (
    restoredSchema.applied !== 0 ||
    restoredSchema.adopted !== 0 ||
    restoredSchema.revision !== sourceSchema.revision
  )
    throw Error('Unexpected restored migration');
  await reconcileErasureRestore(restoredManifest, restoredWatermark);
  await reconcileErasureRestore(restoredManifest, restoredWatermark);
  const closed = (await db.query('SELECT tenant_id FROM tenant_closures')).rows
    .map((r) => r.tenant_id)
    .join(',');
  if (closed !== '77') throw Error('Post-backup withdrawal did not survive recovery');
  const rto = Date.now() - startAt;
  let retention;
  if (offService) {
    const before = offService.expire(recoveredPoint + retentionMs - 1),
      due = offService.expire(recoveredPoint + retentionMs),
      again = offService.expire(recoveredPoint + retentionMs);
    if (
      !before.every((r) => r.removed === 0 && r.remaining === 1) ||
      !due.every((r) => r.removed === 1 && r.remaining === 0) ||
      !again.every((r) => r.removed === 0 && r.remaining === 0)
    )
      throw Error('Fixture backup retention failed');
    retention = { days: 35, clock: 'advanced fixture clock', archiveExpired: true, custodyExpired: true };
  }
  if (rto > 3_600_000 || recoveryPointAgeMs > 300_000) throw Error('Fixture recovery objective missed');
  console.log(
    JSON.stringify({
      drill: 'local physical point-in-time recovery',
      storage: offService ? 'independent local container volumes' : 'local directories',
      recoveredRevision: restoredSchema.revision,
      recoveryPointAgeMs,
      retention,
      encryptedWalSegments: restoredSegments.length,
      incompleteWithdrawalBlocked: blocked,
      beforeMarkerPreserved: true,
      laterCommitExcluded: true,
      withdrawalsReapplied: 1,
      recoveryMs: rto,
    }),
  );
} finally {
  await pool?.end();
  await closeDatabase();
  if (active) stop(active);
  key.fill(0);
  try {
    offService?.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
