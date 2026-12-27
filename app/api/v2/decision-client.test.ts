import { afterEach, expect, it, vi } from 'vitest';
import { GET, POST } from './[...decision]/route';
import { profiles } from '../../../lib/decision-catalog';
afterEach(() => vi.unstubAllEnvs());
const call = (path: string, body?: string, headers: Record<string, string> = {}) =>
  (body === undefined ? GET : POST)(
    new Request('https://fixture.invalid/api/v2/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      body,
      headers,
    }),
    { params: Promise.resolve({ decision: path.split('?')[0].split('/') }) },
  );
it('keeps decision APIs disabled and returns a versioned redacted error', async () => {
  vi.stubEnv('TOKPOP_DECISIONS', '0');
  const r = await call('public/tasks');
  expect(r.status).toBe(404);
  expect(await r.json()).toMatchObject({ schema: 'error.v1', retryable: false });
});
it('accepts only enumerated anonymous inputs and rejects private and oversized requests before touching storage', async () => {
  vi.stubEnv('TOKPOP_DECISIONS', '1');
  expect((await (await call('public/tasks')).json()).tasks[0].profiles).toEqual(profiles);
  expect((await call('public/tasks?repository=secret')).status).toBe(400);
  expect((await call('public/resolve', '{')).status).toBe(400);
  expect(
    (
      await call(
        'public/resolve',
        JSON.stringify({
          task: 'csv.parse@1',
          profile: profiles[0],
          require: ['keep_ids'],
          repository: 'private',
        }),
      )
    ).status,
  ).toBe(400);
  expect((await call('public/resolve', ' '.repeat(33000))).status).toBe(413);
  expect((await call('decisions/id', undefined, { authorization: 'Bearer legacy' })).status).toBe(401);
});
