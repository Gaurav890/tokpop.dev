import { verifiedBillingEvent } from '@/lib/stripe-test';
import { enqueueBilling } from '@/db/billing';
import { boundedText, failure, reply, staged } from '@/lib/staged-api';
export async function POST(request: Request) {
  try {
    staged('BILLING_TEST');
    const event = verifiedBillingEvent(
      await boundedText(request, 256 * 1024),
      request.headers.get('stripe-signature'),
    );
    await enqueueBilling(event);
    return reply({ received: true }, 202);
  } catch (err) {
    return failure(err);
  }
}
