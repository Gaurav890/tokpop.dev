# Policy and installation foundations

## Published policy

Policy is tenant-bound. The effective rules combine enterprise, organization and repository revisions in order. Hard denials, allowed registry origins, exact scoped approvals, managed bindings, evidence age and confidence constraints apply to each changed artifact. A managed binding requires an exact current selection. An unmapped item may use a current exact standing approval. Incomplete input takes precedence at the evaluation level and retains every item reason.

`GET /api/v2/policies/{tenant}` returns the current scope revision, effective revision, digest and rules. A `repository` query parameter selects a repository override and requires current repository access. Enterprise constraints come from separately administered published versions. The editor API writes organization or repository policy.

- `POST /api/v2/policies/{tenant}/draft` accepts a repository ID or null and a closed rules document. It freezes the active lineage digest.
- `POST /api/v2/policies/{tenant}/simulate` accepts a draft ID or null. Supply a closed hypothetical input for an item-level comparison, or omit it for a 30-day comparison over up to 1,000 retained evaluations. The result includes unknown cases and missing coverage.
- `POST /api/v2/policies/{tenant}/publish` takes the draft, repository, expected revision and quoted `If-Match` digest. A changed ancestor or competing publication returns 409. A weakening revision requires a different authorized person. The version, active pointer, audit transition and recheck queue commit together.

An editor needs a fresh owner or editor session. Repository-scoped writes also require current write access. A trusted evaluator uses the published policy reader, which checks the request’s policy revision and digest. Draft and simulation routes return private, uncached responses. D11 supplies the resolver and the full admission caller.

## Staged GitHub App

The private App configuration requests Metadata, Contents and Pull requests read, plus Checks write. Queue support is disabled. The registration helper produces a prefilled GitHub registration URL for the organization administrator. Supply the staging backend’s HTTPS origin and a separate fixture organization. The Railway preview supports an optional rehearsal bound to one operator, organization and repository. It is disabled until those inputs and the staging credentials are supplied. [Staging rehearsal](../staging.md#github-installation-rehearsal) · [GitHub App registration parameters](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-using-url-parameters)

```sh
node packages/github-app/registration.mjs "$fixture_org" "$staging_origin"
```

The separate App credentials and webhook secret belong in the staging secret store. The owner starts installation through `POST /api/v2/installations` with the numeric organization ID, repository ID and target. The callback consumes an owner-bound state within ten minutes. It verifies the expected App, selected-repository installation, active status, repository owner and permissions. It compares the App user’s immutable provider ID with the tenant owner and checks administrator rights using that user's authorization. A newly minted repository-scoped installation token verifies inventory. [GitHub App user authorization](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app) · [Installation token scope](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)

The webhook route verifies the signed raw body before parsing it. A delivery ID commits once with its normalized event and work item. Stored fields cover event type, action, relevant numeric IDs and object IDs. Commit messages, PR bodies, file lists and source are discarded. Suspension, deletion and inventory removal fence access. Unsuspension requires fresh verification. Consumers must recheck the stored installation generation when taking work. D16 and D20 implement pinned-tree evaluation and check publication. [GitHub webhook signature verification](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)
