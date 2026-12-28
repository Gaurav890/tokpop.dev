# Metering release evidence

Staging `89d847e` contains the eighth delivery. The ninth delivery adds local evidence on top of that revision. The receipts, provider responses and financial source windows below use fixtures. The release decision is pending.

## Reproduce the evidence

Run `pnpm proof:meter` at the checkout revision under review. It prints SHA-256 hashes for the checked-in inputs and reducers, both attempt estimates and the output with price and proof inputs withheld. A missing payment match leaves the actual amount unavailable. One synthetic run has 160,000 and 110,000 observed tokens in two attempts. Their estimates are USD 0.46 and USD 0.26. A separate database test verifies signed provider and CI statement joins, partial assignments, retroactive credits, revisions and withdrawn access. [Receipt vectors](../../packages/decision-contracts/src/meter/replay.test.ts) · [Database evidence](../../db/release.postgres.ts)

Use `pnpm test`, `pnpm test:app`, and `pnpm test:postgres` with a disposable loopback database. Build the web app before running `pnpm drill:browser` with the same database fixture and an installed Chromium browser. The browser drill signs in with an ephemeral synthetic session and checks the actual local web and API. The pressure and recovery commands are in the operating record. [Rehearsal record](../admission/operating-rehearsal.md)

The local M11 capacity run accepted 450,000 synthetic events over 30 minutes while checking 1,797 concurrent admission decisions. Database integration tests separately verified withdrawal replay and an admission decision during a blocked metering write. These results apply to the loopback fixture. [Operating record](../admission/operating-rehearsal.md)

## Pinned client rehearsal

Run `pnpm drill:capture LOCAL_NODE_IMAGE LINUX_SESSION_BINARY LINUX_THREAD_BINARY` with official Linux executables for versions `2.1.308` and `0.180.0-alpha.5.1`, respectively. Verify the package integrity and select a local Linux image of the same architecture with Node 22.13 or later, a UID 1000 user with home `/home/node`, and the libraries needed by the binaries. The rehearsal verifies both reported versions. It mounts the executables and reader source read-only, creates disposable memory-backed working directories and runs a synthetic provider on loopback inside a container with networking disabled. The thread client uses its bundled model catalog. Source streams and session files disappear with the container.

| Pinned interface | Clean | One retry after an injected HTTP 503 | Interrupted before a response |
| --- | --- | --- | --- |
| Session file v1, 2.1.308 | Complete, 160 tokens | 110 observed on the successful request. The failed request left a gap, so the total is partial. | Partial, zero usage events |
| Exec JSON v1, 0.180.0-alpha.5.1 | Complete, 160 tokens | Complete, 110 tokens | Partial, zero usage events |
| App Server v2, same pin | Complete, 160 tokens | Complete, 110 tokens | Partial, zero usage events |

The fixture returns the 503 before generating any usage. The normalized counters matched every visible terminal record. The two reasoning tokens in each thread-client result were included in output. The reader excluded the private marker and client cost summaries from every export. A separate regression keeps an unrecognized thread warning partial. A live-source qualification requires its own opt-in exercise.

## Blind receipt review

Run `pnpm proof:review prepare NEW_DIRECTORY` in private storage. Give a reviewer the `reviewer` directory and keep the separate `steward` directory private. The review packet includes the decision, catalog, randomized case IDs, approved synthetic inputs and source windows. A withheld capture contains no usage data. The reviewer fills in `response.json` for every case before seeing the key. The steward runs `pnpm proof:review score DIRECTORY RESPONSE_FILE`. The scorer binds the response to the packet digest, requires exactly one judgement per case and reports discrepancies. Record the independent reviewer's identity and disposition in the private release record.

Ten fixed cases passed the scoring rehearsal. The two-attempt example has a USD 0.72 estimate. In the separately settled case, two synthetic finalized windows contain USD 0.61 for the model and USD 0.08 for CI. Both balance exactly and the receipt shows USD 0.69 actual. A subscription with only CI matched keeps USD 0.08 as a known subtotal and withholds the complete amount. Missing counters, missing prices, disputed scope, stale proof and refused capture retain their respective unknown or withheld outcomes.

## Evidence still required for M12

| Gate | Evidence the release owner needs |
| --- | --- |
| Two pinned native clients | Separate opt-in sessions on the supported binaries. Record binary versions, approved scope, source schema and redacted normalized outputs. The native loopback matrix above exercises three interfaces. Record the separate consented staging outcomes for each advertised interface. [Dedicated reader evidence](dedicated-intake.md) |
| Independent blinded review | Record an independent reviewer’s judgements for the frozen packet before opening the key. Preserve the source references, withheld cases, discrepancies and their disposition. Performance claims have a separate qualification study. |
| Reconciliation | Review an authorized redacted statement, matched and unassigned lines, credits, dedicated CI evidence and exact revision. Keep privately negotiated prices in the tenant. |
| Withheld inputs | Verify that missing charges, disputed lineage, revoked grants, a missing counter and an expired rate produce partial or unknown outputs. Retain the blinded review and its disposition. |
| Operating dependency | M12 depends on M11 and signed D25 operating evidence. D27 separately requires D26 and explicit owner consent for a paid canary. |

No price preference is active in the resolver. The economic evaluator accepts a frozen preregistration digest, a paired holdout and two separate reviewer public keys. It replays a signed withdrawal against the previous revision. Inputs from private receipts cannot change the standard selector.
