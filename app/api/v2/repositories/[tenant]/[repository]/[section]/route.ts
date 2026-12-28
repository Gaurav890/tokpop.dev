import { registerAssertion, readRunProof } from '@/db/run-assertions';
import { currentGitHubUser } from '@/lib/auth';
import { failure, reply, staged, reject, jsonBody, sameOrigin } from '@/lib/staged-api';
import { reviewAction, reviewWorkspace, reviewAudit } from '@/db/review-cases';
import { getDatabase } from '@/db/client';
import { reconciliationStatus } from '@/db/reconciliation';
import { configureAdmission, admissionStatus } from '@/db/admission';
import { member } from '@/db/repository-setup';
import { activePolicy } from '@/db/policy';
import { baseline } from '@/packages/decision-contracts/src/policy';
type Route = { params: Promise<{ tenant: string; repository: string; section: string }> };
async function route(req: Request, ctx: Route) {
  try {
    staged('PREVIEW');
    staged('GITHUB_APP');
    const { tenant, repository, section } = await ctx.params;
    if (section === 'assertions') staged('RUN_PROOF');
    if (section === 'admission') staged('ADMISSION');
    if (section === 'reconciliation') staged('RECONCILE');
    if (req.method === 'POST') sameOrigin(req);
    const u = await currentGitHubUser();
    if (!u) reject(401, 'UNAUTHENTICATED');
    if (section === 'assertions')
      return reply(
        req.method === 'POST'
          ? await registerAssertion(u, tenant, repository, await jsonBody(req, 1024))
          : await readRunProof(u, tenant, repository, new URL(req.url).searchParams.get('run') ?? ''),
      );
    if (section === 'reconciliation' && req.method === 'GET')
      return reply(await reconciliationStatus(u, tenant, repository));
    if (section === 'admission')
      return reply(
        req.method === 'GET'
          ? await admissionStatus(u, tenant, repository)
          : await configureAdmission(u, tenant, repository, await jsonBody(req, 2048)),
      );
    staged('POLICY');
    if (section === 'reviews')
      return reply(
        req.method === 'GET'
          ? await reviewWorkspace(u, tenant, repository)
          : await reviewAction(u, tenant, repository, await jsonBody(req, 4096)),
      );
    if (req.method === 'GET' && section === 'audit') return reply(await reviewAudit(u, tenant, repository));
    if (req.method === 'GET' && section === 'policies')
      return reply(
        await getDatabase().transaction(async (tx) => {
          const m = await member(tx, u, tenant, repository);
          const p = await activePolicy(tx, tenant, repository);
          const version = (
            await tx.query('SELECT rules FROM policy_versions WHERE tenant_id=$1 AND scope=$2 AND rev=$3', [
              tenant,
              p.scope,
              p.rev,
            ])
          ).rows[0];
          const drafts = (
            await tx.query(
              'SELECT id,actor,rules,created_at FROM policy_drafts WHERE tenant_id=$1 AND scope=$2 AND base_digest=$3 ORDER BY created_at DESC LIMIT 25',
              [tenant, p.scope, p.digest],
            )
          ).rows;
          return {
            revision: p.rev,
            etag: p.digest,
            rules: version?.rules ?? baseline,
            effective: p.effective,
            role: m.role,
            drafts,
          };
        }),
      );
    reject(404, 'INACCESSIBLE');
  } catch (e) {
    return failure(e);
  }
}
export const GET = route,
  POST = route;
