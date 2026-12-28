# Tokpop implementation checklist

The first delivery covers D01, D02, D03 and M01. The reference is the v3 PRD dated 26 December 2026. GitHub main and the specification both point to `f40ebf75e207d245714208e0706b4a4477d3b913`. The previous local sharing branch at `d907a0e1` has the same source tree. Baseline verification passed 260 repository tests and all 16 capture example tests. The example receipt and Decision Lab smoke checks passed separately.

## Repository review

| Area | Reuse | Modify | Build |
| --- | --- | --- | --- |
| Personal activity | `packages/cli`, its scheduler, v1 daily metrics, `lib/token-ledger.ts`, profile scoring, cards, comparison consent and both storage modes | Share pure counter parsing in M02 after installed-package parity. Split `DashboardDemo` from `app/page.tsx` in D04. | A separately installed decision client and explicitly started integration runs |
| Web and identity | Existing Next routes, GitHub sign-in, private backend fetch and personal settings | Extend navigation, isolate personal grants and verify current workspace authority | Public resolver and evidence views, organization reviews, repository onboarding and private receipts |
| Database and operations | `pg`, Drizzle schema, the two recorded SQL migrations and existing v1 data | Reconcile both legacy installations and replace request-time initialization with release migrations and read-only readiness | Tenant-bound policy, grants, audit, outbox, run and billing tables in subsequent orders |
| Decisions and delivery | Workspace conventions, TypeScript, Vitest and CI | Expand CI to cover route discovery and a disposable database | Versioned contracts, dependency diff readers, independent CSV evidence, resolver, GitHub App and reconciliation workers |
| Measurement | Existing source readers, coverage labels and synthetic acceptance arithmetic | Normalize dedicated events before the daily aggregate in a separately authorized reader | Typed run ledger, independent application proof, charge matching and cost reporting |

## First delivery

- [x] D01 — `packages/cli/test-fixtures/parity/` freezes both manifests and the one-million-token daily batch. The installed CLI and copied scheduler reproduce it. `lib/legacy-surfaces.test.tsx` exercises both storage modes, profile privacy, comparison opt-in, sharing and four dashboard states. All six new parity tests pass.
- [x] D02 — The 12 disposable PostgreSQL tests cover a clean install, both historic layouts, lock contention, rollback, drift, journal checks and old signed uploads. The app-route sentinel passed. [Release inventory and outstanding environment verification](docs/admission/database-release.md).
- [x] D03 — [Decision contract and acceptance matrix](docs/admission/contract.md). Strict decision, change and admission parsers and eleven contract tests pass on the versioned synthetic vectors.
- [x] M01 — [Metering contract, error catalog and data map](docs/metering/contract.md). Versioned schemas and synthetic replay cover duplicate events, corrections, attempts, partial data, subscription scope and independent delivery proof. The data map is ready for owner review. Live adapter certification belongs to M03 and M12.

First delivery committed locally as `c5cc95a`. The M01 data-map review is still open.

## Second delivery

- [x] D04 — Moved the activity dashboard and sidebar into reusable UI components, retained the card homepage at /card, and reserved disabled decision routes. All 17 focused navigation, route and dashboard tests passed.
- [x] D05 — Added tenant memberships, repository-bound grants, row policies and independent audit events. Personal consent is server-bound and single-use. All 18 disposable PostgreSQL tests passed, including cross-tenant access, installation generations, concurrent redemption, concurrent owner deletion, revision and stale-session checks.
- [x] D06 — Added the npm v2/v3 manifest and lock reader. Five focused npm tests passed, including canonical add/remove snapshots, lock-only updates, unclassified lock movement, origin and closure changes, and missing or ambiguous locks.
- [x] D07 — Verified a frozen Tokpop workspace with 93 reachable packages, link isolation, the peer-qualified next identity, overrides, patch bytes, importer membership and lock-only fflate movement. Four pnpm tests and five npm tests passed, including byte-for-byte agreement between equivalent tree representations. [Reader contract](docs/admission/dependency-diff.md).
- [x] D08 implementation — Froze 100 original parent cases with 20 restricted bodies. All 11 evidence checks passed with the restricted partition supplied. Three pinned candidate adapters also ran the 80 public parents three times each. Independent human review, corpus independence approval and production qualification remain open. [Suite and custody](docs/admission/csv-evidence.md).
- [x] M02 — Extracted counter projection, daily compatibility, sealed-event deduplication, deltas and decimal valuation. The locally packed 0.2.4 candidate and copied scheduler reproduced the frozen 0.2.3 activity batch apart from the release version. The hosted install command remains pinned to 0.2.3.

Second delivery committed locally as `3b18ef7`.

## Third delivery

- [x] D09 implementation — Staged the three frozen parser versions on two digest-pinned Linux runtimes, ran external grading, and tested immutable snapshot storage, independent approvals, eligibility expiry and withdrawal. The genuine suite awaits independent corpus and methodology review. [Worker and publication](docs/admission/evidence-worker.md).
- [x] D10 — Published rules intersect across enterprise, organization and repository scopes. Draft simulation covers hypothetical and retained evaluations. The active evaluator ignored drafts, and competing publications produced one new revision and one HTTP 409. [Policy API](docs/admission/staged-foundations.md).
- [x] D15 implementation — The private App registration configuration, owner-bound one-use callback, installation inventory, raw signature verification, durable inbox and fenced invalidation are implemented. Unknown installations, invalid signatures, duplicate deliveries and suspension passed the fixture checks. The hosted rehearsal is scoped to one owner, organization and repository. A real provider installation is open. [Installation flow](docs/admission/staged-foundations.md).
- [x] M03 — Explicit file readers cover dedicated Claude, exec JSON and App Server sessions. Seven file-based regressions cover duplicate finals, retries, model changes, cache tiers, limits, children, resets, truncation and substituted files. [Supported inputs](docs/metering/dedicated-intake.md).
- [x] M04 — Scoped device and run grants, lease renewal and idempotent intake passed PostgreSQL integration tests. The tests cover cross-tenant reads, duplicate batches, event revisions, partial rollback, quarantined conflicts, gaps, revocation, tombstones, quotas and account deletion. [Run intake](docs/metering/dedicated-intake.md).

This delivery includes all five implementations. Pushes to the staging branch run the application, route and PostgreSQL CI jobs. The team-protected Vercel staging frontend calls the Railway staging API and its private PostgreSQL database. [Staging configuration and verification](docs/staging.md).

Third delivery committed as `79a0a47` and pushed to `staging`. [All four CI jobs passed](https://github.com/Gaurav890/tokpop.dev/actions/runs/52081953861).

## Fourth delivery

- [x] D11 — Deterministic multi-profile selection, admission, explanations, pinned evidence and replay.
- [x] D12 — Approved public evidence, browser-confirmed device links, idempotent private decisions and PR bindings with a durable check queue.
- [x] D13 — Standalone client installed and executed from its tarball outside the repository. Verified public evidence refresh, pinned Git prechecks, device linking and removal.
- [x] D14 — Three read-only local tools, reviewed hook plans, native denial, correction and removal.
- [x] M05 — Foreground capture, pause, resume, retry, switch, preview, per-run browser consent, transactional sharing, revocation and local purge.

### Fourth-delivery verification

| Check | Result |
| --- | --- |
| Application and package suites | 367 tests passed across 67 files on Node 22.13.0. The route suite passed all 14 tests, including one discovery sentinel. |
| Database | 25 integration tests passed on PostgreSQL 15.14 and 25 on PostgreSQL 18.7. Fresh and historic layouts reached `0011_scoped_link_capabilities`. The suite includes capability isolation, concurrent one-use exchanges, expired receipt replay, PR proof, rate budgets, consent, exact-preview upload and revocation. |
| Build and static checks | Frozen install, TypeScript, Drizzle snapshot check and Next.js release build passed. Lint reported one existing navigation warning. The npm public advisory query returned zero matches across the 130 public production dependency names checked. |
| Packaged client | The tarball installed offline outside the monorepo with zero runtime dependencies. The installed binary inspected a separate project and captured, previewed and purged both synthetic session formats. |
| Native clients | Claude Code 2.1.358 and Codex CLI 0.180.0-alpha.5.1 passed denial, correction and removal on macOS 26.5 arm64 and in a network-isolated Linux x86-64 container. Both used local scripted providers. The native hook review menu handled trust. |
| Hosted staging | Vercel marked fourth-delivery commit `f145c19` ready on the staging alias. Railway staging reached `0011_scoped_link_capabilities`. GitHub main remained at `f40ebf7`. [Protected staging site](https://tokpop-staging.vercel.app) |

Fourth delivery committed as `f145c19` and pushed to `staging`. All four [CI jobs](https://github.com/Gaurav890/tokpop.dev/actions/runs/52087665281) passed. Vercel serves that revision. Railway applied `0011_scoped_link_capabilities`. All eleven guarded routes passed and the signed-in staging frontend returned database readiness. [Commands, scope and release gates](docs/admission/decision-client.md).

## Third-delivery verification

| Check | Result |
| --- | --- |
| Clean install and build | Frozen offline install passed on Node 22.13.0 and pnpm 9.15.9. Typecheck passed. The local release build generated 45 static pages. |
| Application and package tests | 347 tests passed across 60 files with the restricted evidence partition supplied. The route-discovery check found exactly one passing sentinel. |
| Database release and integration | All 23 tests passed on PostgreSQL 15.14 and all 23 passed on PostgreSQL 18.7. Fresh and historic installations reached revision `0008_run_account_lifecycle`. Drizzle snapshot validation passed. |
| Lint and dependency audit | Zero lint errors and one existing settings navigation warning. The production dependency audit reported no known vulnerabilities. |
| Isolated CSV worker | Six parser/runtime combinations completed 1,800 measured cases. The affected Node 24 cell completed another 300 in smaller batches. The longest corrected job took 37.32 seconds. Immutable receipt storage, approval, publication, expiry and withdrawal were exercised with synthetic reviewers. [Execution receipts](docs/admission/evidence-run.json). |
| Installation rehearsal | Seven loopback HTTP checks exercised the optional fixture mode. Database tests verified owner-only sign-in, concurrent provisioning, single-use installation state, repository scoping and signed webhook handling using synthetic identities. |
| Hosted staging | The paired release passed all eleven Railway route checks. The Vercel staging homepage and example image rendered in a signed-in browser, and database readiness returned OK through the frontend. The preceding Railway build also passed desktop and mobile navigation at 390 and 1280 px. [Deployment and staging instructions](docs/staging.md). |

Open acceptance items include independent human review of the CSV corpus and methodology, a real GitHub App installation against a named test organization and repository, metering owner review and provider certification and a restored-production database rehearsal. Production deployment, billing activation and live user telemetry are disabled.

## Second-delivery verification

The complete suite ran from a clean source copy on Node 22.13.0 and pnpm 9.15.9. All test records, user sessions and database instances were synthetic.

| Check | Result |
| --- | --- |
| `pnpm install --offline --frozen-lockfile` | Passed for all ten workspace projects |
| `pnpm test` | 327 passed across 54 files |
| `pnpm test:postgres` on PostgreSQL 15.14 | 18 passed. Both historic layouts and a fresh database reached the same release. A restricted role enforced tenant isolation. |
| `pnpm db:migrate` and `pnpm exec drizzle-kit check` | All three migrations applied to a fresh browser-test database. Snapshot metadata passed. |
| `pnpm test:app --reporter=json` | The CI assertion found exactly one passed discovery sentinel |
| `pnpm test:evidence` with `TOKPOP_CSV_HOLDOUTS` | 11 passed. Verified all 100 frozen parent commitments and the pinned candidate inputs. Candidate smoke testing used public inputs only. |
| `node packages/usage-core/build-collector.mjs --check` | Both distributable daily modules match the canonical source. The 0.2.3 archive from `c5cc95a` and the local 0.2.4 candidate each passed the installed-package and scheduler test. |
| `pnpm typecheck`, `pnpm build`, and `pnpm audit --prod --audit-level=moderate` | Passed. The local production build generated 41 static pages. |
| `pnpm lint` | Zero errors and one existing internal-navigation warning at `app/settings/privacy/settings-form.tsx` |
| Chromium against the loopback build | Guest and member dashboards, /card, five disabled routes, legacy MCP, mobile settings, scope-specific consent, one successful concurrent token exchange, and stale-session handling passed. External browser requests were blocked. |

Outstanding acceptance includes independent review of the CSV parents and their provenance, owner review of the metering data map, hosted CI and a restored-production database rehearsal. At the close of the second delivery, the next orders were D09 (evidence worker), D10 (policy), D15 (installation foundations), M03 (dedicated readers) and M04 (run intake). Evidence publication depends on independent review and worker isolation.

## First-delivery verification

Release checks ran on a clean source copy with Node 22.13.0 and pnpm 9.15.9. The copied source includes the delivery diff and excludes unrelated local exports. The CI PostgreSQL service is pinned to the same 15.14 engine exercised locally. Hosted Actions and production environment checks remain pending.

| Check | Result |
| --- | --- |
| `pnpm install --offline --frozen-lockfile` using the populated package store | Passed |
| `pnpm test` | 298 passed across 48 files, including the 260 baseline tests |
| `pnpm test:contracts` | 23 passed, included in the 298 |
| `pnpm test:app --reporter=json --outputFile=routes.json` | The CI assertion found exactly one passed route-discovery sentinel |
| `pnpm test:postgres` with a disposable `TEST_POSTGRES_URL` | 12 passed, including live read-only readiness, both storage modes and rejection before snapshot persistence |
| `pnpm db:migrate` against a fresh disposable database | Applied both historic revisions under the release lock |
| `pnpm typecheck` and `pnpm build` | Passed. The local production build generated 38 static pages. |
| `pnpm lint` | Zero errors. One existing navigation warning at `app/settings/privacy/settings-form.tsx:22`. |
| `pnpm audit --prod --audit-level=moderate` | The baseline reported two affected `semver` resolutions. The lockfile now uses compatible patches 6.3.2 and 7.8.6. The production audit passed. [Registry advisory](https://github.com/advisories/GHSA-rfgr-cjwv-66j6). |
| `node --test capture/capture.test.mjs`, `node capture/demo.mjs`, `node design/lab-smoke.cjs` from the extracted handoff | All 16 example tests, receipt arithmetic and Decision Lab checks passed |
| Chromium against `pnpm start` on loopback with a synthetic session | Signed-out and signed-in dashboard, share, opted-in comparison, mobile privacy and database readiness passed. The browser test blocked external HTTP requests. |

The handoff stays outside the repository. New decision and metering code has no production entry point, reader or publisher in this delivery. Production deployment, billing activation and live user telemetry require explicit authorization.

## Fifth delivery

- [x] D16 implementation — Verified pinned objects, inaccessible forks, incomplete trees, superseded heads, sanitized neutral checks and recovery after a lost provider acknowledgement. Hosted GitHub App verification is open.
- [x] D17 implementation — Public filters reproduce the frozen example, a missing or withdrawn cell abstains, and the setup guide follows the selected native client and scope. The existing card remains at /card.
- [x] D18 implementation — Owner-only installation resume, current-base inventory classification, 14-day previews and effective rule verification. Pagination, missing source, queue-only, unknown bypass visibility, stale observations and cross-tenant access passed fixture checks.
- [x] D19 implementation — Repository policy editing, 30-day draft simulation, private review and audit endpoints, and one-item exceptions. Database tests reject self-review, changed evidence, stale/shared heads and duplicate dispositions. A mandatory failure invalidates the exception.
- [x] M06 implementation — Immutable, effective-dated catalogs and decimal valuation for sealed dedicated runs. All three reader variants reproduced the $0.42 first attempt and $0.24 repair, including duplicate and correction handling. The actual charge stays unknown until reconciliation. [Local valuation](docs/metering/dedicated-intake.md#local-valuation)

### Fifth-delivery verification

| Check | Result |
| --- | --- |
| Application and packages | 385 tests passed across 71 files. A separate run passed all 17 route tests, including the readiness discovery sentinel. |
| Database | All 31 integration tests passed on each of PostgreSQL 15 and 18. Fresh and historic layouts reached `0019_preview_tenant_policies`. Tests exercised queue recovery, binding expiry, append-only verifier history, tenant isolation for the application table owner, simulation before publication, concurrent reviews and private rates. |
| Static checks and build | The frozen install, TypeScript check, Drizzle snapshot check and Next.js release build passed. Lint reported one existing navigation warning in the privacy settings form. |
| Browser | At 390px and 1280px, the resolver, passing and failing evidence, setup and original card rendered without horizontal scrolling. A synthetic owner opened an authorized repository, created, simulated and published a fixture policy, read its audit, and was denied another tenant's workspace. |
| Distribution | The standalone CLI 0.1.1 tarball installed and ran offline outside the workspace. The installed binary captured two synthetic attempts and reproduced the pinned $0.66 estimate offline. An interrupted attempt retained partial coverage. [Distribution checksums](docs/admission/decision-client.md#verified-distribution) |

The fifth delivery was committed as `7850321` and pushed to staging. All four CI jobs and eleven Railway smoke checks passed. The protected Vercel frontend returned database readiness, and Railway reached `0019_preview_tenant_policies`. Preview, billing and upload gates are closed. Verification with a real non-production GitHub App installation and independent approval of the evidence corpus remain open. [Preview operations](docs/admission/repository-preview.md) · [Staging verification](docs/staging.md#verified-staging-release)

## Sixth delivery

- [x] D20 implementation — A repository owner can stage the separate App-sourced admission context. Local canaries verified failure, correction, strict ancestry, group membership, combined tuple conflicts, shared heads and recovery after a lost write acknowledgement.
- [x] D21 implementation — Local fixtures recovered a lost push and missing open PR, coalesced rebased and queued integrations, bounded native redelivery under the original identity, and retained inventory and owner notices for gaps.
- [x] Enrollment isolation — Switching targets, switching back and reinstalling under a new App installation each require new staging and start an independent history. Reauthorizing the same active enrollment preserves its cursor and delivery recovery window.
- [ ] Hosted App installation, strict-rule and queue canaries — Deferred by the owner. All D20 and D21 verification used local fixtures.

### Sixth-delivery verification

| Check | Result |
| --- | --- |
| Application and packages | 389 tests passed across 71 files. All 18 route tests passed in a separate run, including the CI discovery sentinel. |
| Database | 42 integration tests passed on each of PostgreSQL 15 and 18. Fresh and historic layouts reached `0023_repository_enrollment_epochs`. The tests recovered a completely dropped push, deduplicated its later signed delivery, verified original-GUID repair limits and resumed a 36-commit history walk. |
| Build and distribution | The frozen install, TypeScript check, Drizzle snapshot check, standalone CLI installation smoke test and Next.js release build passed. Lint reported zero errors and one existing navigation warning in the privacy settings form. |
| Browser | At 390px and 1280px, a synthetic owner and reviewer opened the private check details and landed inventory. Owner-only canary controls, a direct-push notice, anonymous denial and cross-tenant denial were verified against the loopback build. |

The sixth delivery was committed as `caf8af0` and pushed to staging. All four CI jobs, eleven Railway HTTP checks and protected Vercel database readiness passed. Production deployment, billing activation and live telemetry remain disabled. [Staging release](docs/staging.md#verified-staging-release) [Admission and reconciliation operations](docs/admission/staged-admission.md)

## Seventh delivery

- [x] D22 — Organization coverage, filtered drilldown, reviewer measurements, time to fix and explicit history gaps. The local 100-choice fixture and protected-branch replay passed. [Coverage definitions](docs/admission/coverage.md)
- [x] M07 — Owner-registered assertions are pinned at run creation. Protected delivery, remapped trees, provider deadlines, failed checks, later reversals and evidence withdrawals are verified with local fixtures. [Delivery proof](docs/meter/delivery-proof.md)
- [ ] Hosted App canaries — Deferred by the owner.

### Seventh delivery verification

| Check | Result |
| --- | --- |
| Coverage | The 100-choice fixture produced 60 early, 20 at review, 5 approved exceptions and 15 unmatched. The same filters governed counts and both drilldown pages. A second repository verified access isolation. Lost history preserved known counts and withheld affected percentages. |
| Delivery proof | An independent App failure followed by a repair remained auditable. A changed final tree required a fresh assertion. An identical-tree queue remap verified the registered workflow, job and expected test. Provider event times controlled the 14-day window. Reversals, security withdrawals and mature retention had separate outcomes. |
| Regression | 393 application and package tests passed across 72 files. A separate run passed all 19 route tests, including the discovery sentinel. All 49 integration tests passed on each of PostgreSQL 15 and 18. Both fresh and legacy layouts reached `0025_trusted_run_assertions`. |
| Build and interface | TypeScript, Drizzle snapshots, the standalone CLI installation smoke test and the optimized Next.js build passed. Lint reported one existing navigation warning in privacy settings. Chromium checked private owner and reviewer flows, anonymous and cross-tenant denial, filters, review measurements and delivery proof at 390px and 1280px. |

### PR #41 review fixes

- [x] M07 uses the registered workflow's push or merge-queue revision. A pull-request head alone leaves delivery unverified. A previously cached workflow claim returns to unknown until the worker checks it again.
- [x] M07 records the GitHub job's own run attempt and preserves failed checks alongside successful retries, including attempts with equal completion timestamps.
- [x] D22 dates a coalesced landing by its last member merge. M07 uses the same timestamp when checking reversals against the 30-day deadline.
- [x] Five database regressions cover PR merge trees, workflow retries, cached claims, midnight UTC and the durability deadline. All 54 integration tests passed on both PostgreSQL 15.14 and 18.7. Fresh and legacy layouts reached `0026_assertion_workflow_attempts`.
- [x] The clean public checkout passed 391 application and package tests, all 19 route tests, the production dependency audit, type checking, migration snapshot checks, the standalone client smoke test and the optimized application build. Two additional CSV checks require the restricted fixture. Lint reported one existing navigation warning in privacy settings.

The coverage, run-proof and optional Actions-read gates default to zero. The staging release checklist and deployment evidence are tracked on [PR #41](https://github.com/Gaurav890/tokpop.dev/pull/41).

## Eighth delivery

Started from staging `90958e2`. This delivery uses synthetic accounts and disposable databases.

- [x] D23 — Test-only subscriptions, verified invoices and reversals, serialized slot limits, retained-target confirmation, failed-renewal recovery and safe check removal. A failed event yields to other accounts. Reactivation preserves protected targets.
- [x] D24 — Membership-scoped export, revocation, 30-day workspace purge and restore reconciliation. An independently held signed manifest detects missing post-backup withdrawals. Protected organization audit and financial records survive a personal withdrawal.
- [ ] D25 — Resolver load, application admission, provider faults, encrypted point-in-time recovery and logical restore passed locally. Operations still needs an independent signed incident record and evidence of off-service backup retention and recovery. [Operating rehearsal](docs/admission/operating-rehearsal.md)
- [ ] D26 — Pilot terms, baseline and reviewer annotation fields are prepared. Participant acceptance, measured objections and written pilot outcomes require a consenting cohort. [Pilot intake](docs/admission/preview-pilot.md)
- [x] M08 — Signed provider and dedicated CI statements, fractional amounts, credits across periods, statement revisions and clearly unassigned amounts. Imports and consent-bound allocations use synthetic finance fixtures.
- [x] M09 — Activity can start local tracking. Authenticated receipts and exports distinguish proof, estimates, partial charges and settled amounts. Grant revocation clears the reader. [Receipt operations](docs/metering/receipts.md)
- [x] M10 — Fixed private cohorts, sparse or incomplete comparisons and signed economic qualification and rollback. The offline research reviewer checks separately approved windows, current consent, public artifacts, minimum diversity and overlapping releases. The standard selector stays active.
- [x] M11 — Local tests verified isolation, erasure, held admission during a metering outage and retry recovery. The 30-minute drill accepted 450,000 events across two tenants with no recorded gaps and 1,797 concurrent admission decisions checked. Batch acknowledgement p95 was 78 ms against a 300 ms target.
- [ ] M12 — The local proof pack reproduces the two-attempt fixture, hashes its inputs and withholds prices and proof when evidence is missing. Captures on both pinned clients, blinded independent review, matched source evidence and D25 sign-off are pending. [Release evidence](docs/metering/release-evidence.md)
- [ ] D27 and D28 — Hosted App canaries remain deferred. A participant-approved paid canary and subsequent GA review depend on D25, D26 and M12.

### Eighth-delivery verification

| Check | Local result |
| --- | --- |
| Application and routes | 402 tests passed across 78 files. A separate run passed all 20 route checks including the discovery sentinel. The optional restricted CSV holdout test was skipped. |
| Database | 68 integration tests passed on PostgreSQL 15.14 and all 68 passed on 18.7. The six additive migrations through `0032_billing_event_retries` have verified fresh and legacy fingerprints on both versions. |
| Build and distribution | Frozen lockfile, type checking, migration snapshot checks, optimized Next.js build and standalone CLI installation smoke passed. The production dependency audit reported no known vulnerabilities. Lint reported one existing navigation warning in the privacy settings form. |
| Browser | At 375px, the synthetic owner and reviewer used the dashboard tracking entry, private cost and billing views, keyboard refresh and CSV export. A reviewer was denied invoice export. The signed-out and revoked views withheld the receipt. The test verified the durable withdrawal entry. |
| Recovery | Logical restore to the latest migration, physical point-in-time recovery from an encrypted base backup and three encrypted WAL segments, and repeat replay of a post-backup withdrawal passed. The restore verified the independently retained manifest and an unaffected tenant. |
| Metering load | At 250 events/s for 30 minutes, 60 streams submitted 4,500 acknowledged batches. Both tenants stored 225,000 events. Admission p95 was 17 ms. A follow-up smoke test on the final schema passed with 2,000 events and eight admission checks. |
| Metering evidence | `pnpm proof:meter` checked 11 inputs, 270,000 observed tokens and USD 0.72 in synthetic estimated charges. With price and proof inputs withheld, the report returned unknown proof and no amount. |

## Ninth delivery

Started from staging `89d847e`. Hosted canaries and release activation remain pending.

- [ ] D25 — An isolated archive rehearsal now restores from independent local storage for ciphertext and recovery material. The original database storage is discarded. Independent operating sign-off and evidence from the actual off-service backup system remain open.
- [ ] D26 — Offline intake and aggregate reporting cover explicit acceptance, withdrawal, a measured baseline, 14 days and 20 changes, prospective blocks, support time and trust stops. Participant acceptance, a measured cohort and written customer feedback remain open. [Pilot report](docs/admission/preview-pilot.md)
- [ ] M12 — Nine native client scenarios passed locally on two exact pins and three interfaces. The ten-case blind packet exercises matched, withheld and incomplete evidence. Independent scoring, consented live client evidence, authorized financial windows and D25 sign-off remain open. [Release evidence](docs/metering/release-evidence.md)

### Ninth-delivery verification

- [x] D25 recovered migration `0032_billing_event_retries` from three encrypted WAL segments after primary storage loss. Recovery point age was 2.236 seconds and recovery took 5.712 seconds. Incomplete withdrawals blocked reopening. A simulated 35-day clock expired the archive and recovery material in separate volumes.
- [x] D26 private worksheets and the aggregate report ran end to end with fixtures. Regressions cover consent withdrawal, the elapsed-day and volume thresholds, incomplete evidence, timing, objections and the first twenty customer reviews.
- [x] M12 matched observed token integers across all complete native records. All interruptions withheld the total. Neither client emitted a billed amount into the reader output. The blind scoring rehearsal matched ten fixed judgements. The two synthetic final financial windows balanced independently, totaling USD 0.69 against a USD 0.72 estimate.
- [x] All 423 application and package tests passed across 81 files with one optional restricted CSV test skipped. All 20 route checks passed, including the discovery sentinel. Each PostgreSQL version (15.14 and 18.7) passed all 68 integration tests. The logical restore, directory-only physical restore, migration snapshot check, type checking, packaged CLI smoke test and optimized build passed. The private receipt browser rehearsal passed. Lint reported one existing navigation warning in privacy settings.
- [ ] The operating lead and an independent reviewer still need to sign D25 using the actual backup service. D26 still needs a consenting cohort. M12 still needs an independent review, live sources and authorized financial evidence. Hosted canaries remain deferred.

## Work order dependencies

| Order | Deliverable | Prerequisites |
| --- | --- | --- |
| D23 | Billing state, capacity and cancellation | D05, D18 |
| D24 | Revocation, erasure and backup reconciliation | D19, D21, D23 |
| D25 | Load, faults, recovery and incident drill | D09, D20, D21, D24 |
| D26 | Consented preview cohort | D17, D18, D22, D24 |
| D27 | Owner-authorized paid canaries | D20, D23, D25, D26, M12 |
| D28 | GA evidence review | D27 |
| M08 | Provider and CI charge reconciliation | M06 |
| M09 | Run and cost views | M05, M06, M07, M08, D22 |
| M10 | Private cohorts and qualified cost profiles | M07, M08, D11 |
| M11 | Isolation, erasure and pressure tests | M09, M10, D24 |
| M12 | Metering release evidence | M11, D25 |
