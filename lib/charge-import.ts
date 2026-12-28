import { createHash, createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson } from '../packages/decision-contracts/src/shared';
import { reject } from './staged-api';
const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/),
  time = z.iso.datetime();
export const connector = z.enum(['organization_cost', 'report_cents', 'dedicated_ci']);
const component = z.enum(['model', 'tool', 'dedicated_ci', 'tax', 'subscription', 'overhead']);
const decimal = z.string().regex(/^-?(?:0|[1-9]\d{0,14})(?:\.\d{1,12})?$/);
const partition = { tenant: z.string().regex(/^[1-9]\d{0,15}$/), provider: connector, account: opaque };
const scope = z.strictObject({ kind: z.enum(['request', 'exclusive_bucket', 'ci_job']), ref: opaque });
const line = z.strictObject({
  id: opaque,
  component,
  amount: decimal,
  scope: scope.nullable(),
  credit_for: opaque.nullable(),
});
export const statement = z.strictObject({
  schema: z.literal('charge-window.v1'),
  ...partition,
  currency: z.string().regex(/^[A-Z]{3}$/),
  from: time,
  until: time,
  revision: z.number().int().positive(),
  previous: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  basis: z.enum(['net', 'before_credits']),
  final: z.boolean(),
  total: decimal,
  pages: z
    .array(
      z.strictObject({ cursor: opaque.nullable(), next: opaque.nullable(), lines: z.array(line).max(500) }),
    )
    .min(1)
    .max(100),
});
export const attestation = z.strictObject({
  schema: z.literal('charge-binding.v1'),
  ...partition,
  scope,
  from: time,
  until: time,
  run: z.uuid(),
  attempt: z.number().int().positive().nullable(),
  component,
  entire_component: z.boolean(),
  evidence: z.string().regex(/^[a-f0-9]{64}$/),
});
export const signed = z.strictObject({
  payload: z.unknown(),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
});
export type Line = z.infer<typeof line>;
export type Binding = z.infer<typeof attestation>;
export const digest = (v: unknown) => createHash('sha256').update(canonicalJson(v)).digest('hex');
const scale = BigInt(100000000000000);
export function amountUnits(value: string, cents = false) {
  const [whole, fraction = ''] = decimal.parse(value).replace(/^-/, '').split('.');
  const n = BigInt(whole) * scale + BigInt(fraction.padEnd(14, '0'));
  return (value.startsWith('-') ? -n : n) / (cents ? BigInt(100) : BigInt(1));
}
export function amountText(n: bigint) {
  const pos = n < BigInt(0) ? -n : n,
    f = (pos % scale).toString().padStart(14, '0').replace(/0+$/, '');
  return (n < BigInt(0) ? '-' : '') + (pos / scale).toString() + (f ? '.' + f : '');
}
export function readSigned<T>(raw: unknown, schema: z.ZodType<T>, purpose: 'STATEMENT' | 'BINDING') {
  const env = process.env['TOKPOP_FINANCE_' + purpose + '_PUBLIC_KEY'];
  if (!env) reject(503, 'FINANCE_SIGNER_UNCONFIGURED');
  const envelope = signed.safeParse(raw);
  if (!envelope.success) reject(422, 'INVALID_SIGNED_IMPORT');
  const data = schema.safeParse(envelope.data.payload);
  if (!data.success) reject(422, 'INVALID_IMPORT');
  const key = createPublicKey(env.replace(/\\n/g, '\n'));
  if (purpose === 'BINDING') {
    const statementKey = process.env.TOKPOP_FINANCE_STATEMENT_PUBLIC_KEY;
    if (!statementKey || key.equals(createPublicKey(statementKey.replace(/\\n/g, '\n'))))
      reject(503, 'INDEPENDENT_BINDING_KEY_REQUIRED');
  }
  if (
    key.asymmetricKeyType !== 'ed25519' ||
    !verify(
      null,
      Buffer.from(canonicalJson(data.data)),
      key,
      Buffer.from(envelope.data.signature, 'base64url'),
    )
  )
    reject(403, 'IMPORT_SIGNATURE');
  return data.data;
}
export function normalizeStatement(s: z.infer<typeof statement>, allowEarlierSource = false) {
  if (Date.parse(s.from) >= Date.parse(s.until) || (s.provider === 'report_cents' && s.currency !== 'USD'))
    reject(422, 'INVALID_CHARGE_WINDOW');
  const account = digest([s.tenant, s.provider, s.account]),
    window = digest([
      account,
      s.currency,
      s.basis,
      new Date(s.from).toISOString(),
      new Date(s.until).toISOString(),
    ]);
  const seen = new Set<string>(),
    cursors = new Set<string>(),
    lines = [];
  let total = BigInt(0),
    next: string | null = null;
  for (const [index, page] of s.pages.entries()) {
    if (
      page.cursor !== next ||
      (page.cursor && cursors.has(page.cursor)) ||
      index < s.pages.length - 1 !== (page.next !== null)
    )
      reject(422, 'INCOMPLETE_CHARGE_PAGES');
    if (page.cursor) cursors.add(page.cursor);
    next = page.next;
    for (const l of page.lines) {
      if (
        seen.has(l.id) ||
        (s.provider === 'dedicated_ci'
          ? ['model', 'tool'].includes(l.component)
          : l.component === 'dedicated_ci')
      )
        reject(422, 'INVALID_CHARGE_LINE');
      const n = amountUnits(l.amount, s.provider === 'report_cents');
      if (n < BigInt(0) !== (l.credit_for !== null)) reject(422, 'INVALID_CREDIT');
      seen.add(l.id);
      total += n;
      lines.push({
        id: digest([account, l.id]),
        component: l.component,
        units: n.toString(),
        scope: l.scope ? digest([account, l.scope]) : null,
        credit: l.credit_for ? digest([account, l.credit_for]) : null,
      });
    }
  }
  if (total !== amountUnits(s.total, s.provider === 'report_cents')) reject(409, 'STATEMENT_IMBALANCE');
  const indexed = new Map(lines.map((l) => [l.id, l]));
  for (const l of lines)
    if (l.credit) {
      const original = indexed.get(l.credit);
      if (!original && allowEarlierSource) continue;
      if (!original || original.credit || original.component !== l.component || l.scope !== original.scope)
        reject(409, 'CREDIT_SOURCE_UNVERIFIED');
    }
  return { account, window, sourceDigest: digest(s), lines, total: amountText(total) };
}
export type Normalized = ReturnType<typeof normalizeStatement>;
