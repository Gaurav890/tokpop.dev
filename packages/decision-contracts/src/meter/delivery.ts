const day = 86400000;
export function deliveryOutcome(start: number, concluded: number, conclusion: string, landed: number | null) {
  const deadline = start + 14 * day;
  if (!Number.isFinite(concluded) || concluded < start || concluded > deadline) return 'unknown';
  if (conclusion === 'fail') return 'assertion_failed';
  if (conclusion !== 'pass') return 'unknown';
  if (landed === null) return 'awaiting_merge';
  if (!Number.isFinite(landed) || landed < start) return 'unknown';
  return landed <= deadline ? 'verified' : 'late';
}
