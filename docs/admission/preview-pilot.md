# Preview pilot intake

No organizations have been enrolled through this delivery. These are proposed intake and review fields for the product owner. Each participant approves its own repository and term before any setup.

## Invitation and scope

Record a qualified contact's permission to discuss the pilot, the authorized repository administrator, the reviewing engineer, the task revision, the supported lockfile and the dates. The first exercise uses one selected repository in preview. Scheduling a required check, sharing a run, contributing to research and accepting a subscription each require separate decisions. A participant can use the local client and decline all four.

Before starting, the administrator and reviewer record the permitted repository, readers, data categories, period, retention, withdrawal contact and end date. An optional historical import needs its own date range and approval. Store names, signed terms, repository identifiers, financial evidence and comments in the participant's access-controlled records. A public checklist can hold an aggregate status.

## Baseline and annotation

| Record | Fields to collect from a consenting reviewer |
| --- | --- |
| Before the exercise | Window, eligible direct dependency changes, review time, reversals, early preflight decisions, missing evidence and known coverage |
| One preview disagreement | Exact artifact and task revision, prior decision, automated outcome, reviewer outcome, reason, correction and elapsed time |
| Comparison | Counts before exclusions, comparable changes, first-pass outcomes, unknowns, withdrawals and support minutes |
| Objections | Participant's wording, affected step, severity, permission to retain the note and the participant's decision |
| End of pilot | Administrator's decision, exports requested, sharing grants revoked and deletion acknowledgement where applicable |

Start with the supported local client commands and synthetic fixtures. After authorization, the administrator connects the selected repository in preview, makes a representative change and reviews the explanation with the assigned reviewer. Record a no-op as zero decisions. A declined install, unavailable observation or cohort with no follow-up change gets its own status. [Client setup](decision-client.md) · [Repository preview](repository-preview.md) · [Coverage definitions](coverage.md)

## Offline review

Run `pnpm pilot:report init DIRECTORY` to create three private worksheets in a new directory outside the checkout. A proposed, declined or withdrawn pilot returns only its status. Fill the worksheets from approved records. Use opaque local references. Keep identities, repository names, signed agreements, comments and invoices in the participant's own records.

- In `terms.json`, record fixture or participant provenance, the approved scope reference, the signed terms reference, acceptance time and start and expiry. The signed terms cover the branch, owner, required tasks, observed security controls, support contact, rollback actor, retention and success criteria.
- In `baseline.json`, use the same scope, a measurement recorded by preview start, eligible changes, total review minutes and the evidence reference. A missing measurement is `null`. Zero elapsed minutes is valid. A baseline with zero changes cannot establish a time comparison.
- In `window.json`, record a UTC cutoff up to the expiry and the independent count of eligible changes. Include each change from the start up to, but excluding, the cutoff. A change has an opaque `id`, UTC `at`, `decision` of allow, block or unknown, a `reviewOrder` starting at one for the first customer review (`null` until reviewed), a customer `blockLabel` for reviewed prospective blocks, and separate `reviewMinutes` and `exceptionMinutes`. Use whole-second UTC timestamps. Record additional support minutes once for the whole window. Count open trust incidents, capture the reviewer's objection count and reference the feedback and documented benefit. Mark a voluntary measurement declined or unavailable when applicable. Historical replays belong in a separate fixture.
- Run `pnpm pilot:report report DIRECTORY`. The report includes the full denominator, missing observations, unknown decisions, unresolved blocks and unnecessary blocks in the first 20 customer review positions. Late annotations retain their actual review position. Missing positions are flagged. Estimated net minutes subtract all observed review, exception and support time from the baseline time projected onto the same volume. Missing comparable data leaves the estimate unavailable.
- Review a stop immediately for a trust incident or a second unnecessary block in the first twenty. Low volume extends the window only with participant approval. At day 30 the owner separately records retention, reversals and actual invoice status when applicable. An offline report requests owner review. It cannot enroll a repository or authorize enforcement.

The product owner reviews the measured baseline and objections with the participant before proposing any broader scope. Paid canaries, required rules and a GA decision remain pending.
