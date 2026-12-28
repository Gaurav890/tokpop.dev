import { measureLanding } from './coverage-observations';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getDatabase } from './client';
import { context } from './tenant-authority';
import { enrollment } from './repository-preview';
import { member } from './repository-setup';
import { workerScope, openHeads, queueAdmission } from './admission';
import { decisionRepository, providerId } from '../lib/staging-github';
import { pinnedTree } from '../lib/decision-proof';
import { dependencyInventory, diffDependencies, type Tree } from '../packages/dependency-diff/src';
import { canonicalJson, gitOid } from '../packages/decision-contracts/src/shared';
import { hash } from '../lib/decision-catalog';
import { type Enrollment } from '../lib/preview-github';
import { reject, ServiceError, staged } from '../lib/staged-api';
import type { GitHubSession } from '../lib/auth';

type Repo = Awaited<ReturnType<typeof decisionRepository>>;
export type ReadRepo = (installation: string, repository: string) => Promise<Repo>;
const keys = (e: Enrollment) => [e.tenant, e.repository, e.repositoryEpoch ?? e.generation];
const where = 'tenant_id=$1 AND repository=$2 AND generation=$3';
const fetchTip = async (repo: Repo, e: Enrollment) =>
  gitOid.parse((await repo.read('/branches/' + encodeURIComponent(e.target))).commit?.sha);
const batchSize = 16;
type Merged = { number: number; head: string; merge: string; time: string };
type Pending = { before: string; last: string; pr: Merged };
type Snapshot = ReturnType<typeof dependencyInventory> & {
  last_complete?: { oid: string; items: ReturnType<typeof dependencyInventory>['items'] };
};
type Cursor = {
  inventory: Snapshot;
  cursor_oid: string;
  epoch: number;
  phase: 'idle' | 'walk' | 'apply';
  walk_tip: string | null;
  walk_next: string | null;
  depth: number;
  pending: Pending | null;
  due_at: Date;
  heads_checked_at: Date | null;
  target: string;
};
async function alert(
  tx: PoolClient,
  e: Enrollment,
  epoch: number,
  before: string,
  head: string,
  reason: string,
) {
  await tx.query(
    `INSERT INTO branch_alerts(tenant_id,repository,generation,epoch,before_oid,head_oid,reason,id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
    [...keys(e), epoch, before, head, reason, hash(canonicalJson([epoch, before, head, reason]))],
  );
}
function treeReader(repo: Repo, e: Enrollment) {
  const trees = new Map<string, Tree | null>();
  return async (oid: string) => {
    if (trees.has(oid)) return trees.get(oid)!;
    let tree: Tree | null;
    try {
      tree = (await pinnedTree(repo, oid, [], e.repository)).tree;
    } catch (error) {
      if ((error instanceof ServiceError && error.status !== 503) || error instanceof z.ZodError) tree = null;
      else throw error;
    }
    trees.set(oid, tree);
    return tree;
  };
}
const inventory = (tree: Tree | null) =>
  tree ? dependencyInventory(tree) : { manager: null, importers: [], items: [], issues: ['INCOMPLETE_TREE'] };

function observedInventory(tree: Tree | null, previous: Cursor): Snapshot {
  const next = inventory(tree);
  if (!next.issues.length) return next;
  const last = previous.inventory.issues.length
    ? previous.inventory.last_complete
    : { oid: previous.cursor_oid, items: previous.inventory.items };
  return { ...next, ...(last && { last_complete: last }) };
}

async function recoverOpenHeads(tx: PoolClient, e: Enrollment, repo: Repo) {
  const pulls = await openHeads(repo, e),
    k = keys(e);
  for (const p of pulls) {
    const changed = await tx.query(
      `INSERT INTO branch_open_heads(tenant_id,repository,generation,pr,head_oid,base_oid) VALUES($1,$2,$3,$4,$5,$6)
      ON CONFLICT(tenant_id,repository,generation,pr) DO UPDATE SET head_oid=excluded.head_oid,base_oid=excluded.base_oid,preview_pending=true
      WHERE branch_open_heads.head_oid<>excluded.head_oid OR branch_open_heads.base_oid<>excluded.base_oid`,
      [...k, p.number, p.head, p.base],
    );
    if (changed.rowCount)
      await queueAdmission(tx, e.tenant, e.repository, e.repositoryEpoch ?? e.generation, {
        kind: 'pull',
        number: p.number,
      });
  }
  const removed = await tx.query(
    `DELETE FROM branch_open_heads WHERE ${where} AND NOT(pr=ANY($4::integer[])) RETURNING pr`,
    [...k, pulls.map((p) => p.number)],
  );
  for (const r of removed.rows) {
    await queueAdmission(tx, e.tenant, e.repository, e.repositoryEpoch ?? e.generation, {
      kind: 'pull',
      number: r.pr,
    });
    await tx.query(
      `UPDATE policy_evaluations SET state='closed' WHERE tenant_id=$1 AND state='open' AND id IN
      (SELECT id FROM repository_previews WHERE ${where} AND pr=$4 AND ($5::timestamptz IS NULL OR created_at>=$5))`,
      [e.tenant, e.repository, e.generation, r.pr, e.reboundAt ?? null],
    );
  }
  await tx.query(`DELETE FROM branch_alerts WHERE ${where} AND reason='OPEN_HEAD_INVENTORY_UNAVAILABLE'`, k);
  await tx.query(`UPDATE branch_cursors SET heads_checked_at=now() WHERE ${where}`, k);
}
async function mergedAssociations(
  repo: Repo,
  e: Enrollment,
  oid: string,
): Promise<{ prs: Merged[]; issue: string | null }> {
  const unknown = { prs: [], issue: 'AMBIGUOUS_LINEAGE' };
  try {
    const list = await repo.read('/commits/' + oid + '/pulls?per_page=100');
    if (!Array.isArray(list) || list.length >= 100) return unknown;
    const candidates = list.filter(
      (r) => r.state === 'closed' && r.base?.ref === e.target && String(r.base?.repo?.id) === e.repository,
    );
    if (candidates.length > 12) return unknown;
    const prs: Merged[] = [];
    for (const c of candidates) {
      const number = Number(providerId(c.number)),
        p = await repo.read('/pulls/' + number);
      if (p?.number !== number || p.base?.ref !== e.target || String(p.base?.repo?.id) !== e.repository)
        return unknown;
      if (p.state !== 'closed' || p.merged !== true) continue;
      if (!Number.isFinite(Date.parse(p.merged_at)) || Date.parse(p.merged_at) > Date.now() + 1000)
        return unknown;
      prs.push({
        number,
        head: gitOid.parse(p.head?.sha),
        merge: gitOid.parse(p.merge_commit_sha),
        time: new Date(p.merged_at).toISOString(),
      });
    }
    return { prs: prs.sort((a, b) => a.number - b.number), issue: prs.length ? null : 'UNVERIFIED_PUSH' };
  } catch (error) {
    if ((error instanceof ServiceError && error.status !== 503) || error instanceof z.ZodError)
      return unknown;
    throw error;
  }
}

async function recordLanding(
  tx: PoolClient,
  e: Enrollment,
  epoch: number,
  before: string,
  head: string,
  prs: Merged[],
  issue: string | null,
  readTree: ReturnType<typeof treeReader>,
) {
  const a = await readTree(before),
    b = await readTree(head),
    diff =
      a && b ? diffDependencies(a, b) : { status: 'incomplete', changes: [], issues: ['INCOMPLETE_TREE'] };
  let outcome = 'unverified',
    run: string | null = null,
    decisions: (string | null)[] = [],
    reason = issue;
  if (diff.status !== 'complete' || diff.issues.length) {
    outcome = 'incomplete';
    reason = 'INCOMPLETE_TREE';
  } else if (!prs.length) {
    reason = reason ?? 'UNVERIFIED_PUSH';
  } else if (!reason) {
    // Only proof already published when GitHub recorded the merge can establish attribution.
    const earliest = prs.map((p) => p.time).sort()[0];
    const heads = [head, ...(prs.length === 1 ? [prs[0].head] : [])];
    const rows = (
      await tx.query(
        `SELECT DISTINCT ON (head_oid) * FROM admission_runs WHERE ${where}
      AND head_oid=ANY($4::text[]) AND evaluated_at<=$5 ORDER BY head_oid,evaluated_at DESC,id DESC`,
        [...keys(e), heads, earliest],
      )
    ).rows;
    const combined = rows.find((r) => r.head_oid === head && r.subject.kind === 'group');
    const eligible = (combined ? [combined] : rows).filter(
      (r) =>
        r.conclusion === 'success' &&
        r.app === e.app &&
        r.base_oid === before &&
        canonicalJson(r.proof.changes) === canonicalJson(diff.changes) &&
        r.proof.members.length === prs.length &&
        prs.every((p) => r.proof.members.some((m: Merged) => m.number === p.number && m.head === p.head)) &&
        (r.subject.kind === 'group' ? r.head_oid === head : prs.length === 1 && r.head_oid === prs[0].head),
    );
    const actual = eligible.find((r) => r.subject.kind === 'group') ?? eligible[0];
    if (actual) {
      outcome = diff.changes.length ? 'admitted' : 'verified_noop';
      run = actual.id;
      decisions = actual.proof.decisions;
    } else reason = 'NO_MATCHING_ADMISSION';
  }
  const normalized = {
    reason,
    prs: prs.map(({ number, head }) => ({ number, head })),
    merges: prs,
    inventory_complete:
      diff.status === 'complete' ||
      (diff.status === 'review' &&
        diff.issues.every((i) =>
          ['CLOSURE_CHANGED', 'NON_REGISTRY_CHANGE', 'UNCLASSIFIED_LOCK_CHANGE'].includes(i),
        )),
    measurements: await measureLanding(tx, e, epoch, prs, diff.changes, run),
    changes: diff.changes,
    issues: diff.issues,
    admission: run,
    decisions,
  };
  await tx.query(
    `INSERT INTO landed_changes(tenant_id,repository,generation,epoch,before_oid,landed_oid,outcome,record,observed_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,clock_timestamp()) ON CONFLICT DO NOTHING`,
    [...keys(e), epoch, before, head, outcome, normalized],
  );
  if (reason) await alert(tx, e, epoch, before, head, reason);
}
type Edge = { oid: string; parent_oid: string; depth: number };

// Queue attribution needs both the exact checked chain and GitHub's independent merge association.
async function landedGroup(
  tx: PoolClient,
  e: Enrollment,
  edges: Edge[],
  readAssociations: (oid: string) => ReturnType<typeof mergedAssociations>,
) {
  const eligible = (
    await tx.query(
      `SELECT DISTINCT ON(head_oid) head_oid,proof FROM admission_runs WHERE ${where}
    AND base_oid=$4 AND head_oid=ANY($5::text[]) AND app=$6 AND subject->>'kind'='group'
    AND proof ? 'groupPath' ORDER BY head_oid,evaluated_at DESC,id DESC`,
      [...keys(e), edges[0].parent_oid, edges.map((r) => r.oid), e.app],
    )
  ).rows;
  for (const candidate of eligible.sort((a, b) => b.proof.groupPath.length - a.proof.groupPath.length)) {
    const path: string[] = candidate.proof.groupPath;
    if (!path.length || path.at(-1) !== candidate.head_oid || path.some((oid, i) => edges[i]?.oid !== oid))
      continue;
    const associated = new Map<number, Merged>();
    let ambiguous = false;
    for (const oid of path) {
      const result = await readAssociations(oid);
      if (result.issue === 'AMBIGUOUS_LINEAGE') {
        ambiguous = true;
        break;
      }
      for (const p of result.prs) {
        if (
          !path.includes(p.merge) ||
          !candidate.proof.members.some((m: Merged) => m.number === p.number && m.head === p.head)
        ) {
          ambiguous = true;
          break;
        }
        associated.set(p.number, p);
      }
      if (ambiguous) break;
    }
    if (!ambiguous && associated.size === candidate.proof.members.length)
      return { length: path.length, prs: [...associated.values()].sort((a, b) => a.number - b.number) };
  }
  return null;
}
async function resetGap(
  tx: PoolClient,
  e: Enrollment,
  c: Cursor,
  tip: string,
  why: string,
  readTree: ReturnType<typeof treeReader>,
) {
  // Earlier epochs remain auditable. A broken first-parent chain cannot establish continuous coverage.
  const k = keys(e),
    epoch = c.epoch + 1;
  await alert(tx, e, epoch, c.cursor_oid, tip, why);
  await tx.query(`DELETE FROM branch_path WHERE ${where}`, k);
  await tx.query(
    `UPDATE branch_cursors SET epoch=$4,cursor_oid=$5,inventory=$6,pending=null,phase='idle',walk_tip=null,walk_next=null,depth=0,due_at=now()+interval '1 minute' WHERE ${where}`,
    [...k, epoch, tip, observedInventory(await readTree(tip), c)],
  );
}
export async function reconcileBranch(
  tenant: string,
  repository: string,
  connect: ReadRepo = decisionRepository,
  force = false,
) {
  staged('GITHUB_APP');
  staged('RECONCILE');
  providerId(tenant);
  providerId(repository);
  return getDatabase().transaction(async (tx) => {
    await context(tx, tenant);
    const l = await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1,21)) AS ok', [
      canonicalJson([tenant, repository]),
    ]);
    if (!l.rows[0].ok) return { state: 'busy' };
    const e = await enrollment(tx, tenant, repository);
    workerScope(e);
    const k = keys(e);
    let c = (await tx.query<Cursor>(`SELECT * FROM branch_cursors WHERE ${where} FOR UPDATE`, k)).rows[0];
    const job = (
      await tx.query(
        `SELECT o.delivery,i.normalized FROM github_outbox o JOIN github_inbox i USING(tenant_id,delivery) WHERE o.tenant_id=$1 AND i.normalized->>'repository'=$2 AND o.generation=$3 AND i.installation=$4 AND ($5::timestamptz IS NULL OR i.received_at>=$5) AND o.lane='reconcile' ORDER BY i.received_at,o.delivery LIMIT 1 FOR UPDATE OF o`,
        [tenant, repository, e.generation, e.installation, e.reboundAt ?? null],
      )
    ).rows[0];
    if (c?.phase === 'idle' && !force && !job && Number(c.due_at) > Date.now()) return { state: 'idle' };
    const repo = await connect(e.installation, e.repository);
    if (repo.owner !== tenant) reject(403, 'INVALID_SCOPE');
    const readTree = treeReader(repo, e);
    let tip: string;
    try {
      tip = await fetchTip(repo, e);
    } catch (error) {
      if (c && error instanceof ServiceError && error.status === 403) {
        await alert(tx, e, c.epoch, c.cursor_oid, c.cursor_oid, 'TARGET_UNAVAILABLE');
        await tx.query(`UPDATE branch_cursors SET due_at=now()+interval '1 minute' WHERE ${where}`, k);
        return { state: 'unavailable' };
      }
      throw error;
    }
    if (!c) {
      const setup = (
        await tx.query(
          `SELECT start_oid AS base FROM admission_targets WHERE ${where} AND target=$4 UNION ALL SELECT base_oid FROM repository_setup WHERE tenant_id=$1 AND repository=$2 AND generation=$5 AND ($6::timestamptz IS NULL OR checked_at>=$6) LIMIT 1`,
          [...k, e.target, e.generation, e.reboundAt ?? null],
        )
      ).rows[0];
      const prior = job?.normalized.base,
        baseline = setup?.base ?? (prior && !/^0+$/.test(prior) ? gitOid.parse(prior) : tip);
      const snapshot = inventory(await readTree(baseline));
      c = (
        await tx.query<Cursor>(
          'INSERT INTO branch_cursors(tenant_id,repository,generation,target,cursor_oid,inventory) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
          [...k, e.target, baseline, snapshot],
        )
      ).rows[0];
      if (snapshot.issues.length) await alert(tx, e, c.epoch, baseline, baseline, 'INCOMPLETE_BASELINE');
    }
    await tx.query(`DELETE FROM branch_alerts WHERE ${where} AND reason='TARGET_UNAVAILABLE'`, k);
    if (c.target !== e.target) reject(409, 'TARGET_CHANGED');
    if (!c.heads_checked_at || force || Date.now() - Number(c.heads_checked_at) >= 15 * 60000) {
      try {
        await recoverOpenHeads(tx, e, repo);
      } catch (error) {
        if (!(error instanceof ServiceError || error instanceof z.ZodError)) throw error;
        await alert(tx, e, c.epoch, c.cursor_oid, tip, 'OPEN_HEAD_INVENTORY_UNAVAILABLE');
      }
    }
    async function gap(cursor: Cursor, why: string) {
      if ((await fetchTip(repo, e)) !== tip) reject(409, 'TARGET_MOVED');
      await resetGap(tx, e, cursor, tip, why, readTree);
      return { state: 'gap' };
    }
    if (c.phase === 'idle' && tip !== c.cursor_oid) {
      c.phase = 'walk';
      c.walk_tip = tip;
      c.walk_next = tip;
      c.depth = 0;
      await tx.query(
        `UPDATE branch_cursors SET phase='walk',walk_tip=$4,walk_next=$4,depth=0 WHERE ${where}`,
        [...k, tip],
      );
    }
    if (c.phase === 'walk') {
      for (let i = 0; i < batchSize && c.walk_next !== c.cursor_oid; i++) {
        const oid = c.walk_next!;
        let parent: string | null;
        try {
          const commit = await repo.read('/git/commits/' + oid);
          if (commit.sha !== oid || !Array.isArray(commit.parents))
            throw new ServiceError(422, 'HISTORY_UNAVAILABLE');
          parent = commit.parents.length ? gitOid.parse(commit.parents[0]?.sha) : null;
        } catch (error) {
          if ((error instanceof ServiceError && error.status !== 503) || error instanceof z.ZodError) {
            return gap(c, 'HISTORY_UNAVAILABLE');
          }
          throw error;
        }
        if (!parent) {
          return gap(c, 'NON_FAST_FORWARD');
        }
        const inserted = await tx.query(
          `INSERT INTO branch_path(tenant_id,repository,generation,depth,oid,parent_oid) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
          [...k, c.depth++, oid, parent],
        );
        if (!inserted.rowCount) {
          return gap(c, 'HISTORY_UNAVAILABLE');
        }
        c.walk_next = parent;
      }
      c.phase = c.walk_next === c.cursor_oid ? 'apply' : 'walk';
      await tx.query(`UPDATE branch_cursors SET phase=$4,walk_next=$5,depth=$6 WHERE ${where}`, [
        ...k,
        c.phase,
        c.walk_next,
        c.depth,
      ]);
      if (c.phase === 'walk') return { state: 'processed' };
    }
    if (c.phase === 'apply') {
      if (c.walk_tip !== tip) {
        const cmp = await repo.read('/compare/' + c.walk_tip + '...' + tip + '?per_page=1');
        if (cmp.status !== 'ahead' || cmp.merge_base_commit?.sha !== c.walk_tip) {
          return gap(c, 'NON_FAST_FORWARD');
        }
      }
      const startingCursor = { ...c };
      const page = (
        await tx.query<Edge>(
          `SELECT oid,parent_oid,depth FROM branch_path WHERE ${where} ORDER BY depth DESC LIMIT $4`,
          [...k, batchSize + 11],
        )
      ).rows;
      const cache = new Map<string, ReturnType<typeof mergedAssociations>>();
      const associations = (oid: string) => {
        let v = cache.get(oid);
        if (!v) {
          v = mergedAssociations(repo, e, oid);
          cache.set(oid, v);
        }
        return v;
      };
      for (let i = 0; i < Math.min(page.length, batchSize); i++) {
        const r = page[i];
        if (r.parent_oid !== c.cursor_oid) reject(409, 'CURSOR_CHANGED');
        const group = !c.pending && (await landedGroup(tx, e, page.slice(i, i + 12), associations));
        if (group) {
          const slice = page.slice(i, i + group.length),
            head = slice.at(-1)!.oid;
          await recordLanding(tx, e, c.epoch, c.cursor_oid, head, group.prs, null, readTree);
          await tx.query(`DELETE FROM branch_path WHERE ${where} AND oid=ANY($4::text[])`, [
            ...k,
            slice.map((edge) => edge.oid),
          ]);
          c.cursor_oid = head;
          i += group.length - 1;
          continue;
        }
        const { prs, issue } = await associations(r.oid),
          single = prs.length === 1 ? prs[0] : null;
        if (c.pending && (!single || canonicalJson(c.pending.pr) !== canonicalJson(single))) {
          await recordLanding(
            tx,
            e,
            c.epoch,
            c.pending.before,
            c.pending.last,
            [c.pending.pr],
            'AMBIGUOUS_LINEAGE',
            readTree,
          );
          c.pending = null;
        }
        if (single) {
          c.pending = { before: c.pending?.before ?? r.parent_oid, last: r.oid, pr: single };
          if (single.merge === r.oid) {
            await recordLanding(tx, e, c.epoch, c.pending.before, r.oid, prs, issue, readTree);
            c.pending = null;
          }
        } else {
          await recordLanding(
            tx,
            e,
            c.epoch,
            r.parent_oid,
            r.oid,
            prs,
            issue ?? (prs.every((p) => p.merge === r.oid) ? null : 'AMBIGUOUS_LINEAGE'),
            readTree,
          );
        }
        c.cursor_oid = r.oid;
        await tx.query(`DELETE FROM branch_path WHERE ${where} AND depth=$4`, [...k, r.depth]);
      }
      c.phase = c.cursor_oid === c.walk_tip ? 'idle' : 'apply';
      if (c.phase === 'idle' && c.pending) {
        await recordLanding(
          tx,
          e,
          c.epoch,
          c.pending.before,
          c.pending.last,
          [c.pending.pr],
          'AMBIGUOUS_LINEAGE',
          readTree,
        );
        c.pending = null;
      }
      c.inventory = observedInventory(await readTree(c.cursor_oid), startingCursor);
      await tx.query(
        `UPDATE branch_cursors SET cursor_oid=$4,inventory=$5,pending=$6,phase=$7 WHERE ${where}`,
        [...k, c.cursor_oid, c.inventory, c.pending, c.phase],
      );
      if (c.phase === 'apply') return { state: 'processed' };
    }
    if (c.cursor_oid === tip && c.inventory.issues.length) {
      const retry = observedInventory(await readTree(tip), c);
      await tx.query(`UPDATE branch_cursors SET inventory=$4 WHERE ${where}`, [...k, retry]);
    }
    if ((await fetchTip(repo, e)) !== tip) reject(409, 'TARGET_MOVED');
    if (c.cursor_oid === tip && job)
      await tx.query('DELETE FROM github_outbox WHERE tenant_id=$1 AND delivery=$2', [tenant, job.delivery]);
    await tx.query(
      `UPDATE branch_cursors SET due_at=now()+interval '1 minute',walk_next=null,walk_tip=null,depth=0 WHERE ${where}`,
      k,
    );
    return { state: job || c.cursor_oid !== tip ? 'processed' : 'current', head: c.cursor_oid };
  });
}
export async function reconciliationStatus(user: GitHubSession, tenant: string, repository: string) {
  staged('RECONCILE');
  return getDatabase().transaction(async (tx) => {
    const m = await member(tx, user, tenant, repository),
      k = [tenant, repository, m.repository_epoch];
    const cursor =
      (
        await tx.query(
          `SELECT target,cursor_oid,inventory,epoch,phase,heads_checked_at,due_at FROM branch_cursors WHERE ${where}`,
          k,
        )
      ).rows[0] ?? null;
    if (!cursor) return { cursor: null, coverage: 'pending', landings: [], alerts: [] };
    const landings = (
      await tx.query(
        `SELECT landed_oid,before_oid,outcome,record,observed_at FROM landed_changes WHERE ${where} AND epoch=$4 ORDER BY observed_at DESC,landed_oid LIMIT 100`,
        [...k, cursor.epoch],
      )
    ).rows;
    const alerts = (
      await tx.query(
        `SELECT reason,before_oid,head_oid,created_at FROM branch_alerts WHERE ${where} AND epoch=$4 ORDER BY created_at DESC LIMIT 100`,
        [...k, cursor.epoch],
      )
    ).rows;
    const repairs = (
      await tx.query(
        `SELECT d.delivery,d.attempts,d.requested_at FROM delivery_repairs d WHERE d.tenant_id=$1 AND d.repository=$2 AND d.generation=$3
      AND NOT EXISTS(SELECT 1 FROM github_inbox i WHERE i.tenant_id=d.tenant_id AND i.delivery=d.delivery::uuid) ORDER BY d.requested_at DESC LIMIT 100`,
        k,
      )
    ).rows;
    return {
      cursor,
      coverage:
        alerts.length || cursor.inventory.issues.length
          ? 'partial'
          : cursor.phase !== 'idle'
            ? 'reconciling'
            : Date.now() - Number(cursor.due_at) > 120000
              ? 'stale'
              : 'current',
      landings,
      alerts,
      repairs,
    };
  });
}
