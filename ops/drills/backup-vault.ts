import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { localDockerConnection } from './local-docker.mjs';

export const retentionMs = 35 * 86_400_000;
const snapshotName = /^(\d{13})-[a-f0-9]{32}$/;
const image = 'postgres:18.7';
const maxBuffer = 384 * 1024 * 1024;

export function expiredSnapshots(names: string[], now: number) {
  return names.filter((name) => {
    const match = snapshotName.exec(name);
    if (!match || !Number.isSafeInteger(now) || Number(match[1]) > now)
      throw Error('Unrecognized fixture snapshot');
    return now - Number(match[1]) >= retentionMs;
  });
}

export function inventoryDigest(dir: string) {
  const hash = createHash('sha256');
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (!/^(?:base|manifest|[A-F0-9]{24}|[a-f0-9]{64}[.]json)[.]enc$/.test(name) || !lstatSync(path).isFile())
      throw Error('Unexpected backup object');
    hash
      .update(name)
      .update(Buffer.from([0]))
      .update(createHash('sha256').update(readFileSync(path)).digest());
  }
  return hash.digest('hex');
}

// Archive and recovery material use separate disposable volumes. Each helper sees one volume and no network.
export class RehearsalVault {
  private readonly run = randomUUID().replaceAll('-', '');
  private readonly volumes: string[] = [];
  private connection: string[] = [];

  private docker(args: string[], input?: Buffer) {
    return execFileSync('docker', [...this.connection, ...args], {
      input,
      maxBuffer,
      timeout: 90_000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }

  open() {
    this.connection = localDockerConnection();
    this.docker(['image', 'inspect', image, '--format', '{{.Id}}']);
    for (const purpose of ['archive', 'custody']) {
      const name = 'tokpop-recovery-' + this.run + '-' + purpose;
      this.docker(['volume', 'create', '--label', 'tokpop.rehearsal=' + this.run, name]);
      this.volumes.push(name);
    }
  }

  private helper(volume: string, write: boolean, script: string, args: string[], bytes?: Buffer) {
    if (!this.volumes.includes(volume)) throw Error('Unknown rehearsal volume');
    return this.docker(
      [
        'run',
        '--rm',
        '-i',
        '--pull=never',
        '--network',
        'none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt',
        'no-new-privileges',
        '--mount',
        'type=volume,src=' + volume + ',dst=/vault' + (write ? '' : ',readonly'),
        '--entrypoint',
        'sh',
        image,
        '-eu',
        '-c',
        script,
        'fixture',
        ...args,
      ],
      bytes,
    );
  }

  save(created: number, archive: string, custody: string) {
    const snapshot = created + '-' + this.run;
    if (!snapshotName.test(snapshot)) throw Error('Invalid capture time');
    for (const [i, dir] of [archive, custody].entries()) {
      const bytes = execFileSync('tar', ['-cf', '-', '-C', dir, '.'], {
        maxBuffer,
        env: { ...process.env, COPYFILE_DISABLE: '1' },
      });
      try {
        this.helper(
          this.volumes[i],
          true,
          'umask 077; mkdir "/vault/$1"; tar --no-same-owner -xf - -C "/vault/$1"',
          [snapshot],
          bytes,
        );
      } finally {
        bytes.fill(0);
      }
    }
    return snapshot;
  }

  restore(snapshot: string, archive: string, custody: string) {
    if (!snapshotName.test(snapshot)) throw Error('Invalid snapshot');
    for (const [i, dir] of [archive, custody].entries()) {
      const bytes = this.helper(this.volumes[i], false, 'tar -cf - -C "/vault/$1" .', [snapshot]);
      try {
        execFileSync('tar', ['-xf', '-', '-C', dir], { input: bytes, stdio: 'pipe' });
      } finally {
        bytes.fill(0);
      }
    }
  }

  expire(now: number) {
    return this.volumes.map((volume) => {
      const inventory = () =>
        this.helper(volume, false, 'ls -A1 /vault', []).toString().trim().split('\n').filter(Boolean);
      const expired = expiredSnapshots(inventory(), now);
      for (const name of expired) this.helper(volume, true, 'rm -r -- "/vault/$1"', [name]);
      return { removed: expired.length, remaining: inventory().length };
    });
  }

  close() {
    for (const volume of this.volumes) {
      const owner = this.docker([
        'volume',
        'inspect',
        '--format',
        '{{index .Labels "tokpop.rehearsal"}}',
        volume,
      ])
        .toString()
        .trim();
      if (owner !== this.run) throw Error('Unexpected fixture volume owner');
      this.docker(['volume', 'rm', volume]);
    }
  }
}
