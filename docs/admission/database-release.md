# Database release and legacy adoption

The supported test baseline is PostgreSQL 15.14. The application previously had two ways to initialize the same 11 public tables. The D02 release uses the existing Drizzle journal and leaves the historical migrations intact.

| Installation | Expected state | Release action |
| --- | --- | --- |
| Empty dedicated database | Empty public layout, empty or absent journal | `pnpm db:migrate` applies all reviewed SQL files |
| Drizzle `0000_slow_magneto` | `GENERATED ALWAYS AS IDENTITY` on the two numeric IDs, matching first journal row | Apply the device setup receipt migration and tenant authority migration |
| Drizzle `0001` | Both hashes and timestamps match the released files | Verify the catalog and apply tenant authority |
| Drizzle `0002` | All three journal entries and the reviewed row policies match | Verify the catalog and return the current revision |
| Legacy request bootstrap | `BIGSERIAL` with owned sequences on `daily_metrics.id` and `source_coverage.id`, legacy constraint names, with or without the device setup receipt | On a verified restore use `pnpm db:migrate --adopt-legacy`. Record the exact recognized prefix and apply any missing SQL |
| Known identity layout with missing journal rows | Catalog exactly matches a reviewed prefix | The same explicit adoption procedure applies |
| Partial, unknown or newer layout or journal | Unrecognized catalog signature, mismatched history or missing recorded objects | Transaction rolls back. Inspect the difference on a restored copy |

`db/release/history.json` records the reviewed file hashes and the two catalog fingerprints per revision (identity first, serial second). `catalog.sql` inventories public relation types, column types and defaults, constraints, indexes, user triggers and sequence settings, dependencies and ownership. The fingerprints omit data, sequence counters and role names. The original request DDL is a fixture under `db/fixtures/`. The serial path retains its historical permission to insert an explicit ID. Both v1 paths generate IDs when the application omits them.

Revision `0002_tenant_authority` adds account generations, personal consent requests, organizations, memberships, scoped grants and independent audit events. Existing accounts and unexpired personal tokens migrate together. Recreated accounts receive a fresh generation. Tenant tables enforce row-level security with transaction-local context. The runtime role must lack superuser and BYPASSRLS privileges. Issuing or using a client grant requires current membership and an unexpired repository-access record for the same installation generation. Provisioning and repository verification are reserved for D15.

## Release procedure

Use the database owner's connection for the release. The web role needs its existing v1 row and sequence permissions, `USAGE` on schema `drizzle` and `SELECT` on `drizzle.__drizzle_migrations`. `GET /api/live` checks the application process. `GET /api/health` reads the journal on each request and returns 503 when connectivity or version checks fail.

1. Confirm the environment, take a recoverable backup and rehearse with a restore. Inspect the catalog, row counts, sequence owners and next generated IDs. Establish whether the current installation has journal rows.
2. Run the release command with an explicit `DATABASE_URL`. An adoption requires the matching catalog and `--adopt-legacy`. Inspection, journal updates and DDL use one connection, one transaction and an advisory lock. Contention times out after ten seconds and permits a retry.
3. Start the application after the release succeeds. Verify readiness and old collector uploads with the runtime role. Roll back application code independently and preserve data. Review any schema correction as a forward migration.

Enable a new historical entry only after reviewing its SQL, journal metadata and catalog on both supported layouts. CI builds new databases for each test. For local verification set `TEST_POSTGRES_URL` to a disposable loopback PostgreSQL server's `postgres` database and run `pnpm test:postgres`.

## Environment verification still open

The Railway configuration names the previous repository slug. The actual service linkage, running PostgreSQL version, role grants, a restored production catalog, budget, backups and rollback owner require verification before any infrastructure cutover. D02 exercised synthetic databases only. Existing hosting and release automation require separate authorization before deployment.
