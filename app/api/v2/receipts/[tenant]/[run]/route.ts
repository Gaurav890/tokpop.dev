import { readReceipt } from '@/db/run-receipts';
import { currentGitHubUser } from '@/lib/auth';
import { failure, reject, reply, staged } from '@/lib/staged-api';
import { safeCsv } from '@/lib/run-receipt';
export async function GET(req: Request, ctx: { params: Promise<{ tenant: string; run: string }> }) {
  try {
    staged('RUN_RECEIPTS');
    const u = await currentGitHubUser();
    if (!u) reject(401, 'UNAUTHENTICATED');
    const { tenant, run } = await ctx.params,
      receipt = await readReceipt(u, tenant, run);
    const exportType = new URL(req.url).searchParams.get('export');
    if (!exportType) return reply(receipt);
    if (exportType !== 'csv' && exportType !== 'json') reject(422, 'INVALID_FORMAT');
    const rows: (string | number | null)[][] = [
      ['field', 'value', 'currency', 'scope'],
      ['outcome', receipt.outcome, null, 'proof'],
    ];
    if (receipt.view === 'receipt') {
      rows.push(
        ['coverage', receipt.coverage, null, 'usage'],
        ['events', receipt.usage.events, null, 'usage'],
      );
      for (const [k, v] of Object.entries(receipt.usage.quantities))
        rows.push([k, v.known, null, 'known units']);
      for (const group of receipt.costs?.matched ?? []) {
        rows.push(
          ['model and dedicated CI', group.modelAndCi.total, group.currency, 'complete matched'],
          ['model and dedicated CI', group.modelAndCi.known, group.currency, 'known matched'],
        );
        for (const a of group.attempts)
          rows.push(
            ['attempt ' + a.number, a.total, group.currency, 'model and dedicated CI'],
            ['attempt ' + a.number, a.known, group.currency, 'known portion'],
          );
        for (const c of group.components)
          rows.push(
            [c.component, c.total, group.currency, 'complete matched'],
            [c.component, c.known, group.currency, 'known matched'],
          );
      }
      if (receipt.costs?.estimate) {
        const e = receipt.costs.estimate;
        rows.push(['model', e.known_amount, e.currency, 'known estimate']);
      }
    }
    return new Response(exportType === 'csv' ? safeCsv(rows) : JSON.stringify(receipt), {
      headers: {
        'Content-Type': exportType === 'csv' ? 'text/csv; charset=utf-8' : 'application/json',
        'Cache-Control': 'private, no-store',
        'Content-Disposition': 'attachment; filename="integration-receipt.' + exportType + '"',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (e) {
    return failure(e);
  }
}
