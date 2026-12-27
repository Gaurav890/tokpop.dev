# CSV evidence worker and release

The worker stages one reviewed parser and its locked dependencies on an operator machine. Acquisition checks the registry, integrity and dependency closure from D08. The image build uses a temporary context containing the installed package, adapter, options and two runner files. Its Linux x64 base image is pinned by digest. The context excludes the repository, test cases and grader.

Each cell runs one public warm-up and three shuffled repetitions of 100 parents. Each repetition starts in a fresh disposable container with a read-only filesystem, no network interface beyond loopback, no host mounts, a non-root UID, dropped capabilities, a PID limit, one CPU and a 256 MiB memory ceiling. Each case gets a fresh child process, an input ceiling, a 1 MiB output ceiling and a 2.5 second deadline. Only encoded input chunks reach the child. The host grades the results. If a measured job exceeds 60 seconds, the next group shrinks toward a 45-second target. An optional final argument sets the initial number of parents per job. Groups preserve the shuffled order and never add an extra judgment. An infrastructure failure gets one retry in a new container. An inconclusive repetition suppresses the cell.

Run from the checkout with an explicitly provisioned private holdout file. The output path must be new.

```sh
image_id=$(node packages/csv-evidence/worker/stage.mjs csv-parse 22.13.0)
node packages/csv-evidence/worker/run.mjs csv-parse 22.13.0 "$image_id" "$TOKPOP_CSV_HOLDOUTS" /private/tmp/cell-receipt.json
```

The receipt retains the fixture commitment, worker image, base image, controller digest, seeded order, parent outcomes, measured wall time and kernel high-water memory samples. Memory is sampled every 5 ms. Successful-case p95 includes fresh-process overhead. Desktop emulation and host contention affect these measurements. Paired comparisons must use the successful parent IDs common to the cells being compared. The cost receipt reports elapsed sandbox seconds for every attempt, including warm-ups and infrastructure retries. Monetary cost is unknown without a matched charge.

## Staging measurements

The six parser/runtime combinations completed 1,800 measured cases and six warm-ups. Two 100-parent jobs for `@fast-csv/parse` on Node 24.12.0 took 62.83 and 60.28 seconds. A rerun on the same image used 50-parent jobs, preserved the result of 97 passing parents and finished its longest job in 37.32 seconds. The baseline used 889.595 sandbox seconds and the rerun used 196.444. These measurements are unpublished. The aggregate record contains image and receipt digests, grade counts, timings and peak memory. [Aggregate execution receipts](evidence-run.json).

## Review, expiry and withdrawal

The release CLI uses a dedicated `EVIDENCE_DATABASE_URL`. The worker stages canonical receipt bytes by digest. The snapshot table rejects updates and deletes. Database principals in `evidence_reviewers` may attest that they independently reviewed the committed parents, provenance, methodology and result. The approving login must differ from the producer, and two distinct logins must approve the digest. Restrict reviewer accounts to SELECT on snapshots, approvals and the reviewer roster, plus INSERT on approvals. Reserve snapshot insertion, release operations and changes to the roster for their designated operator roles.

```sh
node packages/csv-evidence/worker/release.mjs stage /private/tmp/cell-receipt.json
node packages/csv-evidence/worker/release.mjs approve "$snapshot_digest"
node packages/csv-evidence/worker/release.mjs publish "$snapshot_digest"
node packages/csv-evidence/worker/release.mjs refresh-due
node packages/csv-evidence/worker/release.mjs withdraw "$snapshot_digest" methodology_change
```

Qualification requires 100 complete parent judgments, three measured repetitions, passing identifier cases and a 95% Wilson lower endpoint of at least 0.90. A complete, reviewed negative result can be published and clears an older eligibility pointer. The current pointer expires 14 days after observation. The refresh query returns pointers due at seven days for a staging operator or a future scheduled worker. Withdrawal records the reason, removes eligibility and marks dependent open evaluations for recheck in the same transaction. The integration test exercises approval and withdrawal with synthetic reviewer roles. The actual CSV corpus is pending independent review.
