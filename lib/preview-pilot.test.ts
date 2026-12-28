import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { blankTerms, reportPilot } from './preview-pilot';
const instant = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString().replace('.000', '');
const terms = {
  ...blankTerms,
  status: 'accepted',
  evidence: 'fixture',
  scope: 'pilot-a',
  termsRecord: 't-1',
  acceptedAt: instant(1),
  startsAt: instant(2),
  expiresAt: instant(28),
};
const baseline = {
  scope: 'pilot-a',
  recordedAt: instant(2),
  eligible: 10,
  reviewMinutes: 100,
  record: 'b-1',
};
const row = (i: number) => ({
  id: 'p-' + String(i).padStart(2, '0'),
  at: instant(2 + (i % 10)),
  decision: 'allow',
  reviewOrder: (i + 1) as number | null,
  blockLabel: null as string | null,
  reviewMinutes: 5 as number | null,
  exceptionMinutes: 1,
});
const sheet = {
  scope: 'pilot-a',
  through: instant(16),
  eligible: 20,
  changes: Array.from({ length: 20 }, (_, i) => row(i)),
  supportMinutes: 5,
  objections: 0,
  feedbackRecord: 'f-1',
  benefitRecord: 'r-1',
  unresolvedHardMisses: 0,
  unexplainedGreen: 0,
  tenantExposures: 0,
  openProvenanceCases: 0,
  voluntaryMeasurement: 'declined',
};
const report = (w: unknown, b: unknown = baseline) => reportPilot(terms, b, w);
describe('offline preview evidence', () => {
  it('requires both 14 full days and 20 relevant changes; refusal is recorded separately', () => {
    expect(report(sheet)).toMatchObject({
      state: 'ready_for_owner_review',
      estimatedNetMinutes: 75,
      voluntaryMeasurement: 'declined',
      release: 'pending',
      evidence: 'fixture',
    });
    expect(report({ ...sheet, through: instant(15) })).toMatchObject({ state: 'extend_window' });
    expect(report({ ...sheet, eligible: 19, changes: sheet.changes.slice(1) })).toMatchObject({
      state: 'extend_window',
    });
  });
  it('keeps missing observations, zero activity, absent timings and an unknown denominator distinct', () => {
    expect(report({ ...sheet, changes: sheet.changes.slice(1) })).toMatchObject({
      state: 'await_evidence',
      missing: 1,
      estimatedNetMinutes: null,
    });
    expect(report({ ...sheet, eligible: 0, changes: [] })).toMatchObject({
      state: 'extend_window',
      observed: 0,
      estimatedNetMinutes: null,
    });
    expect(report({ ...sheet, eligible: null })).toMatchObject({ state: 'await_evidence', missing: null });
    expect(report(sheet, { ...baseline, eligible: 0 })).toMatchObject({ estimatedNetMinutes: null });
    expect(report(sheet, { ...baseline, reviewMinutes: 0 })).toMatchObject({ estimatedNetMinutes: -125 });
    expect(
      report({ ...sheet, changes: [{ ...row(0), reviewMinutes: null }, ...sheet.changes.slice(1)] }),
    ).toMatchObject({ estimatedNetMinutes: null });
  });
  it('keeps all unknown decisions and unresolved blocks visible and requires documented feedback', () => {
    const changes = sheet.changes.map((c, i) =>
      i === 0
        ? { ...c, decision: 'unknown' }
        : i === 1
          ? { ...c, decision: 'block', blockLabel: 'unresolved' }
          : c,
    );
    expect(report({ ...sheet, changes, objections: null, feedbackRecord: null })).toMatchObject({
      state: 'await_evidence',
      unknownDecisions: 1,
      unresolved: 1,
      objections: null,
      needs: expect.arrayContaining(['customer_annotations', 'reviewer_feedback']),
    });
  });
  it('orders the first twenty reviewed changes by time, retaining unnecessary blocks outside them', () => {
    const changes = Array.from({ length: 21 }, (_, i) => ({
      ...row(i),
      at: instant(i < 20 ? 4 : 6),
      decision: i === 2 || i === 20 ? 'block' : 'allow',
      blockLabel: i === 2 || i === 20 ? 'unnecessary' : null,
    })).reverse();
    expect(report({ ...sheet, eligible: 21, changes })).toMatchObject({
      state: 'ready_for_owner_review',
      firstReviewed: 20,
      unnecessaryInFirstTwenty: 1,
      unnecessary: 2,
    });
    [changes[0].reviewOrder, changes[1].reviewOrder] = [changes[1].reviewOrder, changes[0].reviewOrder];
    expect(report({ ...sheet, eligible: 21, changes })).toMatchObject({
      state: 'stop_for_review',
      unnecessaryInFirstTwenty: 2,
    });
  });
  it('preserves a gap in the review sequence, and declines future participant observations', () => {
    const changes = [...sheet.changes.slice(1), { ...row(21), reviewOrder: 21 }];
    expect(report({ ...sheet, changes })).toMatchObject({
      state: 'await_evidence',
      firstReviewed: 19,
      needs: expect.arrayContaining(['review_sequence']),
    });
    expect(() => report({ ...sheet, changes: [row(0), { ...row(1), reviewOrder: 1 }] })).toThrow();
    expect(
      report({ ...sheet, changes: [{ ...row(0), reviewOrder: null }, ...sheet.changes.slice(1)] }),
    ).toMatchObject({ state: 'await_evidence', reviewed: 19 });
    const future = '9999-01-01T00:00:00Z';
    expect(() =>
      reportPilot({ ...terms, evidence: 'participant', expiresAt: future }, baseline, {
        ...sheet,
        through: future,
      }),
    ).toThrow();
  });
  it.each(['unresolvedHardMisses', 'unexplainedGreen', 'tenantExposures', 'openProvenanceCases'])(
    'honors the %s stop rule independently of sample size',
    (field) => {
      expect(report({ ...sheet, through: instant(13), [field]: 1 })).toMatchObject({
        state: 'stop_for_review',
      });
      expect(report({ ...sheet, [field]: null })).toMatchObject({ state: 'await_evidence' });
    },
  );
  it('rejects mixed scopes, duplicates, invalid windows, extraneous private fields and invalid annotations', () => {
    for (const invalid of [
      { ...sheet, scope: 'other' },
      { ...sheet, eligible: 21, changes: [...sheet.changes, row(0)] },
      { ...sheet, through: instant(29) },
      { ...sheet, changes: [{ ...row(0), at: sheet.through }] },
      { ...sheet, changes: [{ ...row(1), blockLabel: 'necessary' }] },
      { ...sheet, contact: 'private' },
      { ...sheet, eligible: 1 },
    ])
      expect(() => report(invalid)).toThrow();
    expect(() => report(sheet, { ...baseline, recordedAt: instant(3) })).toThrow();
    expect(() => reportPilot({ ...terms, acceptedAt: instant(3) }, baseline, sheet)).toThrow();
    expect(() => reportPilot({ ...terms, termsRecord: null }, baseline, sheet)).toThrow();
    expect(() => reportPilot({ ...terms, evidence: 'certified' }, baseline, sheet)).toThrow();
  });
  it('returns no participant or receipt identifiers even in a complete report', () => {
    const result = JSON.stringify(report(sheet));
    for (const privateValue of [
      terms.scope,
      terms.termsRecord,
      baseline.record,
      sheet.feedbackRecord,
      sheet.benefitRecord,
      row(3).id,
    ])
      expect(result).not.toContain(privateValue);
  });
  it('starts private, refuses overwrite, reads no observations after withdrawal and redacts validation errors', () => {
    const root = mkdtempSync(join(tmpdir(), 'pilot-test-')),
      dir = join(root, 'pilot');
    const args = (mode: string) => ['--import', 'tsx', 'ops/pilot-report.ts', mode, dir];
    try {
      execFileSync(process.execPath, args('init'));
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, 'terms.json')).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(join(dir, 'terms.json'), 'utf8')).status).toBe('proposed');
      expect(spawnSync(process.execPath, args('init')).status).not.toBe(0);
      const output = () => JSON.parse(execFileSync(process.execPath, args('report'), { encoding: 'utf8' }));
      for (const [file, v] of Object.entries({ terms, baseline, window: sheet }))
        writeFileSync(join(dir, file + '.json'), JSON.stringify(v));
      expect(output()).toMatchObject({ state: 'ready_for_owner_review', estimatedNetMinutes: 75 });
      writeFileSync(join(dir, 'window.json'), 'private-sentinel');
      const failed = spawnSync(process.execPath, args('report'), { encoding: 'utf8' });
      expect(failed.status).toBe(1);
      expect(failed.stderr).not.toContain('private-sentinel');
      rmSync(join(dir, 'baseline.json'));
      rmSync(join(dir, 'window.json'));
      for (const status of ['withdrawn', 'declined', 'proposed']) {
        writeFileSync(join(dir, 'terms.json'), JSON.stringify({ ...terms, status }));
        expect(output()).toEqual({ state: status, evidence: 'fixture', release: 'pending' });
      }
    } finally {
      rmSync(root, { recursive: true });
    }
  }, 30_000);
});
