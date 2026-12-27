import { getDatabase } from './client';
import type { GitHubSession } from '../lib/auth';

type Changes = {
  publicEnabled?: boolean;
  leaderboardEnabled?: boolean;
  comparisonEnabled?: boolean;
  conversationEnabled?: boolean;
  storageMode?: string;
  revision?: number;
};
export async function updatePrivacySettings(user: GitHubSession, input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    return { status: 400, error: 'Invalid settings.' };
  for (const [key, value] of Object.entries(input)) {
    const valid =
      key === 'revision'
        ? Number.isSafeInteger(value) && value >= 1
        : key === 'storageMode'
          ? ['github', 'managed'].includes(value)
          : ['publicEnabled', 'leaderboardEnabled', 'comparisonEnabled', 'conversationEnabled'].includes(key) &&
            typeof value === 'boolean';
    if (!valid) return { status: 400, error: 'Invalid settings.' };
  }
  const changes = input as Changes;
  return getDatabase().transaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM users WHERE id=$1 AND account_generation=$2 FOR UPDATE', [
      user.userId,
      user.generation,
    ]);
    const saved = rows[0];
    if (!saved) return { status: 401, error: 'Sign in again.' };
    if (changes.revision !== undefined && changes.revision !== saved.settings_revision)
      return { status: 409, error: 'Settings changed. Reload before saving.' };
    const storage = changes.storageMode ?? saved.storage_mode;
    if (
      changes.storageMode === 'github' &&
      !(
        await client.query('SELECT 1 FROM github_storage WHERE user_id=$1 AND repo_ciphertext IS NOT NULL', [
          user.userId,
        ])
      ).rowCount
    )
      return { status: 409, error: 'Configure a private GitHub repository first.' };
    const visible = changes.publicEnabled ?? Boolean(saved.public_enabled);
    const revision = saved.settings_revision + 1;
    await client.query(
      `UPDATE users SET public_enabled=$2,leaderboard_enabled=$3,conversation_enabled=$4,storage_mode=$5,settings_revision=$6,updated_at=$7 WHERE id=$1`,
      [
        user.userId,
        Number(visible),
        Number(visible && (changes.leaderboardEnabled ?? Boolean(saved.leaderboard_enabled))),
        Number(changes.conversationEnabled ?? Boolean(saved.conversation_enabled)),
        storage,
        revision,
        new Date().toISOString(),
      ],
    );
    if (!visible || changes.comparisonEnabled !== undefined)
      await client.query(
        `INSERT INTO comparison_optins(user_id,enabled,updated_at) VALUES($1,$2,$3)
        ON CONFLICT(user_id) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at`,
        [user.userId, Number(visible && !!changes.comparisonEnabled), new Date().toISOString()],
      );
    return { status: 200, ok: true, revision };
  });
}
