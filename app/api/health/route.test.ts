import { expect, it, vi } from 'vitest';
import { ensureDb } from '@/db/ensure';
import { GET as ready } from './route';
import { GET as live } from '../live/route';

vi.mock('@/db/ensure', () => ({ ensureDb: vi.fn() }));

it('route discovery sentinel checks live and ready independently', async () => {
  vi.mocked(ensureDb).mockRejectedValueOnce(new Error('private-database-detail')).mockResolvedValueOnce(undefined);
  expect((await live().json()).status).toBe('ok');
  expect(ensureDb).not.toHaveBeenCalled();
  const unavailable = await ready();
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toEqual({ status: 'unhealthy' });
  const recovered = await ready();
  expect(recovered.status).toBe(200);
  expect(recovered.headers.get('cache-control')).toBe('no-store');
  expect(ensureDb).toHaveBeenCalledTimes(2);
});
