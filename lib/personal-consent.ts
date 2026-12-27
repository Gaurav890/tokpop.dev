import { getDatabase } from '../db/client';
import { randomToken, sha256 } from './crypto';
import type { GitHubSession } from './auth';

export const personalScopes = ['profile:read', 'activity:write', 'stories:write'] as const;
export function requestedScopes(scope: string) {
  const values = scope.trim().split(/\s+/);
  return values.length && values.every((value) => personalScopes.some((allowed) => value === allowed))
    ? [...new Set(values)].join(' ')
    : null;
}

type RequestBinding = { client: string; redirect: string; state: string; challenge: string; scopes: string };

export async function startPersonalConsent(user: GitHubSession, binding: RequestBinding) {
  const scopes = requestedScopes(binding.scopes);
  if (!scopes || !/^[A-Za-z0-9_-]{43}$/.test(binding.challenge))
    throw new Error('Unsupported authorization request.');
  const id = randomToken();
  const { rowCount } = await getDatabase()
    .driver()
    .query(
      `WITH expired AS (
    DELETE FROM personal_consents WHERE id IN (SELECT id FROM personal_consents WHERE expires_at<=now() ORDER BY expires_at LIMIT 64)
    ) INSERT INTO personal_consents
    (id,user_id,account_generation,client_id,redirect_uri,state,code_challenge,scopes,expires_at)
    SELECT $1,id,account_generation,$4,$5,$6,$7,$8,now()+interval '10 minutes'
    FROM users WHERE id=$2 AND account_generation=$3`,
      [
        await sha256(id),
        user.userId,
        user.generation,
        binding.client,
        binding.redirect,
        binding.state,
        binding.challenge,
        scopes,
      ],
    );
  if (!rowCount) throw new Error('Account is unavailable.');
  return id;
}

export async function finishPersonalConsent(user: GitHubSession, id: string, approve: boolean) {
  return getDatabase().transaction(async (client) => {
    const { rows } = await client.query(
      `DELETE FROM personal_consents WHERE id=$1 AND user_id=$2 AND account_generation=$3
      AND expires_at>now() RETURNING *`,
      [await sha256(id), user.userId, user.generation],
    );
    const binding = rows[0];
    if (!binding) return null;
    const target = new URL(binding.redirect_uri);
    target.searchParams.set('state', binding.state);
    if (approve) {
      const code = randomToken();
      await client.query(
        `INSERT INTO oauth_codes(code_hash,user_id,account_generation,client_id,redirect_uri,code_challenge,scope,expires_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          await sha256(code),
          user.userId,
          user.generation,
          binding.client_id,
          binding.redirect_uri,
          binding.code_challenge,
          binding.scopes,
          new Date(Date.now() + 600000).toISOString(),
        ],
      );
      target.searchParams.set('code', code);
    } else target.searchParams.set('error', 'access_denied');
    return target;
  });
}

export async function redeemPersonalCode(code: string, clientId: string, redirectUri: string, verifier: string) {
  return getDatabase().transaction(async (client) => {
    const now = new Date().toISOString();
    const { rows } = await client.query(
      `UPDATE oauth_codes c SET used_at=$1 FROM users u WHERE c.code_hash=$2 AND c.user_id=u.id
      AND c.account_generation=u.account_generation AND c.used_at IS NULL AND c.expires_at>$1 AND c.client_id=$3
      AND c.redirect_uri=$4 AND c.code_challenge=$5 RETURNING c.user_id,c.account_generation,c.scope`,
      [now, await sha256(code), clientId, redirectUri, await sha256(verifier)],
    );
    const binding = rows[0];
    if (!binding || !requestedScopes(binding.scope)) return null;
    const token = randomToken(40);
    const lifetime = 30 * 86400;
    await client.query(
      `INSERT INTO oauth_tokens(token_hash,user_id,account_generation,scope,expires_at,created_at)
      VALUES($1,$2,$3,$4,$5,$6)`,
      [
        await sha256(token),
        binding.user_id,
        binding.account_generation,
        binding.scope,
        new Date(Date.now() + lifetime * 1000).toISOString(),
        now,
      ],
    );
    return { access_token: token, token_type: 'Bearer', expires_in: lifetime, scope: binding.scope };
  });
}
