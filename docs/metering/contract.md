# Metering contract, v1

`@tokpop/decision-contracts/meter` accepts normalized records in memory. `decodeBatch()` checks the decoded byte limit and the closed event schema. `replayMetering()` checks ownership within a run, applies immutable input revisions and returns the receipt for those inputs. It has no filesystem, database or network dependencies. Runtime parsers, inferred TypeScript types and `meterJsonSchemas()` share one definition. `fixtures/v1/meter-replay.json` is the executable, synthetic R-42 example.

## Data map and consent

| Record | Authority and fields | Scope |
| --- | --- | --- |
| Run | Owner accepts one decision, initial artifact, task, repository alias, importer, target, profile, verifier and start time | Local capture needs an explicit start. `local_capture=false` refuses replay. A workspace summary requires its separate contributor/tenant grant. Research requires both organization and contributor grants. |
| Segment and attempt | A segment freezes its decision, exact artifact identity and start time. Linked replays take the accepted D03 receipts from the trusted context and match the scope, identity and validity at segment start. A retry is a new numbered attempt under the same run and records expected metered components, reason and state. | A switch opens a segment. Work shared across tasks stays unassigned. Failed and abandoned attempts retain spend. |
| Span | Dedicated stream alias, inclusive sequence range, attempt, segment, source, adapter, model, billing mode and gaps | A pause, source or model change closes the span. Overlapping stream ranges conflict. A null end means open. An omitted observation or interrupted source makes the scope partial. |
| Final usage | Event alias, revision, sequence, span, UTC bucket, approved model, rate revision, optional duration, five disjoint counters and an optional reasoning subset | A local adapter discards raw content and provider IDs. Only an approved source/adapter/model tuple may enter replay. Parent totals that include children must be normalized upstream or marked `CHILD_OVERLAP`. |
| Amount | One normalized component subtotal, attempt or whole-run scope, amount basis, coverage, decimal value, currency, opaque source and source revision | Finance supplies settled, exclusively matched amounts. A tariff-based model amount identifies the exact usage revisions it prices. Research reference pricing, managerial allocations and labor have separate bases or components. |
| Proof | Independent issuer, assertion digest, workflow reference, tested head, conclusion and delivered head, artifact and event times | Repository evidence and billing evidence have different authorities. Exact-tree evidence can verify the first chosen artifact even while its bill is pending. |

The wire format permits opaque aliases and enumerated fields. Local paths, session IDs, commands, content and provider credentials are outside the data map. The legacy scheduler and v1 API have no run grant. V1 checks its own fields before saving either managed rows or GitHub-backed snapshots.

The local, workspace and research states describe separate authorizations. Shared intake derives the actor, tenant, device, run and current grant generation from authenticated state and rechecks them before writing. A submitted `grant_revision`, receipt or proof cannot grant access. Local purge, remote erasure and research withdrawal have distinct effects. The intake and withdrawal workers implement persistence and erasure. The retention policy specifies seven days for unsent queues, 30 days for local receipts, at most 30 days for shared event details, and the workspace term for summaries.

## Source coverage

| Source | Accepted reader evidence |
| --- | --- |
| Dedicated message stream | A finalized request with separate uncached input, cache reads, writes by lifetime and output. Duplicate message revisions contribute once. A missing tier with different prices withholds valuation. |
| Dedicated turn stream | A verified start and final turn counter. Subtract inclusive cache reads once. Keep reasoning inside output. A reset or missing terminal observation records a gap. |
| Existing account buckets, session estimates and activity-only tools | Continue the daily activity path. These sources cannot price an individual integration. |
| Unknown model, adapter or mixed thread | Refuse an unqualified catalog tuple. Mark mixed work partial and request a new binding. |

The catalog passed to replay is an explicit input. This delivery qualifies synthetic tuples only. Local receipts can use a frozen local artifact without a tenant. A local receipt does not establish a server-issued choice or a verified merge.

## Replay and unknowns

- A batch contains 1–100 consecutive observations in at most 128 KiB of decoded UTF-8. The idempotency scope is tenant, run, stream and batch. Exact canonical retries count once. Reusing a key or sequence for different contents conflicts. The same event can appear in overlapping deliveries without an extra charge.
- A correction appends a new sequence with the same event alias, the next revision and `supersedes` pointing to its predecessor. Delivery order can differ from sequence order. Preserve every revision and reduce only the latest complete chain. Missing predecessors and conflicting copies withhold the receipt. A stale modeled subtotal needs a new valuation against the corrected events. A revised bill replaces its prior amount once.
- Missing billable units use explicit `null`. A confirmed `0` is a measured zero. Null reasoning is permitted when billable output is known. Reasoning is a subset of output. Uncached input, cache reads, 5-minute writes, 1-hour writes and output are mutually exclusive. Counters and sums must be nonnegative safe integers.
- A receipt exposes known tokens and component subtotals. Missing ranges, open spans, ambiguous sessions and source resets suppress completeness. A closed shared subscription can have known tokens and CI charges while the model price stays unknown. Reconciliation never distributes an account-wide bill across attempts by time or token share.
- Within one fixed metered scope, matched amounts require final settlement, exclusive ownership and complete coverage for every required component. Keep decimal source precision and currency. The mixed subtotal selects covered charges or supported estimates once per component and carries `includes_estimates`. Whole-run matches have no invented attempt split. Known zero and an absent amount render differently. Collector totals, research rates, labor and shared allocations never enter the metered total by default.
- The proof must match the registered issuer, assertion, decision, original artifact, repository generation, importer, target and exact delivered head. Use event times in the 14-day window. A trusted pass awaiting merge, a failed assertion, unknown lineage and a late merge are distinct. A late invoice cannot change the software outcome. M07 verifies fixture-backed lineage for rebases and queues. M08 balances signed provider and CI statements, credits and discounts, and withholds ambiguous matches. [Delivery proof](../meter/delivery-proof.md) · [Receipt operations](receipts.md)

## Error catalog

| Response | Codes | Treatment |
| --- | --- | --- |
| 401 / 403 / 404 | `UNAUTHENTICATED`, `NO_CONSENT`, `SCOPE_MISMATCH`, `INACCESSIBLE` | Stop intake or request fresh authorization for the specific resource |
| 409 | `EVENT_CONFLICT`, `SEQUENCE_CONFLICT`, `REVISION_GAP`, `AMOUNT_CONFLICT` | Withhold totals and resolve the conflicting identity, missing revision or overlapping charge |
| 413 / 422 | `OVERSIZE`, `INVALID_SHAPE`, `UNSUPPORTED_MODEL`, `OVERFLOW` | Reject before persistence. Errors expose a bounded code only. |
| 429 | `QUOTA` | Retry with the original key after the service-supplied interval |

`pnpm test:contracts` checks the failed attempt ($0.46), repair ($0.26), combined 270,000 tokens and $0.72 estimate. Independent simulated statements can establish $0.72 actual. Removing both the first usage event and its line leaves 110,000 known tokens, $0.30 known charges and a null total. These are illustrative fixtures. Live capture, authenticated proof ingest, rate catalogs, billing imports and cohort publication belong to later work orders.

## Shared counter projection

M02 adds `packages/usage-core`. Its pure projections accept one record and its local binding. They expose counter presence, a local identity, a model key and finality. `meterUnits` maps the result into the M01 wire shape. `delta` withholds reset ranges and `deduplicate` retains one consistent final request. `valueAtRate` applies explicit modeled decimal rates per million units with an API billing basis. It starts no reader and assigns no matched charge.

The legacy collector and the adapter package each ship a generated daily compatibility module. Rebuild it with `node packages/usage-core/build-collector.mjs` and verify with `--check`. The 0.2.4 candidate adds that module to both the npm and scheduled-copy manifests. The released website command still points to 0.2.3. A 270,000-token integration overlay leaves the frozen million-token activity fixture intact.
