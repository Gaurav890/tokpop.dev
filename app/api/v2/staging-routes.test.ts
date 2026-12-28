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

it('keeps disabled repository workflows closed before session or storage access', async () => {
  const { GET } = await import('./repositories/[tenant]/[repository]/[section]/route');
  vi.stubEnv('TOKPOP_GITHUB_APP', '1');
  vi.stubEnv('TOKPOP_PREVIEW', '1');
  vi.stubEnv('TOKPOP_ADMISSION', '0');
  vi.stubEnv('TOKPOP_RECONCILE', '0');
  try {
    for (const section of ['admission', 'reconciliation']) {
      const r = await GET(new Request('https://fixture.invalid'), {
        params: Promise.resolve({ tenant: '77', repository: '90', section }),
      });
      expect(r.status).toBe(404);
      expect(r.headers.get('cache-control')).toContain('no-store');
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it('gates private coverage and assertion routes before access and checks the origin of writes', async () => {
  const coverage = await import('./coverage/[tenant]/route');
  const repository = await import('./repositories/[tenant]/[repository]/[section]/route');
  const req = new Request('https://fixture.invalid/'), cross = new Request(req, {method:'POST',headers:{origin:'https://another.invalid'}});
  const params=Promise.resolve({tenant:'77',repository:'90',section:'assertions'});
  try {
    vi.stubEnv('TOKPOP_GITHUB_APP','1');vi.stubEnv('TOKPOP_PREVIEW','1');
    vi.stubEnv('TOKPOP_COVERAGE','0');vi.stubEnv('TOKPOP_RUN_PROOF','0');
    expect((await coverage.GET(req,{params})).status).toBe(404);
    expect((await repository.GET(req,{params})).status).toBe(404);
    vi.stubEnv('TOKPOP_COVERAGE','1');vi.stubEnv('TOKPOP_RUN_PROOF','1');
    expect((await coverage.POST(cross,{params})).status).toBe(403);
    expect((await repository.POST(cross,{params})).status).toBe(403);
  } finally {vi.unstubAllEnvs();}
});

it('closes billing, finance, privacy and private cost views before any session, body or database read',async()=>{
  for(const flag of ['BILLING_TEST','PRICE_IMPORT','PRIVACY_OPS','RUN_RECEIPTS','COST_COHORTS']) vi.stubEnv('TOKPOP_'+flag,'0');
  const req=new Request('https://fixture.invalid'),ctx={params:Promise.resolve({tenant:'77',run:'invalid'})};
  try {
    const billing=await import('./billing/[tenant]/route'),webhook=await import('./webhooks/stripe/route');
    const privacy=await import('./privacy/[tenant]/route'),finance=await import('./finance/[tenant]/route');
    const costs=await import('./costs/[tenant]/route'),receipt=await import('./receipts/[tenant]/[run]/route');
    for(const response of await Promise.all([billing.GET(req,ctx),billing.POST(req,ctx),webhook.POST(req),privacy.POST(req,ctx),finance.POST(req,ctx),costs.GET(req,ctx),costs.POST(req,ctx),receipt.GET(req,ctx)])) {
      expect(response.status).toBe(404);expect(response.headers.get('cache-control')).toContain('no-store');
    }
  } finally {vi.unstubAllEnvs();}
});
