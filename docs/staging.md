# Tokpop staging

Open the team-protected Vercel staging site to test Tokpop. Its API requests go to Railway’s `staging-api` service, which connects to a private staging PostgreSQL database. [Staging site](https://tokpop-staging.vercel.app) · [Vercel staging settings](https://vercel.com/gaurav890s-projects/ai-native-profile/settings/environments/staging) · [Railway staging dashboard](https://railway.com/project/6ceec3b8-c332-45a3-8dae-8927f36bf799?environmentId=2d4303ec-2161-464e-9313-ab917f40bc71)

The Railway service serves the guest homepage, dashboard, card, built-in example image, static assets, liveness and database readiness. It strips session cookies on those routes. At startup it checks the environment ID, database host and feature flags, then applies the reviewed migrations before listening. [Railway staging service](https://staging-api-staging-050b537a.up.railway.app) · [Database readiness through Vercel](https://tokpop-staging.vercel.app/api/health)

## Verified staging release

GitHub staging, the protected Vercel frontend and the Railway application package were verified for sixth-delivery commit `caf8af037441f9b08747c24db46a8ba60f8664d5`. All four [CI jobs](https://github.com/Gaurav890/tokpop.dev/actions/runs/52155638279) passed.

| Service | Source | Deployment |
| --- | --- | --- |
| Vercel frontend | Git staging at `caf8af0` | [Staging deployment](https://vercel.com/gaurav890s-projects/ai-native-profile/A1eU8bRKbnFryQThj67JD75mDFzB) |
| Railway API | Guarded staging package SHA-256 `de6b433cce81970cc4f9579d5742a33a84a0e92e2197c20fa3f896ca9930416d` | [Staging deployment](https://railway.com/project/6ceec3b8-c332-45a3-8dae-8927f36bf799/service/f51fd3cc-1cb8-4e81-b053-7e87da2b9aea?environmentId=2d4303ec-2161-464e-9313-ab917f40bc71&id=86ab6b1b-e6f3-42b0-8004-3f324096b63c) |

Railway reported revision `0023_repository_enrollment_epochs`. Eleven HTTP checks passed, covering the guest surfaces, image, readiness and denied upload routes. The protected Vercel frontend returned database readiness through Railway. Anonymous requests went to team sign-in.

## Deploying to staging

The package helper copies application source into an empty directory outside the checkout and records a digest. It excludes Git metadata, local secrets, untracked exports and test suites. The Railway package starts the guarded staging server. The Vercel package uses the project's Next.js configuration and normal start script.

```sh
stage_root=$(mktemp -d)
node ops/staging/package.mjs "$stage_root/railway" railway
node ops/staging/package.mjs "$stage_root/vercel" vercel
```

From the Railway package directory, link the project’s `staging` environment and `staging-api` service. Select both explicitly in `railway up`. Set `TOKPOP_STAGE_ENVIRONMENT_ID` to the environment ID, `TOKPOP_STAGE_DATABASE_HOST` to the private database hostname and `DATABASE_URL` to the staging PostgreSQL service reference.

The Vercel custom environment tracks the Git branch `staging`. The sixth delivery deployed through that connection. For a direct staging release, link the existing `gaurav890s-projects/ai-native-profile` project in the Vercel package directory and run `vercel deploy --target=staging`. Target-scoped variables point `BACKEND_URL` and `PUBLIC_APP_URL` to the paired staging services, set `NEXT_TELEMETRY_DISABLED=1`, and keep the App, policy and run-sharing gates disabled. [Vercel environments](https://vercel.com/docs/deployments/environments)

## GitHub installation rehearsal

The existing staging service can exercise a private App once a non-production organization, its fixture repository and a test administrator have been identified. All credentials for the rehearsal belong to staging.

1. Set `TOKPOP_STAGE_FIXTURE_ORG_ID`, `TOKPOP_STAGE_FIXTURE_REPO_ID` and `TOKPOP_STAGE_FIXTURE_OWNER_ID` to their numeric GitHub IDs. Register the private App with the staging origin and select only the fixture repository during installation. Set the `TOKPOP_APP_*` credentials from that registration. [App registration and permissions](admission/staged-foundations.md#staged-github-app).
2. Configure a staging sign-in client with callback `/api/auth/github/callback`. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and a dedicated `SESSION_SECRET`. Set `PUBLIC_APP_URL` and `TOKPOP_APP_ORIGIN` to the same staging HTTPS origin. Apply these settings and `TOKPOP_GITHUB_APP=1` together to the staging service.
3. Sign in as the named test administrator at `/api/auth/github/start`. The callback checks the numeric account ID before saving anything and discards the sign-in token. In the service’s staging shell run `node ops/staging/server.mjs fixture-owner`. This binds that account to the staging organization and records the grant once.
4. From that browser session send a same-origin `POST /api/v2/installations` with the string fields `tenant`, `repository` and `target` (the fixture branch). Open the returned URL. The callback verifies the operator, selected repository and installation against GitHub. Redeliver a fixture webhook to test deduplication.
5. To return to the public preview, remove the staging provider secrets and set `TOKPOP_GITHUB_APP=0` in the same environment update. Activity uploads, run sharing, policy writes and billing stay disabled throughout the rehearsal.

## Production release

Production promotion requires explicit owner authorization. Record the tested source revision and deployment pair. For an authorized release, deploy that revision to Railway production with its production database and verify readiness. Build and release the same revision on Vercel with the production backend URL and public origin. Verify the public route and its API together. Each environment retains its own data, credentials and feature settings. Independent corpus approval, hosted installation verification and a restored-production migration rehearsal are still open.
