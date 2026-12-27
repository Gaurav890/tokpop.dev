import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import manifest from '../package.json' with { type: 'json' };
import { evaluateHook, hookPlan, hookApply, hookRemove, hookDoctor, nativeEvent } from './hooks.mjs';
import { runCommand } from './runs/index.mjs';
import { serve } from './protocol.mjs';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { importer } from '@tokpop/decision-contracts/shared';
import { canonicalJson } from '@tokpop/decision-contracts';
import {
  storeRelease,
  attach,
  choose,
  exitFor,
  importRelease,
  inspect,
  linkDevice,
  precheck,
  profile,
  request,
  task,
  unlink,
} from './decisions.mjs';
import { ClientError, fail, keyring, load, locked, stateDirectory } from './local.mjs';
const help = `tokpop inspect --project . --importer .
tokpop choose csv.parse@1 --node 24 --module esm --require keep_ids
tokpop catalog refresh [--server HTTPS_ORIGIN]
tokpop catalog import --file PATH --digest SHA256
tokpop link --repo OWNER/REPO [--server HTTPS_ORIGIN]
tokpop precheck --project . --base origin/main
tokpop attach DECISION --pr NUMBER --head OID
tokpop mcp serve --project .
tokpop hooks plan --client claude|codex --scope project|user [--strict]
tokpop hooks apply --plan ID
tokpop hooks remove --client CLIENT --scope SCOPE
tokpop doctor [--client CLIENT]
tokpop run start --decision ID --source claude|codex --local
tokpop run pause|resume|retry|switch|stop|show|send|revoke|purge ID
tokpop run value ID --catalog FILE --digest SHA256
tokpop run list
tokpop unlink
Use --json for machine-readable output.`;
export function argumentsFor(argv, allowed) {
  const flags = {},
    pos = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      pos.push(token);
      continue;
    }
    const key = token.slice(2);
    if (!allowed.includes(key) || Object.hasOwn(flags, key)) fail(64, 'INVALID_ARGUMENT');
    if (['json', 'local', 'preview', 'strict'].includes(key)) {
      flags[key] = true;
      continue;
    }
    const val = argv[++i];
    if (!val || val.startsWith('--')) fail(64, 'MISSING_ARGUMENT');
    flags[key] = val;
  }
  return { flags, pos };
}
async function prompt(text) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return '';
  const ui = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await ui.question(text + ' ')).trim();
  } finally {
    ui.close();
  }
}
async function main(argv) {
  if (!argv.length || argv.includes('--help') || argv[0] === 'help') {
    process.stdout.write(help + '\n');
    return 0;
  }
  const [cmd, ...rest] = argv;
  const options = {
    inspect: ['importer'],
    choose: ['node', 'module', 'require', 'importer', 'base'],
    precheck: ['base'],
    attach: ['pr', 'head'],
    link: ['repo', 'server'],
    catalog: ['file', 'digest', 'server'],
    doctor: ['client', 'scope'],
    hooks: ['client', 'scope', 'client-bin', 'plan', 'strict'],
    mcp: [],
    run: [
      'decision',
      'source',
      'local',
      'file',
      'session',
      'model',
      'model-alias',
      'protocol',
      'basis',
      'reason',
      'workspace',
      'catalog',
      'digest',
      'tier',
      'channel',
      'region',
      'context-band',
      'preview',
    ],
    unlink: [],
  };
  if (!Object.hasOwn(options, cmd)) fail(64, 'UNKNOWN_COMMAND');
  const { flags, pos } = argumentsFor(rest, ['json', 'project', ...options[cmd]]);
  const root = await fs.realpath(path.resolve(flags.project ?? '.'));
  if (!(await fs.stat(root)).isDirectory()) fail(64, 'PROJECT_REQUIRED');
  const dir = await stateDirectory(root),
    ctx = {
      root,
      dir,
      request,
      keyring,
      wait,
      notice: (s) => process.stderr.write(s + '\n'),
      confirm: async (s) => (await prompt(s + ' [y/N]')).toLowerCase() === 'y',
      prompt,
    };
  const expected = { choose: 1, attach: 1, catalog: 1, hooks: 1, mcp: 1 }[cmd] ?? 0;
  if (cmd === 'run' ? pos.length !== (['start', 'list'].includes(pos[0]) ? 1 : 2) : pos.length !== expected)
    fail(64, 'INVALID_ARGUMENT');
  let value,
    code = 0;
  const imp = importer.safeParse(flags.importer ?? '.');
  if (!imp.success) fail(64, 'INVALID_IMPORTER');
  switch (cmd) {
    case 'run':
      value = await runCommand(ctx, pos[0], pos[1], flags);
      break;
    case 'inspect':
      value = await inspect(root, imp.data);
      code = value.issues.length ? 3 : 0;
      break;
    case 'precheck':
      if (!flags.base) fail(64, 'BASE_REQUIRED');
      value = await precheck(root, flags.base, ctx);
      code = exitFor(value.result);
      break;
    case 'choose': {
      if (pos[0] !== task) fail(64, 'UNSUPPORTED_TASK');
      const q = {
        task,
        profile: profile(flags.node ?? process.versions.node.split('.')[0], flags.module, flags.require),
        require: ['keep_ids'],
        importer: imp.data,
      };
      if (flags.base) {
        const { baseOid } = await import('./decisions.mjs');
        q.base_oid = baseOid(root, flags.base);
      }
      value = await choose(ctx, q);
      code = exitFor(value.receipt.action);
      break;
    }
    case 'catalog':
      if (pos[0] === 'refresh') {
        const response = await request(flags.server ?? 'https://tokpop.dev', 'public/release');
        value = await storeRelease(dir, canonicalJson(response.release), response.content_digest);
      } else if (pos[0] === 'import' && flags.file)
        value = await importRelease(dir, flags.file, flags.digest);
      else fail(64, 'INVALID_ARGUMENT');
      break;
    case 'link':
      value = await locked(dir, () => linkDevice(ctx, flags.repo, flags.server ?? 'https://tokpop.dev'));
      break;
    case 'attach':
      value = await attach(ctx, pos[0], Number(flags.pr), flags.head);
      break;
    case 'unlink':
      value = await locked(dir, () => unlink(ctx));
      break;
    case 'mcp':
      if (pos[0] !== 'serve') fail(64, 'INVALID_ARGUMENT');
      await serve(ctx);
      return 0;
    case 'hooks':
      if (pos[0] === 'plan')
        value = await hookPlan(ctx, {
          client: flags.client,
          scope: flags.scope,
          strict: flags.strict,
          clientBin: flags['client-bin'],
        });
      else if (pos[0] === 'apply') value = await hookApply(ctx, flags.plan);
      else if (pos[0] === 'remove') value = await hookRemove(ctx, flags.client, flags.scope);
      else if (pos[0] === 'event') value = await nativeEvent(ctx, flags.client, !!flags.strict);
      else fail(64, 'UNKNOWN_HOOK_COMMAND');
      if (pos[0] === 'event') {
        process.stdout.write(JSON.stringify(value) + '\n');
        return 0;
      }
      break;
    case 'doctor':
      value = flags.client
        ? await hookDoctor(ctx, flags.client, flags.scope)
        : {
            version: manifest.version,
            platform: process.platform,
            node: process.versions.node,
            linked: !!(await load(dir, 'link')),
            mode: 'lookup',
          };
      break;
  }
  process.stdout.write(JSON.stringify(value, null, flags.json ? undefined : 2) + '\n');
  return code;
}
if (!isMainThread && workerData?.event) {
  evaluateHook(
    { root: workerData.root, dir: workerData.dir, request, keyring },
    workerData.event,
    workerData.strict,
  ).then((value) => parentPort.postMessage(value));
} else
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e) => {
      const code = e instanceof ClientError ? e.code : 4;
      process.stderr.write(
        JSON.stringify({ code, error: e instanceof ClientError ? e.message : 'CLIENT_UNAVAILABLE' }) + '\n',
      );
      process.exitCode = code;
    });
