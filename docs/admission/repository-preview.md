# Repository preview and review

An organization owner connects a selected repository at `/integrations/github` and chooses its target branch. In the repository workspace, **Inspect inventory and verify rule** reads the current target, dependency inventory and effective GitHub rules. Classification applies to that inventory digest. Refresh a scan if the base moves. The workspace shows fourteen days of previews, the observation time, the expected check source and whether strict base is present. Rule observations expire after thirty minutes. Bypass visibility remains unknown when the App cannot establish it. [Effective branch rules](https://docs.github.com/en/rest/repos/rules#get-rules-for-a-branch)

## Preview worker

The worker requires the GitHub App credentials, an active selected installation, and both `TOKPOP_GITHUB_APP=1` and `TOKPOP_PREVIEW=1`. Run one pass or watch the durable queue for a specific installation's organization and repository.

```sh
pnpm preview:work ORGANIZATION_ID REPOSITORY_ID
pnpm preview:work ORGANIZATION_ID REPOSITORY_ID --watch
```

It reads pull metadata and pinned Git trees and blobs through the base installation. Missing fork objects, incomplete trees and mismatched blob IDs produce an incomplete result. A new binding schedules a check immediately. Expiry, policy changes and refreshed verifier evidence schedule re-evaluation. Open previews are revisited after fifteen minutes. This worker publishes a neutral `Tokpop / preview` check. Following an uncertain response, the worker reconciles the head, check source and external ID before another write. [Git trees](https://docs.github.com/en/rest/git/trees#get-a-tree) · [Check runs](https://docs.github.com/en/rest/checks/runs#create-a-check-run)

## Verifier evidence

A trusted operator can import an independently verified artifact observation into the selected environment. Obtain its expected SHA-256 digest from the verifier through a trusted channel. It covers the UTF-8 canonical JSON of the validated observation, with object keys sorted recursively.

```sh
pnpm preview:observe REPORT.json EXPECTED_CANONICAL_SHA256
```

The `artifact.observation.v1` report includes the tenant, repository, installation, generation, target, effective policy digest and exact dependency artifact. Its `facts` carry integrity, mandatory behavior, security and license findings. Include a source reference, observation time and expiry within fourteen days. A matching retry is idempotent. Conflicting or out-of-order observations are rejected. Accepted reports retain an immutable copy for the repository audit. Missing independent facts leave the decision incomplete. [Observation contract and import](../../db/preview-observations.ts)

## Policies and exceptions

With `TOKPOP_POLICY=1`, the policy editor can simulate a draft against up to 1,000 retained evaluations from the last thirty days. It reports the sample size and coverage. Publication requires the publisher's simulation of the current policy basis within fifteen minutes. A weaker policy also requires an independent publisher. Repository review cases apply to one eligible item on one PR head and base, with a reason and an expiry of at most 24 hours. The reviewer must be independent of the requester. Changed scope, evidence or policy triggers a fresh evaluation.

The hosted installation rehearsal still needs a non-production organization, fixture repository and test administrator. [Staging rehearsal](../staging.md#github-installation-rehearsal)

The private repository workspace also supports staged admission and protected branch reconciliation when their gates are enabled. [Admission and history operations](staged-admission.md)
