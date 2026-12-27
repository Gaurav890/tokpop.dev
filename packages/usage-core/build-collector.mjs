import { readFileSync, writeFileSync } from 'node:fs';
const source = new URL('./src/activity-v1.mjs', import.meta.url);
const bytes = readFileSync(source);
for (const name of ['cli', 'adapters']) {
  const target = new URL('../' + name + '/src/activity-v1.mjs', import.meta.url);
  if (process.argv.includes('--check')) {
    if (!readFileSync(target).equals(bytes)) throw new Error('Rebuild the collector compatibility module.');
  } else writeFileSync(target, bytes);
}
