import type { ObjectReader } from './decision-proof';
import { ServiceError } from './staged-api';
type Rule = {
  type: string;
  ruleset_id?: number;
  parameters?: {
    required_status_checks?: { context: string; integration_id: number | null }[];
    strict_required_status_checks_policy?: boolean;
  };
};
export type RuleReport = {
  status: 'verified' | 'unverified' | 'unknown';
  bypass: 'unknown';
  pull_request: boolean;
  expected_app: boolean;
  strict: boolean;
  queue: boolean;
  reason: string;
};
export async function effectiveRule(repo: ObjectReader, branch: string, app: string): Promise<RuleReport> {
  const report: RuleReport = {
    status: 'unknown',
    bypass: 'unknown',
    pull_request: false,
    expected_app: false,
    strict: false,
    queue: false,
    reason: 'Rule visibility unavailable',
  };
  const rows: Rule[] = [];
  try {
    for (let page = 1; page <= 5; page++) {
      const batch = await repo.read(
        '/rules/branches/' + encodeURIComponent(branch) + '?per_page=100&page=' + page,
      );
      if (!Array.isArray(batch) || batch.some((r) => typeof r?.type !== 'string') || batch.length > 100)
        return report;
      rows.push(...batch);
      if (batch.length < 100) break;
      if (page === 5) return report;
    }
  } catch (e) {
    if (e instanceof ServiceError) return report;
    throw e;
  }
  report.pull_request = rows.some((r) => r.type === 'pull_request');
  report.queue = rows.some((r) => r.type === 'merge_queue');
  const required = rows.filter((r) => r.type === 'required_status_checks');
  const names = required
    .flatMap((r) => r.parameters?.required_status_checks ?? [])
    .filter((r) => r.context === 'Tokpop / admission');
  report.expected_app = names.length > 0 && names.every((v) => String(v.integration_id) === app);
  report.strict = required.some(
    (r) =>
      r.parameters?.strict_required_status_checks_policy === true &&
      r.parameters.required_status_checks?.some(
        (c) => c.context === 'Tokpop / admission' && String(c.integration_id) === app,
      ),
  );
  report.status = report.pull_request && report.expected_app && report.strict ? 'verified' : 'unverified';
  report.reason =
    report.status === 'verified'
      ? 'Required context, App source and strict base observed'
      : report.queue && !report.strict
        ? 'Queue handling requires a verified canary'
        : 'Pull request, exact App source or strict base is missing';
  return report;
}
export function ruleFresh(checked: string | Date, now = Date.now()) {
  const age = now - new Date(checked).getTime();
  return age >= 0 && age <= 30 * 60000;
}
