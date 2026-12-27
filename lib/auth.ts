import { cookies } from 'next/headers';
import { runtimeEnv as env } from './runtime-env';
import { hmac, secureEqual } from './crypto';

export const legacyGeneration = '00000000-0000-0000-0000-000000000001';
export type GitHubSession = { userId: string; login: string; name: string; avatarUrl: string; exp: number; generation?: string; authenticatedAt?: number };
const COOKIE = 'anp_session';
const secret = () => env.SESSION_SECRET ?? process.env.SESSION_SECRET ?? null;

export async function signSession(session: GitHubSession): Promise<string> {
  const key = secret();
  if (!key) throw new Error('SESSION_SECRET is not configured.');
  const body = Buffer.from(JSON.stringify(session), 'utf8').toString('base64url');
  return `${body}.${await hmac(body, key)}`;
}

export async function verifySession(value?: string): Promise<GitHubSession | null> {
  const key = secret();
  if (!key || !value) return null;
  const [body, signature, extra] = value.split('.');
  if (extra !== undefined) return null;
  if (!body || !signature || !(await secureEqual(await hmac(body, key), signature))) return null;
  try {
    const bytes = Buffer.from(body, 'base64url');
    let json;
    try { json = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { json = bytes.toString('latin1'); }
    const session = JSON.parse(json) as GitHubSession;
    return typeof session.userId === 'string' && Number.isFinite(session.exp) && session.exp > Date.now()/1000 ? session : null;
  } catch { return null; }
}

export async function resolveAccountSession(session: GitHubSession | null): Promise<GitHubSession | null> {
  if (!session || session.exp <= Date.now()/1000) return null;
  const row = await env.DB.prepare(`SELECT github_login, display_name, avatar_url, account_generation FROM users
    WHERE id=? AND account_generation=?`).bind(session.userId, session.generation ?? legacyGeneration)
    .first<{ github_login: string; display_name: string; avatar_url: string; account_generation: string }>();
  return row ? { ...session, login: row.github_login, name: row.display_name, avatarUrl: row.avatar_url, generation: row.account_generation } : null;
}

export function freshSession(user: GitHubSession) {
  const age = Date.now()/1000 - (user.authenticatedAt ?? 0);
  return !!user.generation && age >= 0 && age <= 900 && user.exp > Date.now()/1000;
}

export async function currentGitHubUser(): Promise<GitHubSession | null> {
  const cookie = (await cookies()).get(COOKIE)?.value;
  const signed = await verifySession(cookie);
  if (!signed) return null;
  if (process.env.BACKEND_URL) {
    const response = await fetch(new URL('/api/auth/session', process.env.BACKEND_URL), { cache: 'no-store', headers: { cookie: `${COOKIE}=${cookie}` } });
    if (!response.ok) throw new Error('Session service unavailable.');
    return (await response.json() as { user: GitHubSession | null }).user;
  }
  return resolveAccountSession(signed);
}

export const sessionCookieName = COOKIE;
