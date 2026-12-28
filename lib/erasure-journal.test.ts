import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, unlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { recordErasure, sealErasureJournal, verifiedErasureJournal } from './erasure-journal';
it('replays durable erasures once and rejects an incomplete restore checkpoint', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tokpop-erase-')));
  vi.stubEnv('TOKPOP_ERASURE_DIRECTORY', dir);
  vi.stubEnv('TOKPOP_ERASURE_JOURNAL_KEY', 'local-fixture-signing-key-32-characters');
  try {
    const first = recordErasure({ kind: 'workspace', tenant: '77' });
    expect(recordErasure(first.target)).toEqual(first);
    const manifest = sealErasureJournal();
    recordErasure({ kind: 'workspace', tenant: '78' });
    expect(verifiedErasureJournal(manifest)).toHaveLength(2);
    expect(() => verifiedErasureJournal({ ...manifest, files: [] })).toThrow('ERASURE_ARCHIVE_INVALID');
    const current = sealErasureJournal();
    expect(verifiedErasureJournal(manifest, current)).toHaveLength(2);
    expect(() => verifiedErasureJournal(current, manifest)).toThrow('ERASURE_WATERMARK_STALE');
    unlinkSync(join(dir, current.files.find((name) => !manifest.files.includes(name))!));
    expect(() => verifiedErasureJournal(manifest, current)).toThrow('ERASURE_ARCHIVE_INCOMPLETE');
    unlinkSync(join(dir, manifest.files[0]));
    expect(() => verifiedErasureJournal(manifest)).toThrow('ERASURE_ARCHIVE_INCOMPLETE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
});
