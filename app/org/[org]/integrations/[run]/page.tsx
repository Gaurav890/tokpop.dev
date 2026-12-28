import { notFound } from 'next/navigation';
import { z } from 'zod';
import { currentGitHubUser } from '@/lib/auth';
import { DecisionLayout } from '@/app/ui/decision-layout';
import { ReceiptPanel } from '@/app/ui/receipt-panel';
export const dynamic = 'force-dynamic';
export const metadata = { robots: { index: false, follow: false } };
export default async function Integration({ params }: { params: Promise<{ org: string; run: string }> }) {
  if (process.env.TOKPOP_RUN_RECEIPTS !== '1') notFound();
  const { org, run } = await params;
  if (!/^[1-9]\d{0,15}$/.test(org) || !z.uuid().safeParse(run).success || !(await currentGitHubUser()))
    notFound();
  return (
    <DecisionLayout>
      <h1>Integration receipt</h1>
      <ReceiptPanel key={org + run} tenant={org} run={run} />
    </DecisionLayout>
  );
}
