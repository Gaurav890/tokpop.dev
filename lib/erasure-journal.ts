import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { reject } from './staged-api';
const tenant = z.string().regex(/^[1-9]\d{0,15}$/),
  opaque = z.string().min(1).max(180);
const target = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('workspace'), tenant }),
  z.strictObject({
    kind: z.literal('member'),
    tenant,
    user: opaque,
    account: z.uuid(),
    membership: z.uuid(),
  }),
  z.strictObject({ kind: z.literal('account'), user: opaque, account: z.uuid() }),
  z.strictObject({
    kind: z.literal('transfer'),
    tenant,
    id: z.uuid(),
    link: z.uuid(),
    secret: z.string().regex(/^[0-9a-f]{64}$/),
    contribution: z
      .strictObject({ run: z.uuid(), device: z.uuid(), request: z.string().regex(/^[0-9a-f]{64}$/) })
      .nullable(),
  }),
  z.strictObject({
    kind: z.literal('run'),
    tenant,
    run: z.uuid(),
    device: z.uuid(),
    request: z.string().regex(/^[0-9a-f]{64}$/),
  }),
]);
export type ErasureTarget = z.infer<typeof target>;
const decision = z.strictObject({ version: z.literal(1), at: z.iso.datetime(), target });
export type Erasure = z.infer<typeof decision>;
function archive() {
  const dir = process.env.TOKPOP_ERASURE_DIRECTORY,
    key = process.env.TOKPOP_ERASURE_JOURNAL_KEY;
  if (
    !dir ||
    !isAbsolute(dir) ||
    !key ||
    Buffer.byteLength(key) < 32 ||
    !lstatSync(dir).isDirectory() ||
    realpathSync(dir) !== dir ||
    (lstatSync(dir).mode & 0o077) !== 0
  )
    reject(503, 'ERASURE_ARCHIVE_UNAVAILABLE');
  return { dir, key };
}
const mac = (data: string, key: string) => createHmac('sha256', key).update(data).digest('hex');
function verify(data: string, signature: unknown, key: string) {
  if (
    typeof signature !== 'string' ||
    !/^[0-9a-f]{64}$/.test(signature) ||
    !timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(mac(data, key), 'hex'))
  )
    reject(409, 'ERASURE_ARCHIVE_INVALID');
}
function readEntry(dir: string, name: string, key: string) {
  const file = join(dir, name),
    stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 4096) reject(409, 'ERASURE_ARCHIVE_INVALID');
  const row = JSON.parse(readFileSync(file, 'utf8'));
  const record = decision.parse(row.record);
  verify(JSON.stringify(record), row.signature, key);
  if (entryName(record.target) !== name) reject(409, 'ERASURE_ARCHIVE_INVALID');
  return record;
}
function entryName(t: ErasureTarget) {
  return (
    createHash('sha256')
      .update(JSON.stringify(target.parse(t)))
      .digest('hex') + '.json'
  );
}
// Durable intent precedes the destructive database write. Replay completes an interrupted transaction.
export function recordErasure(input: ErasureTarget): Erasure {
  const { dir, key } = archive(),
    t = target.parse(input),
    name = entryName(t);
  const record: Erasure = { version: 1, at: new Date().toISOString(), target: t };
  const tmp = join(/*turbopackIgnore: true*/ dir, '.' + randomUUID()),
    fd = openSync(/*turbopackIgnore: true*/ tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify({ record, signature: mac(JSON.stringify(record), key) }));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, join(dir, name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
  } finally {
    unlinkSync(tmp);
  }
  const directory = openSync(dir, 'r');
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
  return readEntry(dir, name, key);
}
export function sealErasureJournal() {
  const { dir, key } = archive(),
    files = readdirSync(dir)
      .filter((n) => !n.startsWith('.'))
      .sort();
  for (const name of files) readEntry(dir, name, key);
  const manifest = { version: 1, files, created: new Date().toISOString() };
  return { ...manifest, signature: mac(JSON.stringify(manifest), key) };
}
function verifyManifest(value: unknown, key: string) {
  const m = z
    .strictObject({
      version: z.literal(1),
      files: z.array(z.string().regex(/^[0-9a-f]{64}\.json$/)),
      created: z.iso.datetime(),
      signature: z.string(),
    })
    .parse(value);
  verify(JSON.stringify({ version: m.version, files: m.files, created: m.created }), m.signature, key);
  return m;
}
export function verifiedErasureJournal(value: unknown, watermark: unknown = value) {
  const { dir, key } = archive();
  const backup = verifyManifest(value, key),
    current = verifyManifest(watermark, key);
  const expected = new Set(current.files);
  if (
    Date.parse(current.created) < Date.parse(backup.created) ||
    backup.files.some((name) => !expected.has(name))
  )
    reject(409, 'ERASURE_WATERMARK_STALE');
  const files = readdirSync(dir)
      .filter((n) => !n.startsWith('.'))
      .sort(),
    found = new Set(files);
  if (current.files.some((n) => !found.has(n))) reject(409, 'ERASURE_ARCHIVE_INCOMPLETE');
  return files.map((n) => readEntry(dir, n, key)).sort((a, b) => a.at.localeCompare(b.at));
}
