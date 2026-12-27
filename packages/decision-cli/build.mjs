import { build } from 'esbuild';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const file = 'dist/tokpop.cjs';
await build({
  entryPoints: ['src/main.mjs'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22.13',
  outfile: file,
  banner: { js: '#!/usr/bin/env node' },
  legalComments: 'eof',
});
await chmod(file, 0o755);
await writeFile(
  'dist/SHA256SUMS',
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex') + '  tokpop.cjs\n',
);
