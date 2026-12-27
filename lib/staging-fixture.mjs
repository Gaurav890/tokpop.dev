export function installationFixture(env = process.env) {
  if (env.RAILWAY_ENVIRONMENT_NAME !== 'staging' || env.TOKPOP_GITHUB_APP !== '1') return null;
  const owner = env.TOKPOP_STAGE_FIXTURE_OWNER_ID;
  const organization = env.TOKPOP_STAGE_FIXTURE_ORG_ID;
  const repository = env.TOKPOP_STAGE_FIXTURE_REPO_ID;
  if (
    !env.TOKPOP_STAGE_ENVIRONMENT_ID ||
    env.RAILWAY_ENVIRONMENT_ID !== env.TOKPOP_STAGE_ENVIRONMENT_ID ||
    ![owner, organization, repository].every(
      (id) => /^[1-9]\d{0,15}$/.test(id ?? '') && Number.isSafeInteger(Number(id)),
    )
  )
    throw Error('Expected a staging environment and three numeric fixture IDs.');
  return { owner, organization, repository };
}
