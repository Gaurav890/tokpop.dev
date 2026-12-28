import { execFileSync } from 'node:child_process';

function contextEndpoint(context) {
  const args = ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'];
  if (context) args.push('--', context);
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

/** @param {{DOCKER_CONTEXT?: string, DOCKER_HOST?: string}} [env] */
export function localDockerConnection(env = process.env, inspect = contextEndpoint) {
  const host = env.DOCKER_CONTEXT || !env.DOCKER_HOST ? inspect(env.DOCKER_CONTEXT) : env.DOCKER_HOST;
  if (!host?.startsWith('unix:///')) throw Error('Select a local Docker socket for this rehearsal');
  return ['--host', host];
}
