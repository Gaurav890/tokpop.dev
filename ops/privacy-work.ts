import { readFileSync, writeFileSync } from 'node:fs';
import { closeDatabase } from '../db/client';
import { purgeDue, reconcileErasureRestore } from '../db/erasure';
import { sealErasureJournal } from '../lib/erasure-journal';
import { staged } from '../lib/staged-api';
staged('PRIVACY_OPS');
const [op, arg, ...extra] = process.argv.slice(2);
try {
  if (!arg || extra.length !== (op === 'restore' ? 1 : 0))
    throw Error(
      'Use privacy:work seal FILE, restore BACKUP_MANIFEST CURRENT_MANIFEST or purge ORGANIZATION.',
    );
  if (op === 'seal') writeFileSync(arg, JSON.stringify(sealErasureJournal()), { flag: 'wx', mode: 0o600 });
  else if (op === 'restore')
    console.log(
      await reconcileErasureRestore(
        JSON.parse(readFileSync(arg, 'utf8')),
        JSON.parse(readFileSync(extra[0], 'utf8')),
      ),
    );
  else if (op === 'purge' && /^[1-9]\d{0,15}$/.test(arg)) console.log(await purgeDue(arg));
  else throw Error('Unknown privacy operation.');
} finally {
  await closeDatabase();
}
