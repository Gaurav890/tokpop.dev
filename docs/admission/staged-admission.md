# Staged admission and protected branch history

Each selected repository has one target branch. An owner can stage the GitHub App check from the private repository workspace. The repository administrator controls branch protection in GitHub. The hosted staging services serve the sixth delivery with the App gates disabled. Admission and reconciliation have been exercised with local fixtures.

## Staging the check

For an authorized installation, enable `TOKPOP_GITHUB_APP`, `TOKPOP_PREVIEW` and `TOKPOP_ADMISSION` in the worker and application. Each flag accepts `1` to enable it. The default is `0`. An owner with a fresh session opens the repository workspace and selects **Stage admission checks**. This records the target's current commit and queues its open pull requests. A change of installation, installation generation or target requires fresh staging. Returning to a previous target starts a new enrollment. The current workspace displays only its own checks and history.

```sh
pnpm admission:work ORGANIZATION_ID REPOSITORY_ID --watch
```

The worker publishes **Tokpop / admission** on the exact commit using the selected installation. Each result records the check ID, App source, target, policy and item outcomes. A complete no-op or a change with every item admitted receives success. A denial, missing evidence, incomplete tree or incompatible shared commit receives failure. A no-op earns zero selections. Replaying an event or retrying after a lost write acknowledgement reconciles the existing check by its source and external ID. Public check output directs the developer to the private workspace, where each run exposes the dependency names and reasons for the decision. [GitHub check runs](https://docs.github.com/en/rest/checks/runs#create-a-check-run)

1. Seed a passing check on a fixture PR. In GitHub, select the admission context from the expected App, require pull requests, and configure strict current base or the supported merge queue for the target. Review the permitted bypass actors with the repository administrator.
2. Introduce a known failing dependency change. Verify in GitHub that it blocks the merge. Correct the same fixture PR or queue membership on a new commit and wait for its passing check.
3. Choose the two runs in the workspace and confirm the observed block. The service independently re-reads the checks, current subject, passing proof and effective rule. The verification record includes the witnessing owner and time. A queue requires its own canary pair. The source of both checks must match the installed App.
4. Keep the worker running while the rule is required. To return to preview, remove the required context in GitHub first, confirm that pull requests can proceed, then stop the admission worker and close its gate.

The worker verifies active rules every 15 minutes. A rule observation older than 30 minutes loses required-coverage credit. Bypass visibility is displayed as unknown when the read response cannot establish it. For immediate rule notifications, a fixture administrator may opt in to `TOKPOP_RULE_EVENTS=1` during App registration and installation verification. This requests repository Administration read for ruleset and branch-protection events. The installation token used by the check worker still requests contents and PR reads plus checks write. [Effective branch rules](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch) · [Ruleset events](https://docs.github.com/en/webhooks/webhook-events-and-payloads#repository_ruleset)

## Strict base and merge queues

Strict PR evaluation requires a readable pinned tree and the latest enrolled base in the commit's ancestry. A shared commit is evaluated against its open PR contexts. Incompatible contexts require distinct commits. Policy edits, evidence changes, review dispositions, binding changes and expirations schedule reevaluation. Pending rechecks appear in the private workspace.

Queue support also requires `TOKPOP_MERGE_QUEUE=1` and an installation with Merge queues read. The worker checks the live queue ref, reads its membership and compares the actual combined dependency change against the verified member changes. It publishes on the virtual group head. An incomplete queue page, an untraceable member, an overlapping tuple or a PR-only exception blocks the group. A destroyed group stays closed if an older event arrives later. The worker accepts up to 12 members and one complete queue page of up to 100 entries. The local queue canary exercised two members. [Merge group events](https://docs.github.com/en/webhooks/webhook-events-and-payloads#merge_group) · [Queue entries](https://docs.github.com/en/graphql/reference/pulls#mergequeueentry)

## Protected branch reconciliation

Set `TOKPOP_RECONCILE=1` for the selected installation and run its scoped worker. Use `--now` for an immediate poll, or `--watch` to continue from the stored cursor. Branch reconciliation can operate on a preview installation before admission is staged.

```sh
pnpm reconcile:work ORGANIZATION_ID REPOSITORY_ID --now
pnpm reconcile:work ORGANIZATION_ID REPOSITORY_ID --watch
```

The worker polls the target every minute and open PR heads every 15 minutes. The first scan starts from the recorded admission or inventory baseline when available. It walks first parents in bounded batches and commits inventory and landed records together. A second worker or a later signed push resumes the same cursor. Squashes and rebases need GitHub's merged PR association, the matching affected dependency set and admission proof published before GitHub's merge time. A checked queue chain can produce one integration across multiple first parents. A passing standing approval carries no early-choice credit. [Commit associations](https://docs.github.com/en/rest/commits/commits#list-pull-requests-associated-with-a-commit)

The repository workspace shows the latest observed inventory and owner notices. A direct push, attribution conflict or missing proof retains the readable inventory and identifies the affected change for review. A force push or unreadable history starts a new history epoch and preserves earlier records for audit. When the current tree is unreadable, the workspace can show the last complete inventory and its commit. Inspect the final tree and open a corrective PR when needed.

The worker also checks the App's paginated delivery history. It requests native redelivery for missing events from the verified installation and repository using the original provider ID. The signed inbox deduplicates the original delivery GUID. At most five requests are claimed per pass and three per GUID, spaced at least 15 minutes apart. The workspace lists outstanding requests. An owner can inspect an exhausted original delivery in the App settings. No raw delivery body is stored by the repair worker. [GitHub App delivery history and redelivery](https://docs.github.com/en/rest/apps/webhooks)

## Local acceptance

The fixtures cover a blocked change and correction, rule-source drift, a lost check acknowledgement, a conflicting merge group, a shared commit, a dropped push followed by delayed redelivery, a missing open PR, rebased and squashed changes, a multi-commit queue landing, an interrupted history walk and a force push. Hosted App installation, strict-rule and queue canaries remain pending at the owner's request. [Implementation checklist](../../WORK-ORDERS.md#sixth-delivery)
