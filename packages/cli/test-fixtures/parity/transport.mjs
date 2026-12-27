import { writeFileSync } from 'node:fs';

globalThis.fetch = async (url, init) => {
  if (url !== 'https://fixture.invalid/api/v1/metrics/batches' || init.method !== 'POST' ||
      init.headers.authorization !== 'Bearer fixture-token') throw new Error('Unexpected collector request');
  writeFileSync(process.env.FIXTURE_BATCH, init.body);
  return Response.json({ ok: true }, { status: 202 });
};
