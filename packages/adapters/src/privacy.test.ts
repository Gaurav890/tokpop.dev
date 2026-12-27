import { describe, expect, it } from 'vitest';
import type { ActivityBatch } from '@ai-native-profile/schema';
import { privacyCheck } from './privacy';

const batch: ActivityBatch = {
  schemaVersion: 'anp.activity.v1', batchId: 'b1', deviceId: 'd1', generatedAt: '2026-09-10T10:00:00Z', collectorVersion: '0.1.0', signature: 'signed',
  daily: [{ date: '2026-09-10', source: 'codex', category: 'coding', metrics: [{ name: 'tokens', value: 10, unit: 'count', provenance: 'official_account_api', source: 'codex', coverageStart: '2026-09-10', coverageEnd: '2026-09-10', competitiveEligible: true }] }],
  coverage: [{ source: 'codex', coverageStart: '2026-09-10', coverageEnd: '2026-09-10', lastSyncedAt: '2026-09-10T10:00:00Z', completeness: 'full', competitiveEligible: true }],
};

describe('privacy firewall', () => {
  it('accepts the strict aggregate contract', () => expect(privacyCheck(batch).ok).toBe(true));
  it('rejects prompt-shaped fields', () => expect(privacyCheck({ ...batch, prompt: 'secret' }).ok).toBe(false));
  it('rejects credential-shaped values', () => expect(privacyCheck({ ...batch, signature: 'sk-abcdefghijklmnopqrstuvwxyz123456' }).ok).toBe(false));
});

describe('v1 activity boundary', () => {
  const day = batch.daily[0], metric = day.metrics[0], coverage = batch.coverage[0];
  it.each(['attempt', 'cost', 'charge', 'grant', 'runId', 'grant_revision'])('rejects %s at each storage boundary', (key) => {
    for (const candidate of [{ ...batch, [key]: 1 }, { ...batch, daily: [{ ...day, [key]: 1 }] },
      { ...batch, daily: [{ ...day, metrics: [{ ...metric, [key]: 1 }] }] }, { ...batch, coverage: [{ ...coverage, [key]: 1 }] },
      ...['models', 'tools', 'skills'].map((field) => ({ ...batch, daily: [{ ...day, [field]: { [key]: 1 } }] }))]) {
      expect(privacyCheck(candidate).ok).toBe(false);
    }
  });
  it('rejects malformed nested fields before persistence and preserves valid provider counts', () => {
    for (const candidate of [{ ...batch, daily: null }, { ...batch, daily: [null] }, { ...batch, coverage: [null] },
      { ...batch, daily: [{ ...day, models: { model: { run: 1 } } }] }, { ...batch, daily: [{ ...day, metrics: [null] }] },
      { ...batch, coverage: [{ ...coverage, note: { cost: 1 } }] }]) expect(privacyCheck(candidate).ok).toBe(false);
    expect(privacyCheck({ ...batch, daily: [{ ...day, models: { 'demo-a': 42 }, tools: { edit: 1, run_command: 2 } }] }).ok).toBe(true);
  });
});
