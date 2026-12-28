# Admission and recovery rehearsal

This record covers synthetic traffic, a GitHub provider double and disposable loopback databases. The operating owner and an independent reviewer must sign the incident record before D25 closes. Hosted installations, a production recovery objective and off-service backup retention still need their own evidence.

## Reproduce locally

Use the locked dependencies from the revision under review. For database drills set `TEST_POSTGRES_URL` to the administrative `postgres` database on an isolated loopback fixture cluster. Use a role that can create fixture databases. For backup commands set `TEST_POSTGRES_BIN` to a local PostgreSQL binary directory that contains the server and client programs. Keep production configuration out of the drill environment.

| Command | Scope and observations |
| --- | --- |
| `pnpm drill:resolver` | The in-process resolver handled 100 requests/s for 15 minutes (90,000, p95 2 ms) and 300 requests/s for one minute (18,000, p95 1 ms). Network transport and GitHub are outside this measurement. |
| `pnpm drill:admission` | The application queued a different head for each check. Its GitHub double alternated eligible and held changes. At 5 heads/s for one minute, all 300 results matched (p95 19 ms). At 20 heads/s for one minute, all 1,200 matched (p95 16 ms). |
| `pnpm test:postgres` | Exercises a metering write held by the database, an independent required check, eight competing workers, provider throttling, lost write acknowledgements, current policy withdrawals, billing retries and restoration after revocation. |
| `pnpm drill:pressure` | Exercises the intake transaction with 250 synthetic events/s for 30 minutes in two tenants and 60 run streams. All 4,500 batches were acknowledged, with 225,000 persisted events per tenant and zero gap records. Batch p95 was 78 ms against the 300 ms target. All 1,797 concurrent admission decisions matched their expected outcome (p95 17 ms). A final-schema smoke run accepted 2,000 events in eight seconds (batch p95 35 ms). |
| `pnpm drill:restore` | Backs up a disposable database, restores it into a fresh one, verifies migration history, then replays a withdrawal twice and checks the unaffected tenant. |
| `pnpm drill:pitr` | Starts an isolated cluster, makes a physical base backup, archives and encrypts its WAL, decrypts into a new cluster and recovers to a named restore point. On PostgreSQL 15 the rehearsal used three encrypted WAL segments, preserved the earlier marker, excluded the later commit and reapplied the post-backup withdrawal. The final local recovery phase took 496 ms. Keys and clusters are disposed of when the drill finishes. |
| `pnpm build` followed by `pnpm drill:browser` | Runs a local web server and private synthetic sessions. An existing Chromium binary can be selected with `CHROMIUM_BIN`. Checks the dashboard entry, mobile layout, keyboard refresh, role-scoped billing and exports, a verified result and journaled revocation. Checkout stays disabled. |

## Independent storage rehearsal

Run `pnpm drill:pitr --off-service` with `TEST_POSTGRES_BIN` and a local Docker engine containing `postgres:18.7`. The fixture stores the encrypted base backup, WAL and erasure records on one disposable volume. A second volume holds the keys, archive inventory and current withdrawal watermark. After removing the original fixture storage, fresh readers recover both sets. The recovery verifies every ciphertext filename and digest, the exact migration revision, an unaffected tenant, the named restore boundary and replay of the later withdrawal twice. Removing the post-backup journal entries must block reopening.

On the staging-based ninth delivery, three WAL segments recovered revision `0032_billing_event_retries`. The measured recovery point was 2.236 seconds before simulated loss. Restoring through withdrawal reconciliation took 5.712 seconds. Both volumes retained their copies immediately before day 35, expired them at the deadline and stayed empty on a repeated sweep using an advanced fixture clock. The earlier directory-only control recovered the same revision.

The volumes share a local Docker engine. Real storage isolation, custody, wall-clock retention and a regional recovery objective still require operating evidence. The operating lead and a second reviewer should attach the same revision, incident timeline, storage evidence, observed recovery point, recovery time and erasure result to their usual private incident record and sign it there.

## Incident rehearsal and sign-off

1. The incident lead records the fixture tenant, revision, start time and affected operations. Freeze new installations, purchases and publication. Preserve the last effective policy and eligible revocations. Record delayed or unknown decisions for operators.
2. For a provider timeout, leave the required check held, honor the retry window and reconcile the current head after service recovers. Inspect the prior check identity before retrying a write whose acknowledgement was lost. The regression suite verifies a single check and the expected final decision.
3. For a meter outage, check repository admission independently, retry the same batch identity, inspect acknowledged ranges and apply a revision. Duplicate billing deliveries also use a stable identity. A failed billing event is deferred while unrelated events continue.
4. For storage recovery, select the target recovery point. Restore into isolation, validate migration fingerprints, verify both the backup and current independently held manifests, replay the erasure journal including newer entries, and check one affected and one unaffected tenant. Record the recovered point and elapsed time before admitting traffic.
5. For a protected cancellation, the repository administrator removes the required context in GitHub. The owner requests release and the service verifies both classic protection and effective rulesets. Keep a failed required check visible until that verification succeeds.
6. Record any incorrect decision, missing write, unexpected disclosure, retry backlog or missed objective. Keep the rollout frozen while the responsible owner investigates. Repeat the affected drill and attach its revision and result before considering a release.

| Release record | Status |
| --- | --- |
| Incident lead, independent reviewer and signed revision | Awaiting assignment and signatures |
| Hosted installation, required-rule and queue rehearsal | Deferred by the owner |
| Off-service encrypted backup retention, independent keys, recovery point and regional recovery time | Awaiting operating evidence |
| Pilot participation, paid canary and production authorization | Awaiting separate decisions |

[Admission operations](staged-admission.md) · [Metering release evidence](../metering/release-evidence.md)
