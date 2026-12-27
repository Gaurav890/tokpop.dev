# CSV conformance suite

Revision 1 freezes 100 independently specified parent cases for `csv.parse@1`. Inputs and expected records were authored before exercising the candidate libraries. The release manifest records each family's allocation, partition and salted content digest. Every case carries its own provenance, license, oracle and review field. Reviewer assignments and independence approval are pending.

| Family | Public | Restricted |
| --- | ---: | ---: |
| Identifiers and text | 19 | 5 |
| Quoted data | 18 | 4 |
| Headers and shape | 14 | 4 |
| Malformed input | 13 | 3 |
| Streaming and bounds | 16 | 4 |

The public checkout contains 80 bodies. Custodians supply the other 20 through a private file to the verifier. `TOKPOP_CSV_HOLDOUTS=/private/path/parents.json pnpm test:evidence` verifies all commitments. `pnpm test:evidence` exercises the public partition, three pinned parser APIs and the independent grader. The candidate receives encoded input chunks only. Parsed strings retain their type and exact content, including leading zeros. Invalid input expects one specified error class and zero partial rows. Distinct repetitions of one parent count once. Timeouts, missing runs and inconsistent outputs have separate outcomes.

`fixtures/candidate-inputs.json` records the actual registry, tarball integrity and dependency closure for each test library, plus digests of the adapter, options and independent grader. Tests rederive the pins from the repository lock and the source files. Runtime image qualification and worker isolation belong to D09.

The adapter pins a comma delimiter, UTF-8, string fields and case-sensitive unique headers. It accepts LF and CRLF, records width errors explicitly and bounds input and output. Package-specific parsing differences can yield failures. The verifier compares output outside the candidate and fingerprints the artifact, adapter, options, runtime and verifier separately. D09 supplies sandbox execution, artifact acquisition, independent review and publication. This corpus has no released score or eligible decision cell.
