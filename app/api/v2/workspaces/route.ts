import { installationFixture } from '@/lib/staging-fixture.mjs';
import { currentGitHubUser } from '@/lib/auth';
import { getDatabase } from '@/db/client';
import { context } from '@/db/tenant-authority';
import { failure, reply, reject, staged } from '@/lib/staged-api';
export async function GET() {
  try {
    staged('GITHUB_APP');
    const u = await currentGitHubUser();
    if (!u?.generation || u.exp * 1000 <= Date.now()) reject(401, 'UNAUTHENTICATED');
    return reply(
      await getDatabase().transaction(async (tx) => {
        await tx.query("SELECT set_config('tokpop.account',$1,true)", [u.userId]);
        const memberships = await tx.query(
          "SELECT tenant_id,role FROM memberships WHERE user_id=$1 AND account_generation=$2 AND role<>'billing' ORDER BY tenant_id",
          [u.userId, u.generation],
        );
        const fixture = installationFixture(),
          workspaces = [];
        for (const m of memberships.rows) {
          if (fixture && m.tenant_id !== fixture.organization) continue;
          await context(tx, m.tenant_id);
          const repos = await tx.query(
            `SELECT r.repository,r.target FROM repository_access a
          JOIN installed_repositories r ON r.tenant_id=a.tenant_id AND r.repository=a.repository AND r.generation=a.installation_generation
          JOIN app_installations i ON i.tenant_id=r.tenant_id AND i.installation=r.installation AND i.generation=r.generation
          WHERE a.tenant_id=$1 AND a.user_id=$2 AND a.account_generation=$3 AND a.expires_at>now() AND i.state='active' ORDER BY r.repository`,
            [m.tenant_id, u.userId, u.generation],
          );
          workspaces.push({
            tenant: m.tenant_id,
            role: m.role,
            repositories: repos.rows.filter((r) => !fixture || r.repository === fixture.repository),
          });
        }
        return { workspaces };
      }),
    );
  } catch (e) {
    return failure(e);
  }
}
