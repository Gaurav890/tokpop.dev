import { z } from 'zod';

export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/);
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const gitOid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const timestamp = z.iso.datetime();
export const count = z.int().nonnegative();
export const revision = z.int().positive();
export const importer = z.string().min(1).max(512).refine((path) => path === '.' ||
  (!/[\\:\p{Cc}]/u.test(path) && path.split('/').every((part) => part && part !== '.' && part !== '..')));
export const task = z.string().regex(/^[a-z][a-z0-9_.-]{0,63}@[1-9][0-9]{0,8}$/);

/** Stable JSON for parsed wire records. Array order is significant. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${Array.from(value, canonicalJson).join(',')}]`;
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) throw new Error('Expected JSON.');
  const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`;
}
