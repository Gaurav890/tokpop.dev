import { pathToFileURL } from 'node:url';
export const permissions = Object.freeze({
  metadata: 'read',
  contents: 'read',
  pull_requests: 'read',
  checks: 'write',
});
export const events = ['pull_request', 'push', 'check_run', 'check_suite', 'repository'];
export function requestedPermissions(queue, ruleEvents, actions = false) {
  return {
    ...permissions,
    ...(actions && { actions: 'read' }),
    ...(queue && { merge_queues: 'read' }),
    ...(ruleEvents && { administration: 'read' }),
  };
}
export function registration(
  org,
  origin,
  name = 'Tokpop Staging',
  queue = process.env.TOKPOP_MERGE_QUEUE === '1',
  ruleEvents = process.env.TOKPOP_RULE_EVENTS === '1',
  actions = process.env.TOKPOP_RUN_PROOF === '1' && process.env.TOKPOP_ASSERTION_ACTIONS === '1',
) {
  const base = new URL(origin);
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(org) || base.protocol !== 'https:' || base.origin !== origin)
    throw Error('Invalid staging App settings.');
  const url = new URL('https://github.com/organizations/' + org + '/settings/apps/new');
  const params = {
    name,
    url: origin,
    public: 'false',
    webhook_active: 'true',
    webhook_url: origin + '/api/v2/webhooks/github',
    request_oauth_on_install: 'true',
    'callback_urls[]': origin + '/api/v2/installations/callback',
    ...requestedPermissions(queue, ruleEvents, actions),
  };
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  for (const event of [
    ...events,
    ...(queue ? ['merge_group'] : []),
    ...(ruleEvents ? ['repository_ruleset', 'branch_protection_rule'] : []),
  ])
    url.searchParams.append('events[]', event);
  return url.href;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(registration(...process.argv.slice(2)));
