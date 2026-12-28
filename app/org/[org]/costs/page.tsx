import { notFound } from 'next/navigation';
import { currentGitHubUser } from '@/lib/auth';
import { DecisionLayout } from '@/app/ui/decision-layout';
import { CostPanel } from '@/app/ui/cost-panel';
export const dynamic = 'force-dynamic';
export const metadata = { robots: { index: false, follow: false } };
export default async function Costs({ params }: { params: Promise<{ org: string }> }) {
  if (process.env.TOKPOP_RUN_RECEIPTS !== '1') notFound();
  const { org } = await params;
  if (!/^[1-9]\d{0,15}$/.test(org) || !(await currentGitHubUser())) notFound();
  return (
    <DecisionLayout>
      <h1>Integration costs</h1>
      <CostPanel key={org} tenant={org} />
    </DecisionLayout>
  );
}
