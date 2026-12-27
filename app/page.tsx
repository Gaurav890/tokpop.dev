import CardHome from './ui/card-home';
import { DecisionResolver } from './ui/decision-resolver';
export const dynamic = 'force-dynamic';
export default function Home() {
  return process.env.TOKPOP_DECISIONS === '1'
    ? DecisionResolver({ runtime: '24', mode: 'sample', home: true })
    : CardHome();
}
export async function generateMetadata() {
  return process.env.TOKPOP_DECISIONS === '1'
    ? {
        title: 'Choose a dependency · Tokpop',
        description: 'Compare exact dependency versions against reproducible behavior checks.',
      }
    : {};
}
