# Dependency snapshot comparison

`@tokpop/dependency-diff` exports `diffDependencies(before, after, registries?)`. Each tree maps repository-relative paths to pinned UTF-8 contents. A null entry represents an unresolved symlink. Callers must supply the complete manifest, lock, workspace, patch and policy/configuration inventory for each tree. The function performs no I/O and never evaluates package code.

An npm v2/v3 comparison uses the single root and its resolved packages map. A pnpm 9 comparison joins the workspace package selection, importer declarations, packages, snapshots and reachable edges. Registry artifacts carry exact integrity, normalized registry, peer context, SHA-256 of patch bytes when present, and a deterministically ordered closure digest. pnpm's own v9 patch marker is checked separately. Workspace links resolve inside the supplied workspace and receive opaque local identities. An unclassified origin, range or closure produces a review or incomplete result.

`changes` contains canonical D03 direct changes, sorted by importer and name. `issues` explains exclusions or incomplete coverage. Only a complete result with zero changes represents a verified dependency no-op. Neither a parser result nor a matching checksum confers admission. Unsupported registry configuration, multiple managers and missing required files must be resolved by the caller before admission.

The frozen pnpm fixture retains fflate, the peer-qualified next resolution, the root override, and 93 reachable packages from the Tokpop baseline. It uses a fictional local workspace member. The tests also exercise the installed library on npm v2/v3, a lock-only version change, source rewrites, missing locks, changed peers and patch metadata.
