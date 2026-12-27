import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createInterface } from 'node:readline';

const [candidate, deadline] = process.argv.slice(2);
const maxOutput = 1024 * 1024;
const probe = {
  runtime: process.version, architecture: process.arch, uid: process.getuid(),
  interfaces: Object.keys(networkInterfaces()).sort(),
  readOnly: /\s\/\s+\S+\s+ro[,\s]/m.test(readFileSync('/proc/mounts', 'utf8')),
  socketAbsent: !existsSync('/var/run/docker.sock'), locale: process.env.LANG,
  environment: Object.keys(process.env).sort(),
};
if (probe.uid === 0 || probe.architecture !== 'x64' || !probe.readOnly || !probe.socketAbsent ||
    probe.interfaces.some((n) => n !== 'lo')) throw Error('Worker isolation failed.');
process.stdout.write(JSON.stringify(probe) + '\n');

async function runCase(chunks) {
  const start = performance.now();
  const child = spawn(process.execPath, ['case.mjs', candidate], {
    env: { LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'ignore'], detached: true,
  });
  let size = 0, peakKib = 0, failure;
  const parts = [];
  function stop(reason) {
    failure ??= reason;
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
  }
  const timer = setTimeout(() => stop('timeout'), Number(deadline));
  const sample = setInterval(() => {
    try {
      const match = /^VmHWM:\s+(\d+) kB/m.exec(readFileSync('/proc/' + child.pid + '/status', 'utf8'));
      if (match) peakKib = Math.max(peakKib, Number(match[1]));
    } catch { /* Process completed between samples. */ }
  }, 5);
  child.stdout.on('data', (part) => {
    size += part.length;
    if (size > maxOutput) stop('output_limit');
    else parts.push(part);
  });
  child.stdin.on('error', () => {});
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  child.stdin.end(JSON.stringify(chunks));
  let result;
  try {
    const code = await exited;
    if (!failure && code !== 0) failure = 'candidate_exit';
    if (!failure) {
      try { result = JSON.parse(Buffer.concat(parts)); } catch { failure = 'invalid_output'; }
    }
  } finally {
    clearTimeout(timer); clearInterval(sample);
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* No remaining processes. */ }
  }
  return { result: result ?? (failure === 'timeout' ? { timeout: true } : { failure }), wall_ms: performance.now() - start, peak_kib: peakKib };
}
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (Buffer.byteLength(line) > 256 * 1024) throw Error('Input limit.');
  process.stdout.write(JSON.stringify(await runCase(JSON.parse(line))) + '\n');
}
