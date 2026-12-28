import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { blankTerms, inactivePilot, pilotTerms, reportPilot } from '../lib/preview-pilot';

const [action, dir, ...extra] = process.argv.slice(2);
if (!dir || extra.length || !['init', 'report'].includes(action))
  throw Error('Use init DIRECTORY or report DIRECTORY');
if (action === 'init') {
  mkdirSync(dir, { mode: 0o700 });
  const sheets = {
    terms: blankTerms,
    baseline: { scope: null, recordedAt: null, eligible: null, reviewMinutes: null, record: null },
    window: {
      scope: null,
      through: null,
      eligible: null,
      changes: [],
      supportMinutes: null,
      objections: null,
      feedbackRecord: null,
      benefitRecord: null,
      unresolvedHardMisses: null,
      unexplainedGreen: null,
      tenantExposures: null,
      openProvenanceCases: null,
      voluntaryMeasurement: 'pending',
    },
  };
  for (const [name, form] of Object.entries(sheets))
    writeFileSync(join(dir, name + '.json'), JSON.stringify(form, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    });
  console.log('Private proposed pilot worksheets created.');
} else {
  const read = (name: string) => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'));
  // Invalid private inputs may contain free text. Only report the category of failure.
  try {
    const terms = pilotTerms.parse(read('terms'));
    const result =
      terms.status === 'accepted'
        ? reportPilot(terms, read('baseline'), read('window'))
        : inactivePilot(terms);
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error(
      'Invalid private worksheet. Check the approved scope, dates, required fields and unique eligible change IDs.',
    );
    process.exitCode = 1;
  }
}
