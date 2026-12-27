import { renewLease, runHeaders } from '@/db/run-intake';
import { failure, reply, staged } from '@/lib/staged-api';
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    staged('RUN_SHARE');
    return reply(await renewLease((await params).id, runHeaders(req)));
  } catch (e) {
    return failure(e);
  }
}
