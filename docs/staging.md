# Tokpop staging

Open the team-protected Vercel staging site to test Tokpop. Its API requests go to Railway’s `staging-api` service, which connects to a private staging PostgreSQL database. [Staging site](https://tokpop-staging.vercel.app) · [Vercel staging settings](https://vercel.com/gaurav890s-projects/ai-native-profile/settings/environments/staging) · [Railway staging dashboard](https://railway.com/project/6ceec3b8-c332-45a3-8dae-8927f36bf799?environmentId=2d4303ec-2161-464e-9313-ab917f40bc71)

The Railway service serves the guest homepage, dashboard, card, built-in example image, static assets, liveness and database readiness. It strips session cookies on those routes. At startup it checks the environment ID, database host and feature flags, then applies the reviewed migrations before listening. [Railway staging service](https://staging-api-staging-050b537a.up.railway.app) · [Database readiness through Vercel](https://tokpop-staging.vercel.app/api/health)

## Verified staging release

| Service | Source digest | Deployment |
| --- | --- | --- |
| Vercel frontend | `c5ddc089948a24bc98f2f4c1a30713afee9d3aa084c9fd9452a98c344e32bef1` | [Staging deployment](https://vercel.com/gaurav890s-projects/ai-native-profile/3UgYbNXDF8RnhxcWT6qy3xFzjK5T) |
| Railway API | `b59f9113d034e6a40a77711b7d48ccef143019656638e69000aabfd1e81be251` | [Staging deployment](https://railway.com/project/6ceec3b8-c332-45a3-8dae-8927f36bf799/service/f51fd3cc-1cb8-4e81-b053-7e87da2b9aea?environmentId=2d4303ec-2161-464e-9313-ab917f40bc71&id=67d4783d-4ce3-47f4-ad8b-082881cd2f6e) |

The packages came from the same tested checkout. Railway reported revision `0008_run_account_lifecycle`. Eleven HTTP checks passed, including the SVG demo card, readiness and denied upload routes. A signed-in browser opened the Vercel homepage, rendered its example image and received `{"status":"ok"}` from Railway through the frontend. Anonymous Vercel traffic goes to team sign-in. The local OIDC test credential received HTTP 403 on this custom target.

## Deploying to staging

The package helper copies application source into an empty directory outside the checkout and records a digest. It excludes Git metadata, local secrets, untracked exports and test suites. The Railway package starts the guarded staging server. The Vercel package uses the project's Next.js configuration and normal start script.

```sh
stage_root=$(mktemp -d)
node ops/staging/package.mjs "$stage_root/railway" railway
node ops/staging/package.mjs "$stage_root/vercel" vercel
```

From the Railway package directory, link the project’s `staging` environment and `staging-api` service. Select both explicitly in `railway up`. Set `TOKPOP_STAGE_ENVIRONMENT_ID` to the environment ID, `TOKPOP_STAGE_DATABASE_HOST` to the private database hostname and `DATABASE_URL` to the staging PostgreSQL service reference.

From the Vercel package directory, link the existing `gaurav890s-projects/ai-native-profile` project and run `vercel deploy --target=staging`. The custom target also tracks the branch name `staging`. This release was uploaded directly. Its six target-scoped variables set `BACKEND_URL` to the Railway staging URL, `PUBLIC_APP_URL` to the Vercel staging URL, `NEXT_TELEMETRY_DISABLED=1` and the three App, policy and run-sharing flags to zero. [Vercel environments](https://vercel.com/docs/deployments/environments)

## GitHub installation rehearsal

The existing staging service can exercise a private App once a non-production organization, its fixture repository and a test administrator have been identified. All credentials for the rehearsal belong to staging.

1. Set `TOKPOP_STAGE_FIXTURE_ORG_ID`, `TOKPOP_STAGE_FIXTURE_REPO_ID` and `TOKPOP_STAGE_FIXTURE_OWNER_ID` to their numeric GitHub IDs. Register the private App with the staging origin and select only the fixture repository during installation. Set the `TOKPOP_APP_*` credentials from that registration. [App registration and permissions](admission/staged-foundations.md#staged-github-app).
2. Configure a staging sign-in client with callback `/api/auth/github/callback`. Set `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` and a dedicated `SESSION_SECRET`. Set `PUBLIC_APP_URL` and `TOKPOP_APP_ORIGIN` to the same staging HTTPS origin. Apply these settings and `TOKPOP_GITHUB_APP=1` together to the staging service.
3. Sign in as the named test administrator at `/api/auth/github/start`. The callback checks the numeric account ID before saving anything and discards the sign-in token. In the service’s staging shell run `node ops/staging/server.mjs fixture-owner`. This binds that account to the staging organization and records the grant once.
4. From that browser session send a same-origin `POST /api/v2/installations` with the string fields `tenant`, `repository` and `target` (the fixture branch). Open the returned URL. The callback verifies the operator, selected repository and installation against GitHub. Redeliver a fixture webhook to test deduplication.
5. To return to the public preview, remove the staging provider secrets and set `TOKPOP_GITHUB_APP=0` in the same environment update. Activity uploads, run sharing, policy writes and billing stay disabled throughout the rehearsal.

## Production release

Production promotion requires explicit owner authorization. Record the tested source revision and deployment pair. For an authorized release, deploy that revision to Railway production with its production database and verify readiness. Build and release the same revision on Vercel with the production backend URL and public origin. Verify the public route and its API together. Each environment retains its own data, credentials and feature settings. Independent corpus approval, hosted installation verification and a restored-production migration rehearsal are still open.
