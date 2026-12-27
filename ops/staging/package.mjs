import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const roots = new Set([
  'app',
  'db',
  'drizzle',
  'lib',
  'ops',
  'packages',
  'public',
  'package.json',
  'pnpm-workspace.yaml',
  'pnpm-lock.yaml',
  'next.config.ts',
  'postcss.config.mjs',
  'tsconfig.json',
]);
export function stageManifest(pkg) {
  return { ...pkg, scripts: { ...pkg.scripts, start: 'node ops/staging/server.mjs' } };
}
export function packageStaging(target = mkdtempSync(join(tmpdir(), 'tokpop-stage-')), platform = 'railway') {
  if (!['railway', 'vercel'].includes(platform)) throw Error('Expected railway or vercel.');
  const included = new Set(roots);
  if (platform === 'vercel') included.add('vercel.json');
  target = resolve(target);
  const path = relative(root, target);
  if (!path.startsWith('..' + sep) || (existsSync(target) && readdirSync(target).length))
    throw Error('Use an empty staging directory outside the checkout.');
  mkdirSync(target, { recursive: true });
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z', '--', ...included], {
    cwd: root,
    maxBuffer: 16 * 1024 * 1024,
  })
    .toString()
    .split('\0')
    .filter(Boolean)
    .sort();
  const digest = createHash('sha256');
  for (const file of files) {
    const parts = file.split('/');
    if (
      !included.has(parts[0]) ||
      parts.some((p) => p.startsWith('.') || p === '__snapshots__') ||
      /\.(?:test|postgres)\.[^.]+$/.test(file)
    )
      continue;
    if (!existsSync(join(root, file))) continue;
    if (!lstatSync(join(root, file)).isFile() || /\.(?:pem|key|zip|log|tgz)$/i.test(file))
      throw Error('Unexpected staging source.');
    const dest = join(target, file);
    mkdirSync(dirname(dest), { recursive: true });
    if (file === 'package.json' && platform === 'railway')
      writeFileSync(
        dest,
        JSON.stringify(stageManifest(JSON.parse(readFileSync(join(root, file), 'utf8'))), null, 2) + '\n',
      );
    else cpSync(join(root, file), dest);
    digest.update(file + '\0').update(createHash('sha256').update(readFileSync(dest)).digest());
  }
  if (platform === 'railway') cpSync(join(target, 'ops/staging/railway.json'), join(target, 'railway.json'));
  return { directory: target, digest: digest.digest('hex') };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(packageStaging(process.argv[2], process.argv[3])));
