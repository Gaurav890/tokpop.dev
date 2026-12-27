import { notFound, redirect } from 'next/navigation';
import { readPublicFilters } from '../../lib/public-decision-view';
import { DecisionResolver } from '../ui/decision-resolver';
export const dynamic = 'force-dynamic';
type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };
export default function Resolve(props: Props) {
  if (process.env.TOKPOP_DECISIONS !== '1') notFound();
  return resolveView(props);
}
async function resolveView(props: Props) {
  const filters = readPublicFilters(await props.searchParams);
  if (!filters) redirect('/resolve');
  return <DecisionResolver {...filters} />;
}
