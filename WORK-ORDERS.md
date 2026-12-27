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

The next dependency-ready orders are D04 (layout), D05 (tenant and grant foundations), D06 and D07 (lockfile readers), D08 (CSV evidence) and M02 (shared usage core). The M01 data-map review is still open.

## Validation record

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

## Remaining work

| Order | Deliverable | Prerequisites |
| --- | --- | --- |
| D04 | Activity layout and disabled decision routes | D01 |
| D05 | Tenants, grants, audit and identity binding | D02 |
| D06 | npm v2/v3 direct dependency diff | D03 |
| D07 | pnpm 9 importer and workspace diff | D03 |
| D08 | Independent CSV suite and grader | D03 |
| D09 | Isolated evidence worker and release | D02, D08 |
| D10 | Policy publication and simulation | D03, D05 |
| D11 | Selection, admission and replay | D03, D10 |
| D12 | Scoped decision and binding API | D05, D09, D11 |
| D13 | Packaged decision client and device linking | D06, D07, D12 |
| D14 | Local protocol and hook adapters | D13 |
| D15 | Staged repository installation and inbox | D05 |
| D16 | Pinned-tree preview | D06, D07, D11, D15 |
| D17 | Resolver, evidence and setup screens | D04, D12, D14 |
| D18 | Repository onboarding and rule verification | D04, D15, D16 |
| D19 | Policy editor, review queue and exceptions | D10, D16 |
| D20 | Admission publisher, strict base and queues | D16, D19 |
| D21 | Protected-branch reconciliation | D16 |
| D22 | Coverage reporting and drilldown | D12, D21 |
| D23 | Billing state, capacity and cancellation | D05, D18 |
| D24 | Revocation, erasure and backup reconciliation | D19, D21, D23 |
| D25 | Load, faults, recovery and incident drill | D09, D20, D21, D24 |
| D26 | Consented preview cohort | D17, D18, D22, D24 |
| D27 | Owner-authorized paid canaries | D20, D23, D25, D26, M12 |
| D28 | GA evidence review | D27 |
| M02 | Shared usage core and v1 parity | M01 |
| M03 | Dedicated source readers | M02 |
| M04 | Run intake, grants and storage | M01, D05 |
| M05 | Local run commands and consent | M03, M04, D13 |
| M06 | Rate catalog and decimal valuation | M04 |
| M07 | Trusted assertion and delivery linkage | M04, D21 |
| M08 | Provider and CI charge reconciliation | M06 |
| M09 | Run and cost views | M05, M06, M07, M08, D22 |
| M10 | Private cohorts and qualified cost profiles | M07, M08, D11 |
| M11 | Isolation, erasure and pressure tests | M09, M10, D24 |
| M12 | Metering release evidence | M11, D25 |
