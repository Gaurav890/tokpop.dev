import { notFound } from 'next/navigation';
import { CoveragePanel } from '../../../ui/coverage-panel';
import { DecisionLayout } from '../../../ui/decision-layout';
import { RepositoryPanel } from '../../../ui/repository-panel';
import { ReviewPanel } from '../../../ui/review-panel';
import Link from '../../../ui/native-link';
export const dynamic = 'force-dynamic';
export const metadata = { robots: { index: false, follow: false } };
type Props = { params: Promise<{ org: string; section?: string[] }> };
export default function Organization(props: Props) {
  if (process.env.TOKPOP_GITHUB_APP !== '1' || process.env.TOKPOP_PREVIEW !== '1') notFound();
  return workspace(props);
}
async function workspace(props: Props) {
  const { org, section = [] } = await props.params;
  if (!/^[1-9][0-9]{0,15}$/.test(org)) notFound();
  if (section.length === 1 && section[0] === 'overview' && process.env.TOKPOP_COVERAGE === '1')
    return (
      <DecisionLayout>
        <h1>Organization coverage</h1>
        <CoveragePanel key={org} tenant={org} />
      </DecisionLayout>
    );
  if (!section.length || (['overview', 'policies', 'reviews'].includes(section[0]) && section.length === 1))
    return (
      <DecisionLayout>
        <h1>Organization workspace</h1>
        {process.env.TOKPOP_BILLING_TEST==='1' && <Link href={'/org/'+org+'/billing'}>Billing</Link>}
        {process.env.TOKPOP_RUN_RECEIPTS==='1' && <Link href={'/org/'+org+'/costs'}>Integration costs</Link>}
        <Link href="/integrations/github">Choose an authorized repository</Link>
      </DecisionLayout>
    );
  const [group, repo] = section;
  if (group !== 'repositories' || !repo || !/^[1-9][0-9]{0,15}$/.test(repo) || section.length > 3) notFound();
  if (section.length === 3) {
    const area = section[2];
    if (process.env.TOKPOP_POLICY !== '1' || (area !== 'reviews' && area !== 'policies' && area !== 'audit'))
      notFound();
    return (
      <DecisionLayout>
        <h1>
          {{ reviews: 'Dependency reviews', policies: 'Repository policy', audit: 'Repository audit' }[area]}
        </h1>
        <ReviewPanel key={org + repo + area} tenant={org} repository={repo} section={area} />
      </DecisionLayout>
    );
  }
  return (
    <DecisionLayout>
      <h1>Repository preview</h1>
      <RepositoryPanel key={org + '/' + repo} tenant={org} repository={repo} />
    </DecisionLayout>
  );
}
