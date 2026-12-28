import { notFound } from 'next/navigation';
import { currentGitHubUser } from '@/lib/auth';
import { DecisionLayout } from '@/app/ui/decision-layout';
import { BillingPanel } from '@/app/ui/billing-panel';
export const dynamic = 'force-dynamic';
export const metadata = { robots: { index: false, follow: false } };
export default async function Billing({ params }: { params: Promise<{ org: string }> }) {
  if (process.env.TOKPOP_BILLING_TEST !== '1') notFound();
  const user = await currentGitHubUser(),
    { org } = await params;
  if (!user || !/^[1-9]\d{0,15}$/.test(org)) notFound();
  return (
    <DecisionLayout>
      <h1>Billing</h1>
      <BillingPanel key={org} tenant={org} />
    </DecisionLayout>
  );
}
