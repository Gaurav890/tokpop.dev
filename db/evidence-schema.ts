import { sql } from 'drizzle-orm';
import { pgPolicy, boolean, foreignKey, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

const time = (k: string) => timestamp(k, { withTimezone: true });
export const evidenceSnapshots = pgTable('evidence_snapshots', {
  digest: text('digest').primaryKey(),
  cell: text('cell').notNull(),
  bytes: text('bytes').notNull(),
  producer: text('producer').notNull(),
  observed: time('observed_at').notNull(),
  qualified: boolean('qualified').notNull(),
});
export const evidenceReviewers = pgTable('evidence_reviewers', { principal: text('principal').primaryKey() });
export const evidenceApprovals = pgTable(
  'evidence_approvals',
  {
    digest: text('digest')
      .notNull()
      .references(() => evidenceSnapshots.digest),
    principal: text('principal')
      .notNull()
      .references(() => evidenceReviewers.principal),
    reviewed: time('reviewed_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.digest, t.principal] }),
    pgPolicy('read_reviews', { for: 'select', using: sql`true` }),
    pgPolicy('independent_review', {
      for: 'insert',
      withCheck: sql`principal = session_user AND EXISTS (SELECT 1 FROM evidence_snapshots s WHERE s.digest = evidence_approvals.digest AND s.producer <> session_user)`,
    }),
  ],
);
export const evidenceReleases = pgTable('evidence_releases', {
  digest: text('digest')
    .primaryKey()
    .references(() => evidenceSnapshots.digest),
  published: time('published_at').notNull().defaultNow(),
  withdrawn: time('withdrawn_at'),
  reason: text('withdrawal_reason'),
});
export const evidenceCurrent = pgTable('evidence_current', {
  cell: text('cell').primaryKey(),
  digest: text('digest')
    .notNull()
    .references(() => evidenceReleases.digest),
});
export const evidenceDependents = pgTable(
  'evidence_dependents',
  {
    digest: text('digest').notNull(),
    evaluation: text('evaluation').notNull(),
    recheck: boolean('recheck').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.digest, t.evaluation] }),
    foreignKey({ columns: [t.digest], foreignColumns: [evidenceReleases.digest] }),
  ],
);
