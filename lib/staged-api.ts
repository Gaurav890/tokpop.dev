export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
export function reject(status: number, code: string): never {
  throw new ServiceError(status, code);
}
export function staged(
  flag:
    | 'POLICY'
    | 'GITHUB_APP'
    | 'RUN_SHARE'
    | 'DECISIONS'
    | 'PREVIEW'
    | 'METER_RATES'
    | 'ADMISSION'
    | 'RECONCILE'
    | 'COVERAGE'
    | 'RUN_PROOF'
    | 'BILLING_TEST'
    | 'BILLING_CHECKOUT'
    | 'PRIVACY_OPS'
    | 'PRICE_IMPORT'
    | 'RUN_RECEIPTS'
    | 'COST_COHORTS',
) {
  if (process.env['TOKPOP_' + flag] !== '1') reject(404, 'UNAVAILABLE');
}
export function sameOrigin(request: Request) {
  if (request.headers.get('origin') !== new URL(process.env.PUBLIC_APP_URL ?? request.url).origin)
    reject(403, 'ORIGIN');
}
export async function boundedText(request: Request, limit: number) {
  if (request.headers.get('content-encoding') && request.headers.get('content-encoding') !== 'identity')
    reject(415, 'ENCODING');
  if (Number(request.headers.get('content-length')) > limit) reject(413, 'OVERSIZE');
  const reader = request.body?.getReader();
  if (!reader) reject(422, 'INVALID_SHAPE');
  const parts: Uint8Array[] = [];
  let size = 0,
    expired = false;
  const deadline = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => {});
  }, 5000);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (expired) reject(408, 'READ_TIMEOUT');
      if (done) break;
      if ((size += value.length) > limit) {
        await reader.cancel();
        reject(413, 'OVERSIZE');
      }
      parts.push(value);
    }
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
  } catch {
    return reject(422, 'INVALID_SHAPE');
  }
}
export async function jsonBody(request: Request, limit = 128 * 1024): Promise<unknown> {
  const raw = await boundedText(request, limit);
  try {
    return JSON.parse(raw);
  } catch {
    return reject(422, 'INVALID_SHAPE');
  }
}
export function reply(value: unknown, status = 200) {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'private, no-store', ...(status === 429 ? { 'Retry-After': '60' } : {}) },
  });
}
export function failure(error: unknown) {
  return error instanceof ServiceError
    ? reply({ error: error.code }, error.status)
    : reply({ error: 'TEMPORARILY_UNAVAILABLE' }, 503);
}
