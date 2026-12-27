import { expect, it } from 'vitest';
import { currentPull, previewDiff, publishNeutral } from './preview-github';
import { previewProvider, enrollmentFixture as scope } from '../db/fixtures/preview-provider';
it('reads pinned dependency objects from the base installation for forks and writes only a sanitized neutral check', async () => {
  const { state, repo } = previewProvider();
  state.fork = true;
  state.change = true;
  const pull = (await currentPull(repo, scope, 7))!;
  const diff = await previewDiff(repo, scope, pull);
  expect(diff.status).toBe('complete');
  expect(diff.changes.map((c) => c.name)).toEqual(['demo-parser']);
  await publishNeutral(repo, scope, pull, 'review');
  expect(state.writes[0]).toMatchObject({
    head_sha: pull.head,
    name: 'Tokpop / preview',
    conclusion: 'neutral',
  });
  expect(JSON.stringify(state.writes)).not.toContain('demo-parser');
  expect(state.reads.every((p) => p.startsWith('/') && !p.includes('://'))).toBe(true);
});
it('records incomplete trees, wrong object bytes and inaccessible forks without predicting a no-op', async () => {
  for (const key of ['truncated', 'corrupt', 'hidden'] as const) {
    const { state, repo } = previewProvider();
    state[key] = true;
    expect((await previewDiff(repo, scope, (await currentPull(repo, scope, 7))!)).status).toBe('incomplete');
  }
});
it('supersedes moved heads before publication and reconciles an ambiguous write', async () => {
  const { state, repo } = previewProvider();
  let pull = (await currentPull(repo, scope, 7))!;
  state.moveAfterTree = true;
  await previewDiff(repo, scope, pull);
  await expect(publishNeutral(repo, scope, pull, 'allow')).rejects.toThrow('HEAD_CHANGED');
  expect(state.writes).toHaveLength(0);
  pull = (await currentPull(repo, scope, 7))!;
  state.ambiguous = true;
  await expect(publishNeutral(repo, scope, pull, 'review')).rejects.toThrow('TIMEOUT');
  expect(await publishNeutral(repo, scope, pull, 'review')).toBe('22');
  expect(state.writes).toHaveLength(1);
});
