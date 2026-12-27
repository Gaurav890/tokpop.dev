import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import {
  comparison,
  evidenceDetail,
  publicLink,
  readPublicFilters,
  sampleEntries,
} from '../lib/public-decision-view';
import { DecisionResolver } from './ui/decision-resolver';
import AgentSetup from './integrations/agents/page';
import Evidence from './evidence/[[...cell]]/page';
vi.stubGlobal('React', React);
afterEach(() => vi.unstubAllEnvs());
it('replays the frozen public example and refuses private or untested filters', async () => {
  expect(readPublicFilters({ repository: 'private-owner/repo' })).toBeNull();
  expect(readPublicFilters({ runtime: ['22', '24'] })).toBeNull();
  expect(() => publicLink('private', 'sample')).toThrow();
  const reference = await comparison('24', 'sample');
  expect(reference).toEqual(await comparison('24', 'sample'));
  expect(reference?.action).toBe('select');
  expect(reference?.candidates.find((c) => c.status === 'excluded')?.reasons).toContain('ID_COERCION');
  expect((await comparison('22', 'sample'))?.action).toBe('review');
  expect(await comparison('other', 'sample')).toBeNull();
  expect(await evidenceDetail('example-r18', 'private')).toBeNull();
});
it('shows a failed requirement and a reproducible public link without installing a sample', async () => {
  vi.stubEnv('TOKPOP_DECISIONS', '1');
  const html = renderToStaticMarkup(await DecisionResolver({ runtime: '24', mode: 'sample' }));
  expect(html).toContain('Leading zeros were lost');
  expect(html).toContain('Reproducible public link');
  const untested = renderToStaticMarkup(await DecisionResolver({ runtime: '22', mode: 'sample' }));
  expect(untested).toContain('Review needed');
  expect(untested).toContain('Resolve the listed coverage or policy gaps.');
  const cell = sampleEntries[1].cells[0].evidence.cell;
  const detail = renderToStaticMarkup(
    await Evidence({ params: Promise.resolve({ cell: ['example-r18', cell] }) }),
  );
  expect(detail).toContain('Required behavior failed');
  expect(detail).not.toContain('npm install');
});
it('shows client and scope specific files, trust, verification and removal', async () => {
  vi.stubEnv('TOKPOP_DECISIONS', '1');
  for (const client of ['claude', 'codex'])
    for (const scope of ['project', 'user']) {
      const page = renderToStaticMarkup(
        await AgentSetup({ searchParams: Promise.resolve({ client, scope }) }),
      );
      expect(page).toContain('hooks remove --client ' + client + ' --scope ' + scope);
      expect(page).toContain(
        client === 'codex' ? 'hooks.json' : scope === 'user' ? 'settings.json' : 'settings.local.json',
      );
      expect(page.includes('/hooks')).toBe(client === 'codex');
    }
});
