# Dedicated readers and run intake

## Local reader

A caller explicitly opens one dedicated, selected session file with `openDedicatedSource` from `@tokpop/usage-core/dedicated-readers`. Supply the protocol, local session identity, effective model, trusted catalog mapping, billing basis and assigned span, attempt and segment. A per-run 32-byte local alias key can be reused across retries. A new binding otherwise receives a random key. The handle starts at the current file cursor. At stop, `finish({complete:true})` consumes only the appended records. `close()` discards the handle. Opening the reader starts no process or scheduler.

The reader rejects directories, final symlinks, changed file identity, oversized input, invalid UTF-8 and an incomplete starting record. The limits are 4 MiB per read, 256 KiB per record and 10,000 records. Raw records stay in the local read operation. The export contains opaque event aliases, catalog model aliases, normalized counters and enumerated gaps. Prompts, paths, provider session IDs, tool arguments and output text are excluded.

| Protocol | Source boundary | Coverage |
| --- | --- | --- |
| Claude session v1 | One specified session and a finalized assistant message ID | Repeated display chunks count once. Distinct retry messages remain separate. Cache creation is split by lifetime only when the tier sum agrees. Limits, sidechains, conflicting finals and partial records record gaps. |
| Dedicated exec JSON v1 | A new thread, a turn start and a matching completed turn | Inclusive input subtracts the cached subset once. Reasoning remains inside output. Missing cache-write semantics produce a partial result. |
| App Server v2 | A controlled thread and model, verified starting vector, turn-scoped cumulative updates and a terminal boundary | Subtract cumulative totals once. Resets, unresolved identities, child overlap or absent counters leave the affected interval partial. The known cache-write total is retained when its lifetime split is unknown. |

The App Server field projection was compared with the schema generated offline by the installed CLI `0.180.0-alpha.5.1`. Its cumulative token record contains inclusive input, cached input, output, reasoning, total and optional cache writes. The reader uses explicit reports for cache writes. The available Claude package manifest identifies `2.1.308`. The ninth delivery exercised both pinned executables and all three source interfaces with a loopback provider. The session reader skips known metadata and records failed requests as missing ranges. The App Server reader distinguishes service-level notifications from thread-specific warnings. Live provider sessions, rate qualification and client certification require separate authorization and release evidence. [Native reproduction and outcomes](release-evidence.md)

## Shared intake

The metering service has separate device, grant, lease, event, gap and work tables. Its source catalog starts empty. The decision issuer records the selected choice in its own transaction. Only that trusted record can enroll a segment. The device-link flow supplies a dedicated device credential after consent. Personal activity tokens do not carry run permissions.

`POST /api/v2/runs` registers an explicitly reviewed shared run using a fresh account session, a dedicated device token, an idempotency key and a stored decision ID. The response includes the server run, stream and span, a run contribution grant, grant revision, and a ten-minute ticket and fence. A separate ticket renewal within the active grant increments the fence. An owner can revoke sharing immediately.

`POST /api/v2/runs/{id}/batches` accepts the closed M01 envelope with at most 100 consecutive observations and a 128 KiB decoded body. Authentication uses the contribution bearer token and the `X-Tokpop-Tenant`, `X-Tokpop-Device`, `X-Tokpop-Ticket` and `X-Tokpop-Fence` headers. `Idempotency-Key` binds the exact body bytes. An exact retry returns its previous 202 range acknowledgement. A conflicting event, sequence or idempotency key returns 409. Partial inserts roll back before a minimal conflict marker is committed.

The transaction verifies current account membership, installation generation, repository access, device, grant, ticket, catalog and deletion state. It hashes external idempotency and event aliases, stores normalized units and tracks missing ranges. Raw bodies and credentials never enter the tables or application logs. A contribution limit returns 429 with a retry interval. Event expiry is capped by the shorter run retention. Both the public staging ingress and the default feature flags keep real run intake closed.

## Local valuation

With a sealed local run and a reviewed rate catalog, use the catalog's canonical SHA-256 digest to reproduce an estimate offline.

```sh
tokpop run value RUN_ID --catalog ./rates.json --digest EXPECTED_CANONICAL_SHA256
```

Each `rates.v1` revision records the currency, source reference, effective window, model, adapter, applicable dimensions and decimal prices per million units. The output identifies the card, revision and component amounts. Corrected observations replace earlier revisions. Known portions of incomplete intervals are reported separately. An ambiguous rate, missing counter or unsupported billing basis leaves the full amount unknown. Public standardized values and tenant-specific estimates use separate catalogs. Actual charges require independent reconciliation.

The workspace API at `/api/v2/rates/{tenant}` is disabled by default. With `TOKPOP_METER_RATES=1`, an owner or billing-role member can list private revisions and use a fresh session to approve or retire a customer catalog. A changed catalog needs a new revision. This gate is independent of payment activation and run sharing. [Rate contract and valuation](../../packages/usage-core/src/rates.ts)
