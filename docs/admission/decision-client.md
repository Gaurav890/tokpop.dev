# Dependency decisions and local runs

The standalone client uses the same selection rules as the API. Its distribution contains the executable and its SHA-256 checksum. Build and exercise the release with Node 22.13 or later.

```sh
pnpm install --frozen-lockfile
pnpm build:decision
node packages/decision-cli/smoke.mjs
node packages/decision-cli/dist/tokpop.cjs --help
```

## Choose and verify

```sh
tokpop inspect --project . --importer . --json
tokpop choose csv.parse@1 --node 22 --module esm --require keep_ids
tokpop precheck --project . --base origin/main --json
tokpop link --repo OWNER/REPO --server https://YOUR-STAGING-HOST
tokpop attach DECISION_ID --pr 42 --head COMMIT_OID
tokpop unlink
```

Unlinked choices use local public evidence. A fresh installation returns `review` until reviewed evidence is available. An explicit `catalog refresh --server HTTPS_ORIGIN` retrieves the public release. Offline imports take `catalog import --file PATH --digest SHA256` with a trusted digest. Snapshots carry a separate withdrawal status and public refreshes expire after 15 minutes. The offline release contains aggregate paired timing intervals. Individual benchmark records stay in evidence storage.

Browser linking displays the repository name and a one-use code. The signed-in member chooses read, create, attach, or combined access to one repository. The CLI stores the exchanged credential in the macOS Keychain or Linux Secret Service. Unlink revokes the server credential and clears the private decision cache. Private prechecks report a provisional result. The API verifies the protected base, PR actor, head, artifact, policy and evidence before queuing a check. A signed-in owner of a current decision can also open `/api/v2/decisions/DECISION_ID/attach` to verify the PR and head in the browser. Exit codes are 0 for eligible or verified no-op, 2 for denial or no match, 3 for review, 4 for unavailable and 64 for invalid arguments.

## Local agent integration

Start the read-only standard I/O server with `tokpop mcp serve --project PATH`. It exposes `resolve_dependency`, `explain_decision` and `check_dependency_diff`. All three use the selected project. [MCP standard I/O transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

```sh
tokpop hooks plan --client claude --scope project --strict
tokpop hooks apply --plan PLAN_ID
tokpop doctor --client claude
tokpop hooks remove --client claude --scope project
```

Use `--client codex` for the second adapter. Use `--client-bin /absolute/path` at planning time for a desktop-bundled executable. A plan records the native client version, binary checksum, configuration fingerprint, scope and expiry. Review its command before applying it. An allowed edit continues through the client's normal permission handling. Unknown versions return lookup mode. In Codex, review the exact definition in the native `/hooks` menu and enable it. Doctor reports the configuration and adapter self-test. The client's menu shows native trust. [Claude Code hook reference](https://code.claude.com/docs/en/hooks) · [Codex hook reference](https://developers.openai.com/codex/hooks)

## Capture a dedicated run

```sh
tokpop run start --decision DECISION_ID --source claude --local
tokpop run pause RUN_ID
tokpop run resume RUN_ID --source claude
tokpop run retry RUN_ID --reason assertion_failed
tokpop run switch RUN_ID --decision ANOTHER_DECISION_ID --source codex
tokpop run stop RUN_ID
tokpop run show RUN_ID --preview
tokpop run send RUN_ID --workspace WORKSPACE_ID
tokpop run revoke RUN_ID
tokpop run purge RUN_ID --local
```

Start requires a saved eligible decision, an exact dedicated file, the expected session and model, and foreground confirmation. Supply those fields with `--file`, `--session` and `--model`, or enter them interactively. Exec JSON and App Server input have distinct protocols. Use `--protocol app-server-v2` for an App Server file. Pause seals the active range. Resume, retry and switch request a new binding. Stop removes the private source path, session ID and boundary key from the run record. The preview shows normalized events, gaps and omitted fields.

Send displays the payload locally, requires an interactive confirmation, then displays a separate browser consent URL for the chosen workspace. Each consent pins the digest and scope of every span. A server transaction verifies the certified source catalog, account, device link and selected artifact and accepts the exact preview once. Contributions retain local-only timing. Revoke closes the grant. Local purge reports the remote status separately.

## Service gates

Decision endpoints require `TOKPOP_DECISIONS=1`. Run transfer and contribution endpoints require the separate `TOKPOP_RUN_SHARE=1` gate. Both default to disabled. Synthetic integration tests use disposable databases, fixture identities, reviewed fixture releases and normalized fixture events. The hosted rollout also needs independent evidence review and an authorized test installation. [Repository preview worker and review](repository-preview.md)

## Verified distribution

The fifth delivery's local 0.1.1 tarball has SHA-256 `b2f289f827fcc58c5bacd723485938f7fc08cba351284afc1549ebbf5b21c2c9`. Its bundled executable has SHA-256 `d22e55288a0acfef01e8d2dc0c0660157f149f6d8c946f3e86743640c0fb5b70`. [Local valuation and private rate catalogs](../metering/dedicated-intake.md#local-valuation)

The fourth delivery's 0.1.0 tarball has SHA-256 `a3e712b10d13c284e76fa19e452a39fe3d9a51f2fbc40834c7f07844c85df209`. Its bundled executable has SHA-256 `b1f0e8ef85ebe89bd543fdd1f1bb525f8f2187db4908c6642bcb1f513329a708`.

| Native client | Platforms exercised | Observed result |
| --- | --- | --- |
| Claude Code 2.1.358 | macOS 26.5 arm64 and Linux x86-64 | A real manifest edit requesting the wrong dependency version received a native denial. The corrected edit wrote the selected exact version. Removal cleared the owned hook. |
| Codex CLI 0.180.0-alpha.5.1 | macOS 26.5 arm64 and Linux x86-64 | The native client discovered the new hook as untrusted. After individual review in its menu, the hook denied the mismatched command. Only the corrected exact version reached the fixture package manager. After removal the native client discovered zero matching hooks. |
