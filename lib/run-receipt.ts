import { billable, type Usage } from '../packages/decision-contracts/src/meter/contracts';
import { amountText } from './charge-import';

export type Charge = {
  component: string;
  attempt: number | null;
  amount: string;
  currency: string;
  basis: string;
  entire: boolean;
  binding: string;
  window: string;
  revision: number;
};
export function decimalUnits(value: string) {
  if (!/^-?\d+(?:\.\d{1,14})?$/.test(value)) throw Error('Invalid stored charge');
  const [whole, fraction = ''] = value.replace(/^-/, '').split('.');
  const magnitude = BigInt(whole + fraction.padEnd(14, '0'));
  return value.startsWith('-') ? -magnitude : magnitude;
}
export function componentSpend(lines: Charge[], attempts: number[], name: string, currency: string) {
  const rows = lines.filter((l) => l.component === name && l.currency === currency && l.basis === 'net');
  const scopes = new Map<number | null, typeof rows>();
  for (const line of rows) scopes.set(line.attempt, [...(scopes.get(line.attempt) ?? []), line]);
  const mixed = scopes.has(null) && scopes.size > 1;
  const ambiguous =
    mixed || [...scopes.values()].some((group) => new Set(group.map((l) => l.binding)).size > 1);
  const known =
    !rows.length || ambiguous
      ? null
      : amountText(rows.reduce((sum, r) => sum + decimalUnits(r.amount), BigInt(0)));
  const entire = (n: number | null) => scopes.get(n)?.every((r) => r.entire) === true;
  const full = entire(null) || (attempts.length > 0 && attempts.every(entire));
  return {
    component: name,
    known,
    total: full ? known : null,
    ambiguous,
    revisions: [...new Set(rows.map((l) => l.window + '@' + l.revision))].sort(),
  };
}
export function scopeSpend(
  lines: Charge[],
  attempts: number[],
  components: string[],
  currency: string,
  settled: boolean,
) {
  const parts = components.map((name) => componentSpend(lines, attempts, name, currency));
  const observed = parts.flatMap((p) => (p.known === null ? [] : [decimalUnits(p.known)]));
  const known = observed.length ? amountText(observed.reduce((a, v) => a + v, BigInt(0))) : null;
  const missing = parts.filter((p) => p.total === null).map((p) => p.component);
  return { known, total: settled && !missing.length ? known : null, missing };
}
export function summarizeUsage(events: Usage[]) {
  const latest = new Map<string, Usage>();
  for (const e of events) {
    const key = e.span + '/' + e.event;
    if (e.rev > (latest.get(key)?.rev ?? 0)) latest.set(key, e);
  }
  const rows = [...latest.values()];
  return {
    events: rows.length,
    revisions: events.length,
    quantities: Object.fromEntries(
      [...billable, 'reasoning_subset' as const].map((k) => {
        const observed = rows.flatMap((e) => (e.units[k] === null ? [] : [e.units[k]]));
        return [
          k,
          {
            known: observed.length ? observed.reduce((a, n) => a + BigInt(n), BigInt(0)).toString() : null,
            missing: rows.length - observed.length,
          },
        ];
      }),
    ),
    durationMs:
      rows.length && rows.every((e) => e.duration_ms !== null)
        ? rows.reduce((s, e) => s + e.duration_ms!, 0)
        : null,
    complete: !!rows.length && rows.every((e) => e.coverage === 'complete'),
  };
}
export function safeCsv(rows: (string | number | null)[][]) {
  return (
    rows
      .map((row) =>
        row
          .map((cell) => {
            let s = String(cell ?? '');
            if (/^[\s\u0000-\u001f]*[=+@-]|^[\t\r\n]/u.test(s)) s = "'" + s;
            return '"' + s.replaceAll('"', '""') + '"';
          })
          .join(','),
      )
      .join('\r\n') + '\r\n'
  );
}
