import { createAppAuth } from '@octokit/auth-app';
import { appSettings, providerId } from './staging-github';
import { reject } from './staged-api';
const root = 'https://api.github.com/app/hook/deliveries';
export async function deliveryProvider() {
  const { appId } = appSettings(),
    privateKey = process.env.TOKPOP_APP_PRIVATE_KEY;
  if (!privateKey) reject(503, 'APP_CONFIGURATION');
  const { token } = await createAppAuth({ appId, privateKey })({ type: 'app' });
  async function request(url: URL, method: 'GET' | 'POST') {
    const r = await fetch(url, {
      method,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }).catch(() => reject(503, 'DELIVERY_HISTORY_UNAVAILABLE'));
    if (!r.ok) reject(503, 'DELIVERY_HISTORY_UNAVAILABLE');
    return r;
  }
  return {
    async list(cursor: string | null) {
      const url = new URL(root);
      url.searchParams.set('per_page', '100');
      if (cursor) url.searchParams.set('cursor', cursor);
      const r = await request(url, 'GET'),
        rows = await r.json().catch(() => reject(503, 'DELIVERY_HISTORY_UNAVAILABLE'));
      if (!Array.isArray(rows) || rows.length > 100) reject(503, 'DELIVERY_HISTORY_UNAVAILABLE');
      const next = r.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      const link = next ? new URL(next) : null;
      if (link && (link.origin + link.pathname !== root || !link.searchParams.get('cursor')))
        reject(503, 'DELIVERY_HISTORY_UNAVAILABLE');
      return { rows, next: link?.searchParams.get('cursor') ?? null };
    },
    async redeliver(id: string) {
      await request(new URL(root + '/' + providerId(id) + '/attempts'), 'POST');
    },
  };
}
