import { acceptBatch, runHeaders } from '@/db/run-intake';
import { boundedText, failure, reply, staged } from '@/lib/staged-api';
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    staged('RUN_SHARE');
    const auth = runHeaders(req);
    const ack = await acceptBatch((await params).id, auth, req.headers.get('idempotency-key'), () =>
      boundedText(req, 128 * 1024),
    );
    return reply(ack, 202);
  } catch (e) {
    return failure(e);
  }
}
