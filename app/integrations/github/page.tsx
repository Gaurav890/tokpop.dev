import { notFound } from 'next/navigation';
import { DecisionLayout } from '../../ui/decision-layout';
import { RepositoryConnect } from '../../ui/repository-connect';
export const dynamic = 'force-dynamic';
type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };
export default function GithubSetup(props: Props) {
  if (process.env.TOKPOP_GITHUB_APP !== '1') notFound();
  return renderSetup(props);
}
async function renderSetup(props: Props) {
  const { status } = await props.searchParams;
  const message =
    status === 'retry'
      ? 'Installation could not be verified. Choose your organization to start a fresh attempt.'
      : status === 'admin'
        ? 'Waiting for your GitHub administrator.'
        : '';
  return (
    <DecisionLayout>
      <h1>Connect a repository</h1>
      <RepositoryConnect status={message} coverage={process.env.TOKPOP_COVERAGE === '1'} />
    </DecisionLayout>
  );
}
