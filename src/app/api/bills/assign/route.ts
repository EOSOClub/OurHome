import { ok, parseBody, requireAnyAccess, withAuth } from '@/server/api/http';
import { assignBill } from '@/server/services/billService';
import { assignBillSchema } from '@/lib/validation/bills';

// Claim a bill, let go of one, or (the head) assign or reassign it. Who may do
// which is decided by role in assignBill; someone with no Bills access at all
// can't do any of it.
export const POST = withAuth(async (ctx) => {
  await requireAnyAccess(ctx, 'bills');
  const input = await parseBody(ctx.req, assignBillSchema);
  const bill = await assignBill(ctx.user.householdId!, ctx.user, input);
  return ok(bill);
});
