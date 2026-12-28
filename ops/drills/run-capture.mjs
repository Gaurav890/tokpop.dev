import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { localDockerConnection } from './local-docker.mjs';

const [image, sessionClient, threadClient, ...extra] = process.argv.slice(2);
if (!image || image.startsWith('-') || !sessionClient || !threadClient || extra.length)
  throw Error('Use drill:capture LOCAL_NODE_IMAGE LINUX_SESSION_BINARY LINUX_THREAD_BINARY');
const connection = localDockerConnection();
const docker = (args) => execFileSync('docker', [...connection, ...args], { encoding: 'utf8' }).trim();
const imageId = docker(['image', 'inspect', '--format', '{{.Id}}', image]);
if (!/^sha256:[a-f0-9]{64}$/.test(imageId)) throw Error('Local Node image required');
const mounts = [
  [realpathSync(sessionClient), '/pins/claude'],
  [realpathSync(threadClient), '/pins/codex'],
  [fileURLToPath(new URL('./native-capture.mjs', import.meta.url)), '/fixture/ops/drills/native-capture.mjs'],
  [
    fileURLToPath(new URL('../../packages/usage-core/src/', import.meta.url)),
    '/fixture/packages/usage-core/src',
  ],
];
if (!mounts.slice(0, 2).every(([local]) => statSync(local).isFile()))
  throw Error('Provide individual pinned executable files');
const binds = mounts.flatMap(([local, remote]) => {
  if (local.includes(',')) throw Error('Choose fixture input paths without commas');
  return ['--mount', 'type=bind,src=' + local + ',dst=' + remote + ',readonly'];
});
execFileSync(
  'docker',
  [
    ...connection,
    'run',
    '--rm',
    '--pull=never',
    '--network',
    'none',
    '--user',
    '1000:1000',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '256',
    '--memory',
    '2g',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=192m,mode=1777',
    '--tmpfs',
    '/home/node:rw,nosuid,nodev,size=96m,mode=0700,uid=1000,gid=1000',
    '--workdir',
    '/tmp',
    ...binds,
    '--entrypoint',
    'node',
    imageId,
    '/fixture/ops/drills/native-capture.mjs',
  ],
  { stdio: 'inherit' },
);
