import { getDatabase } from './client';
import history from './release/history.json';

/** A request can verify the release with a read-only database role. */
export async function ensureDb(): Promise<void> {
  const { rows } = await getDatabase().driver().query<{ hash: string; created_at: string }>(
    'SELECT hash, created_at::text FROM drizzle.__drizzle_migrations ORDER BY id LIMIT $1', [history.length + 1],
  );
  if (rows.length !== history.length || rows.some((row, i) => row.hash !== history[i].hash || row.created_at !== String(history[i].when))) {
    throw new Error('Database release is not ready.');
  }
}
