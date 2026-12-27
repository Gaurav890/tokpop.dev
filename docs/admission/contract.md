# Dependency and decision contracts, v1

The private workspace package `@tokpop/decision-contracts` exposes strict runtime parsers, inferred TypeScript wire types, stable JSON serialization and `decisionJsonSchemas()` for portable JSON Schema. Validate with the parser after decoding JSON. Its relational checks enforce identities, evidence and time bounds in addition to the exported shape. A new incompatible field set needs a new schema discriminator.

A change identifies the manager and lock format, importer, package name, operation and both endpoints. An endpoint records dependency scope, declared specifier and the resolved artifact. Registry identity includes a canonical HTTPS registry, exact version, SHA-512 integrity, peer context, patch and closure digests. Non-registry identities carry their source class and an opaque reference digest. An update includes a lock-only movement. A removal retains its before tuple. `fixtures/workspace/` is an inert fictional npm root for the normalized add vector.

A decision binds actor, tenant, installation generation, repository, target, trusted base, importer, task, runtime profile, constraints and policy revision. Candidate records retain tested options, cell, adapter, release, independent parent count, repetitions, required assertion, time bounds and exclusions. The selected ID must resolve to one eligible candidate. Pre-action validity is at most 15 minutes and ends with any earlier approval or selected evidence expiry. Re-evaluation and server authorization belong to D11 and D12. A receipt alone confers no repository rights.

| Acceptance vector | Expected result | Evidence |
| --- | --- | --- |
| Approved direct A 3.1.0 in this importer | `reuse` | Applicable cell and unexpired approval |
| A 3.1.0 and B 2.6.1 offered | `select` A | A passes 98 of 100. B changed the string `00123` to the number `123` and fails `keep_ids` |
| Missing runtime cell | `review` | `EVIDENCE_MISSING` |
| Fully tested candidate set containing only B | `no_match` | `ID_COERCION` and `LOW_BOUND` recorded on B |
| Expired or withdrawn release | `review` | `EVIDENCE_STALE` or `EVIDENCE_WITHDRAWN` |
| Correction changes only origin, version, peer, patch or closure | `update` | Before and after identities differ |

The synthetic vectors in `packages/decision-contracts/fixtures/v1/` contain the raw identifier assertion and expected actions. `pnpm test:contracts` runs them without an account or network. Automatic eligibility requires matching evidence, independent parents, three repetitions, a passing mandatory assertion and a 95% Wilson lower endpoint of at least 0.90. Team-approved internal reuse carries its own approval label. Economic evidence is unqualified in v1 of this delivery.

Admission separately records the exact head, actual changes, result and reasons. An exact managed pass, a verified no-op, a denial, a review and an incomplete evaluation have distinct wire values. Established policies and verified source state will produce these records in later orders. The first delivery supplies contracts and acceptance data only.
