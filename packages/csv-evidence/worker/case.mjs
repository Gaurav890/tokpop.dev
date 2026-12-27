import { createRequire } from 'node:module';
import { adaptCsv } from './src/adapter.mjs';
const require = createRequire(import.meta.url);
const candidate = process.argv[2];
const input = [];
for await (const bytes of process.stdin) input.push(bytes);
const result = await adaptCsv(candidate, require(candidate), JSON.parse(Buffer.concat(input)));
process.stdout.write(JSON.stringify(result));
