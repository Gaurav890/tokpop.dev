import { describe, expect, it } from 'vitest';
import { competitiveEligible, validateActivityBatch } from './index';

const batch = { schemaVersion: 'anp.activity.v1', batchId: 'one', deviceId: 'device', generatedAt: '2026-09-12T00:00:00Z', collectorVersion: '0.1.0', signature: 'signed', daily: [], coverage: [] } as const;
describe('activity schema boundary', () => {
  it('permanently excludes conversation and estimated evidence', () => {
    expect(competitiveEligible('chatgpt_web', 'mcp_observed')).toBe(false);
    expect(competitiveEligible('codex', 'estimated')).toBe(false);
    expect(competitiveEligible('codex', 'official_account_api')).toBe(true);
  });
  it('accepts an empty signed aggregate batch', () => expect(validateActivityBatch(batch).ok).toBe(true));
  it('accepts transparent token component metrics', () => {
    const componentBatch = { ...batch, daily: [{ date: '2026-09-12', source: 'claude_code', category: 'coding', metrics: ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].map((name) => ({ name, value: 1, unit: 'count', provenance: 'local_exact', source: 'claude_code', coverageStart: '2026-09-12', coverageEnd: '2026-09-12', competitiveEligible: true })) }] };
    expect(validateActivityBatch(componentBatch).ok).toBe(true);
  });
  it('rejects web conversation activity marked competitive', () => {
    const invalid = { ...batch, daily: [{ date: '2026-09-12', source: 'chatgpt_web', category: 'conversation', metrics: [{ name: 'sessions', value: 1, unit: 'count', provenance: 'mcp_observed', source: 'chatgpt_web', coverageStart: '2026-09-12', coverageEnd: '2026-09-12', competitiveEligible: true }] }] };
    expect(validateActivityBatch(invalid).ok).toBe(false);
  });
});

it('projects known daily, metric and coverage fields without forwarding private extensions', async () => {
  const { publicProjection } = await import('./index');
  const { default: fixture } = await import('../../cli/test-fixtures/parity/daily.json');
  const candidate = { ...fixture, generatedAt: '2026-12-01T00:00:00Z', run: 'private-marker',
    daily: fixture.daily.map((day) => ({ ...day, charge: 'private-marker', metrics: day.metrics.map((m) => ({ ...m, grant: 'private-marker' })) })),
    coverage: fixture.coverage.map((row) => ({ ...row, lastSyncedAt: '2026-12-01T00:00:00Z', attempt: 'private-marker' })) };
  const projection = publicProjection(candidate as unknown as import('./index').ActivityBatch);
  expect(JSON.stringify(projection)).not.toContain('private-marker');
  expect(validateActivityBatch(projection).ok).toBe(true);
});
