# Trusted application delivery

The fixture uses an enrolled repository, a protected target, reconciliation and an explicitly shared run. Enable `TOKPOP_RUN_PROOF=1` in that local environment. The worker reads Check Run metadata. A workflow assertion also needs `TOKPOP_ASSERTION_ACTIONS=1` and an installation grant for Actions read. Both flags default to zero.

## Register the task

An owner commits a declaration at `.tokpop/assertions/<task>.json` on the protected target and selects **Register a protected assertion** in the repository workspace. Registration reads the declaration and records Git blob IDs for the expected test and every declared input. Include helper scripts and fixtures that determine the assertion. A workflow registration also pins the workflow file. Updating these files requires a new owner registration. Existing runs keep their original revision.

```json
{
  "schema": "assertion.v1",
  "task": "csv.parse@1",
  "revision": "quoted-field-2",
  "kind": "issuer",
  "app": "24",
  "check": "Quoted record assertion",
  "test": "tests/quoted-field.test.ts",
  "inputs": ["tests/fixtures/quoted.csv"]
}
```

For GitHub Actions, set `kind` to `workflow` and supply the Check Run App ID, `workflow_id`, `workflow_path` and `step`. Configure the registered job to check out the event commit on `push` or `merge_group` and run the named test step. A `pull_request` workflow can report the source branch SHA while testing a temporary merge tree. That result alone leaves the run unverified. A qualifying check on the delivered commit or a verified identical tree can establish proof.

The worker matches the repository, workflow, suite and check, then reads the job and its numbered run attempt. Each attempt keeps its own check ID, timestamp and conclusion. A successful retry can establish delivery while the failed attempt stays visible. Older workflow proofs are withheld until the worker revalidates their evidence. [Workflow run attempts](https://docs.github.com/en/rest/actions/workflow-runs#get-a-workflow-run-attempt) · [Workflow job metadata](https://docs.github.com/en/rest/actions/workflow-jobs#get-a-job-for-a-workflow-run)

An independent App issuer attaches the run-specific external ID from the private proof API to its check. Authorized repository members can read that ID. GitHub authenticates the issuer. [Check Run metadata](https://docs.github.com/en/rest/checks/runs#get-a-check-run)

## Follow a run

Run creation verifies the protected tip, decision base, ancestry and pinned assertion inputs. A retrospective contribution needs an owner registration predating the server-issued choice. Its evidence window starts at that choice. For a directly shared run the window starts at server registration. Missing or stale registration leaves the run available with unknown proof.

```sh
pnpm proof:work 77 90 --watch
```

A single invocation without `--watch` handles one due run. A third positional argument selects a shared run UUID for immediate verification. Inspect **View delivery proof** in the repository workspace, or use the authenticated `GET /api/v2/repositories/{tenant}/{repository}/assertions?run={uuid}` endpoint. A fresh owner session can register a task with `POST` to the same path and a JSON body containing its `task`.

The worker rereads the selected installation and repository. It compares the original dependency identity and importer to the final inventory, resolves the bound PR through the reconciled first-parent ledger, and requires protection observed before merge. A remap can use an earlier check when the complete Git trees match. A different tree needs its own trusted check. Both the terminal check and delivery must fall within the 14-day window. A delayed worker uses provider timestamps. Uncertain history, missing permissions, skipped checks and changed assertion inputs produce unknown proof. Provider results retain their original check IDs, including failed attempts. Run spend keeps its original records.

A reversal updates the 30-day durability result. The original delivery keeps its ID and proof. The view reports evidence withdrawals separately, including a security withdrawal explicitly recorded by the evidence operator. Sharing revocation and installation changes remove access to the prior proof. The fixture retrieves metadata and normalized dependency files without requesting test logs.
