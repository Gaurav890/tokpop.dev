# Metering release evidence

The eighth delivery runs on the local branch based on staging `90958e2`. The release decision is pending. All receipt examples, grants, signatures, disputes and invoices used for these checks are synthetic.

## Reproduce the evidence

Run `pnpm proof:meter` at the checkout revision under review. It prints SHA-256 hashes for the checked-in inputs and reducers, both attempt estimates and the output with price and proof inputs withheld. A missing payment match leaves the actual amount unavailable. One synthetic run has 160,000 and 110,000 observed tokens in two attempts. Their estimates are USD 0.46 and USD 0.26. A separate database test verifies signed provider and CI statement joins, partial assignments, retroactive credits, revisions and withdrawn access. [Receipt vectors](../../packages/decision-contracts/src/meter/replay.test.ts) · [Database evidence](../../db/release.postgres.ts)

Use `pnpm test`, `pnpm test:app`, and `pnpm test:postgres` with a disposable loopback database. Build the web app before running `pnpm drill:browser` with the same database fixture and an installed Chromium browser. The browser drill signs in with an ephemeral synthetic session and checks the actual local web and API. The pressure and recovery commands are in the operating record. [Rehearsal record](../admission/operating-rehearsal.md)

The local M11 capacity run accepted 450,000 synthetic events over 30 minutes while checking 1,797 concurrent admission decisions. Database integration tests separately verified withdrawal replay and an admission decision during a blocked metering write. These results apply to the loopback fixture. [Operating record](../admission/operating-rehearsal.md)

## Evidence still required for M12

| Gate | Evidence the release owner needs |
| --- | --- |
| Two pinned native clients | Separate opt-in sessions on the supported binaries. Record binary versions, approved scope, source schema and redacted normalized outputs. Existing adapter fixtures and package smoke runs exercise the readers. [Dedicated reader evidence](dedicated-intake.md) |
| Independent blinded review | Freeze task and candidate identities, hidden project groups, assertion, budget, power target and scoring protocol before the study. Keep both arms, failures, interventions and missing observations. Obtain independent reviewer judgement before unblinding. |
| Reconciliation | Review an authorized redacted statement, matched and unassigned lines, credits, dedicated CI evidence and exact revision. Keep privately negotiated prices in the tenant. |
| Withheld inputs | Verify that missing charges, disputed lineage, revoked grants, a missing counter and an expired rate produce partial or unknown outputs. Retain the blinded review and its disposition. |
| Release authorization | Independent operating sign-off, staging evidence, incident ownership, a consented pilot, and explicit authorization for any hosted paid canary. |

No price preference is active in the resolver. The economic evaluator accepts a frozen preregistration digest, a paired holdout and two separate reviewer public keys. It replays a signed withdrawal against the previous revision. Inputs from private receipts cannot change the standard selector.
