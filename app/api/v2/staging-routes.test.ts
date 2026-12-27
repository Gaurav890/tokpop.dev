import { expect, it, vi } from 'vitest';
import { POST as policy } from './policies/[tenant]/[action]/route';
import { POST as install } from './installations/route';
import { POST as webhook } from './webhooks/github/route';
import { POST as runs } from './runs/route';
import { POST as upload } from './runs/[id]/batches/route';
import { POST as renew } from './runs/[id]/lease/route';
import { POST as revoke } from './runs/[id]/revoke/route';
import { GET as callback } from './installations/callback/route';
import { GET as active } from './policies/[tenant]/route';
it('serves every new endpoint disabled before opening storage, exchanging a token or reading a body', async () => {
  for (const name of ['POLICY', 'RUN_SHARE', 'GITHUB_APP']) vi.stubEnv('TOKPOP_' + name, '0');
  const req = new Request('https://fixture.invalid'),
    params = Promise.resolve({ id: 'fixture', tenant: '77', action: 'publish' });
  try {
    const responses = await Promise.all([
      policy(req, { params }),
      install(req),
      webhook(req),
      runs(req),
      upload(req, { params }),
      renew(req, { params }),
      revoke(req, { params }),
      callback(req),
      active(req, { params }),
    ]);
    for (const r of responses) {
      expect(r.status).toBe(404);
      expect(r.headers.get('cache-control')).toContain('no-store');
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
