import { notFound } from 'next/navigation';
import { DecisionLayout } from '@/app/ui/decision-layout';
import Link from '@/app/ui/native-link';
export const dynamic = 'force-dynamic';
export default function Track() {
  if (process.env.TOKPOP_RUN_RECEIPTS !== '1') notFound();
  return (
    <DecisionLayout>
      <h1>Track an integration</h1>
      <p>
        Choose or reuse an exact dependency in your linked project. Copy the decision ID from that result.
      </p>
      <p>Start a local receipt with your decision ID and source.</p>
      <code>tokpop run start --decision ID --source SOURCE --local</code>
      <p>
        The command asks for a dedicated session and confirmation before reading new counters. Stop and
        inspect the receipt on this device with <code>tokpop run stop RUN_ID</code> and{' '}
        <code>tokpop run show RUN_ID</code>.
      </p>
      <Link href="/resolve">Continue without tracking</Link>
    </DecisionLayout>
  );
}
