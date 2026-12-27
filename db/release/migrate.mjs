import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { withTransaction } from '../transaction.mjs';
import history from './history.json' with { type: 'json' };

const migrationsFolder = fileURLToPath(new URL('../../drizzle/', import.meta.url));
const catalog = readFileSync(new URL('./catalog.sql', import.meta.url), 'utf8');
const journalFile = new URL('../../drizzle/meta/_journal.json', import.meta.url);

export async function catalogFingerprint(client) {
  const { rows } = await client.query(catalog);
  return rows.length ? createHash('sha256').update(JSON.stringify(rows)).digest('hex') : null;
}

/** A new release and an adopted legacy installation use the same Drizzle journal. */
export async function migrate(pool, { adoptLegacy = false } = {}) {
  const migrations = readMigrationFiles({ migrationsFolder });
  const { entries } = JSON.parse(readFileSync(journalFile, 'utf8'));
  if (migrations.length !== history.length || migrations.some((m, i) =>
    m.hash !== history[i].hash || m.folderMillis !== history[i].when || entries[i].tag !== history[i].tag)) {
    throw new Error('Migration files differ from the reviewed release inventory.');
  }
  return withTransaction(pool, async (client) => {
    await client.query("SET LOCAL lock_timeout = '10s'");
    await client.query('SELECT pg_advisory_xact_lock(70701, 1)');
    await client.query('SET LOCAL search_path TO public');
    const fingerprint = await catalogFingerprint(client);
    const physical = fingerprint === null ? 0 : history.findIndex((row) => row.layouts.includes(fingerprint)) + 1;
    if (fingerprint && !physical) throw new Error('Unknown database layout. Inspect the restored schema before release.');
    await client.query('CREATE SCHEMA IF NOT EXISTS drizzle');
    await client.query('CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)');
    const { rows } = await client.query('SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id');
    if (rows.length > history.length || rows.some((row, i) => row.hash !== history[i].hash || Number(row.created_at) !== history[i].when)) {
      throw new Error('Unknown migration journal.');
    }
    if (rows.length !== physical && !(adoptLegacy && physical > rows.length)) {
      throw new Error('Schema and journal disagree. An unrecorded known layout requires explicit --adopt-legacy.');
    }
    for (let i = rows.length; i < history.length; i++) {
      if (i >= physical) {
        for (const statement of migrations[i].sql) await client.query(statement);
        if (!history[i].layouts.includes(await catalogFingerprint(client))) throw new Error('Migration produced an unexpected layout.');
      }
      await client.query('INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)', [history[i].hash, history[i].when]);
    }
    return { adopted: physical - rows.length, applied: history.length - physical, revision: history.at(-1).tag };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (!process.env.DATABASE_URL || args.some((arg) => arg !== '--adopt-legacy')) {
    throw new Error('Use db:migrate [--adopt-legacy] with an explicit DATABASE_URL.');
  }
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 10000,
    ssl: process.env.DATABASE_SSL === 'require' ? { rejectUnauthorized: false } : undefined });
  try { console.log(await migrate(pool, { adoptLegacy: args.includes('--adopt-legacy') })); }
  finally { await pool.end(); }
}
