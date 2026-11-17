import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A tiny in-memory payments table, so the tests exercise the real `where`
// clauses the service builds rather than canned totals.
type Payment = { id: string; billId: string; amount: number; fee: number | null; cycleDueDate: Date | null; paidLate?: boolean | null };
let payments: Payment[] = [];

// The filters the service uses on cycleDueDate: a date or null, `isSet`, `not`,
// and OR / NOT of those.
type DateCond = Date | null | { isSet?: boolean; not?: Date | null };
type Where = { billId?: string; cycleDueDate?: DateCond; OR?: Where[]; NOT?: Where };
const sameDate = (a: Date | null | undefined, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);
const dateMatches = (v: Date | null | undefined, c: DateCond) => {
  if (c === null || c instanceof Date) return sameDate(v, c);
  if (c.isSet !== undefined && (v !== undefined) !== c.isSet) return false;
  if (c.not !== undefined && sameDate(v, c.not)) return false;
  return true;
};
const matches = (p: Payment, where: Where): boolean =>
  (where.billId === undefined || p.billId === where.billId) &&
  (where.cycleDueDate === undefined || dateMatches(p.cycleDueDate, where.cycleDueDate)) &&
  (where.OR === undefined || where.OR.some((w) => matches(p, w))) &&
  (where.NOT === undefined || !matches(p, where.NOT));

const prisma = {
  bill: { findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn(), updateMany: vi.fn(), delete: vi.fn(), create: vi.fn() },
  user: { findFirst: vi.fn() },
  billPayment: {
    updateMany: vi.fn(async ({ where, data }: { where: Where; data: Partial<Payment> }) => {
      const hit = payments.filter((p) => matches(p, where));
      for (const p of hit) Object.assign(p, data);
      return { count: hit.length };
    }),
    aggregate: vi.fn(async ({ where }) => ({
      _sum: { amount: payments.filter((p) => matches(p, where)).reduce((s, p) => s + p.amount, 0) },
    })),
    count: vi.fn(async ({ where }) => payments.filter((p) => matches(p, where)).length),
    findMany: vi.fn(async ({ where }) =>
      payments
        .filter((p) => matches(p, where))
        .map((p) => ({ ...p, householdId: 'h1', paidAt: new Date('2026-10-01T12:00:00Z'), notes: null, source: 'manual', confirmationNo: null, paidBy: null, createdById: null })),
    ),
    create: vi.fn(async ({ data }) => {
      payments.push({ id: `p${payments.length + 1}`, billId: data.billId, amount: data.amount, fee: data.fee, cycleDueDate: data.cycleDueDate ?? null });
      return {};
    }),
  },
  recurrenceRule: { update: vi.fn(), delete: vi.fn(), create: vi.fn<(args: { data: Record<string, unknown> }) => Promise<{ id: string }>>(async () => ({ id: 'r9' })) },
  event: { updateMany: vi.fn(), findMany: vi.fn(async () => []), deleteMany: vi.fn(), count: vi.fn(async () => 0) },
  // The household's OurHomeInbox (1 = connected) and the queue of changes to report to it.
  inboxConnection: { count: vi.fn(async () => 1) },
  inboxChange: { create: vi.fn() },
  $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
};
vi.mock('@/server/db/prisma', () => ({ prisma }));
vi.mock('@/server/services/activityService', () => ({ logActivity: vi.fn() }));
vi.mock('@/server/services/pointsService', () => ({ getPointsSettings: vi.fn(async () => ({ timezone: 'UTC' })) }));

const { listBills, getBillDetail, markBillPaid, deleteBill, countsTowardBalance, updateBill, createBill, assignBill } = await import('./billService');
const { logActivity } = await import('@/server/services/activityService');
const { getPointsSettings } = await import('@/server/services/pointsService');

const OCT_1 = new Date('2026-10-01T12:00:00Z');
const NOV_1 = new Date('2026-11-01T12:00:00Z');
const DEC_1 = new Date('2026-12-01T12:00:00Z');
const SEP_1 = new Date('2026-09-01T12:00:00Z');

const recurrence = {
  id: 'r1', kind: 'monthly', interval: 1, byWeekday: null, byMonthday: '1', cron: null,
  timezone: 'UTC', anchorDate: SEP_1, until: null, nextRunAt: NOV_1,
};
const bill = (over: Record<string, unknown>) => ({
  id: 'b1', householdId: 'h1', name: 'Mortgage', amount: 1850, currentCharges: null, currency: 'USD',
  dueDate: NOV_1, status: 'unpaid', category: null, autoPay: true, notes: null, source: 'manual',
  reference: null, recurrenceId: 'r1', recurrence, assignee: null, createdById: null,
  createdAt: SEP_1, ...over,
});
const mortgage = bill({});
const water = bill({ id: 'b2', name: 'Water', amount: 64.3, dueDate: new Date('2026-10-06T12:00:00Z'), recurrenceId: null, recurrence: null, autoPay: false });

describe('countsTowardBalance', () => {
  it('counts every payment on a one-off bill', () => {
    expect(countsTowardBalance(water, null)).toBe(true);
    expect(countsTowardBalance(water, SEP_1)).toBe(true);
  });
  it('counts only the current due date on a recurring bill', () => {
    expect(countsTowardBalance(mortgage, NOV_1)).toBe(true);
    expect(countsTowardBalance(mortgage, OCT_1)).toBe(false);
    expect(countsTowardBalance(mortgage, null)).toBe(false);
  });
});

describe('recurring bill balance', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Two earlier cycles paid, one of them recorded before cycleDueDate existed.
    payments = [
      { id: 'p1', billId: 'b1', amount: 1850, fee: null, cycleDueDate: null },
      { id: 'p2', billId: 'b1', amount: 1850, fee: 2.5, cycleDueDate: OCT_1 },
      { id: 'p3', billId: 'b2', amount: 58.75, fee: null, cycleDueDate: null },
    ];
  });

  it('lists a recurring bill as still owed, despite earlier cycles being paid', async () => {
    prisma.bill.findMany.mockResolvedValueOnce([mortgage, water]);
    const [m, w] = await listBills('h1').then((all) => [all.find((b) => b.id === 'b1')!, all.find((b) => b.id === 'b2')!]);
    expect(m.paidTotal).toBe(0);
    expect(m.paymentCount).toBe(2);
    // One-off bills are unchanged: every payment counts.
    expect(w.paidTotal).toBeCloseTo(58.75);
    expect(w.paymentCount).toBe(1);
  });

  it('counts a part payment made this cycle', async () => {
    payments.push({ id: 'p4', billId: 'b1', amount: 400, fee: null, cycleDueDate: NOV_1 });
    prisma.bill.findMany.mockResolvedValueOnce([mortgage]);
    const [m] = await listBills('h1');
    expect(m.paidTotal).toBe(400);
    expect(m.paymentCount).toBe(3);
  });

  it('shows the full amount remaining on the bill page, with the whole history listed', async () => {
    prisma.bill.findFirst.mockResolvedValueOnce(mortgage);
    const detail = await getBillDetail('h1', 'b1');
    expect(detail.paidTotal).toBe(0);
    expect(detail.feeTotal).toBe(0);
    expect(detail.remaining).toBe(1850);
    expect(detail.payments).toHaveLength(2);
    expect(detail.paymentCount).toBe(2);
  });

  it('pays the full cycle by default, records the cycle, and rolls on', async () => {
    prisma.bill.findFirst.mockResolvedValueOnce(mortgage);
    prisma.bill.update.mockResolvedValueOnce({ ...mortgage, dueDate: DEC_1 });
    const result = await markBillPaid('h1', 'u1', { id: 'b1' } as never);
    const created = prisma.billPayment.create.mock.calls[0][0].data;
    expect(created.amount).toBe(1850);
    expect(created.cycleDueDate).toEqual(NOV_1);
    expect(prisma.bill.update.mock.calls[0][0].data).toMatchObject({ status: 'unpaid', dueDate: DEC_1 });
    // The new cycle starts with nothing paid.
    expect(result.paidTotal).toBe(0);
    expect(result.paymentCount).toBe(3);
  });

  it('still settles a one-off bill from what is left on it', async () => {
    prisma.bill.findFirst.mockResolvedValueOnce(water);
    prisma.bill.update.mockResolvedValueOnce({ ...water, status: 'paid' });
    await markBillPaid('h1', 'u1', { id: 'b2' } as never);
    const created = prisma.billPayment.create.mock.calls[0][0].data;
    expect(created.amount).toBeCloseTo(5.55);
    expect(prisma.bill.update.mock.calls[0][0].data).toEqual({ status: 'paid' });
  });
});

describe('reporting to OurHomeInbox (contract v2)', () => {
  // A one-off bill imported from OurHomeInbox: source "email" with the email's Message-ID.
  const emailBill = bill({ id: 'b3', name: 'City Water', amount: 80, recurrenceId: null, recurrence: null, autoPay: false, source: 'email', sourceMessageId: '<bill3@city.example>' });
  const paperlessBill = bill({ id: 'b4', name: 'Power', amount: 80, recurrenceId: null, recurrence: null, autoPay: false, source: 'paperless', sourceMessageId: 'paperless:41' });

  beforeEach(() => {
    vi.clearAllMocks();
    payments = [];
    prisma.bill.update.mockImplementation(async ({ data }) => ({ ...emailBill, ...data }));
  });

  it('queues paid when a payment by hand leaves an email bill fully paid', async () => {
    prisma.bill.findFirst.mockResolvedValueOnce(emailBill);
    await markBillPaid('h1', 'u1', { id: 'b3' } as never);
    expect(prisma.inboxChange.create).toHaveBeenCalledOnce();
    expect(prisma.inboxChange.create.mock.calls[0][0].data).toMatchObject({
      householdId: 'h1',
      messageId: '<bill3@city.example>',
      change: 'paid',
      sentAt: null,
    });
    expect(prisma.inboxChange.create.mock.calls[0][0].data.at).toBeInstanceOf(Date);
  });

  it('queues nothing for a part payment', async () => {
    prisma.bill.findFirst.mockResolvedValueOnce(emailBill);
    await markBillPaid('h1', 'u1', { id: 'b3', amount: 30 } as never);
    expect(prisma.inboxChange.create).not.toHaveBeenCalled();
  });

  it('queues nothing for a Paperless bill or a bill made by hand', async () => {
    prisma.bill.findFirst.mockResolvedValueOnce(paperlessBill);
    await markBillPaid('h1', 'u1', { id: 'b4' } as never);
    prisma.bill.findFirst.mockResolvedValueOnce(water);
    await markBillPaid('h1', 'u1', { id: 'b2' } as never);
    expect(prisma.inboxChange.create).not.toHaveBeenCalled();
  });

  it('queues nothing when the household has no OurHomeInbox connected', async () => {
    prisma.inboxConnection.count.mockResolvedValueOnce(0);
    prisma.bill.findFirst.mockResolvedValueOnce(emailBill);
    await markBillPaid('h1', 'u1', { id: 'b3' } as never);
    expect(prisma.inboxChange.create).not.toHaveBeenCalled();
  });

  it('queues removed when a person deletes an email bill, but not a Paperless one', async () => {
    prisma.bill.findFirst.mockResolvedValueOnce(emailBill);
    await deleteBill('h1', 'u1', 'b3');
    expect(prisma.bill.delete).toHaveBeenCalledWith({ where: { id: 'b3' } });
    expect(prisma.inboxChange.create).toHaveBeenCalledOnce();
    expect(prisma.inboxChange.create.mock.calls[0][0].data).toMatchObject({ messageId: '<bill3@city.example>', change: 'removed' });

    vi.clearAllMocks();
    prisma.bill.findFirst.mockResolvedValueOnce(paperlessBill);
    await deleteBill('h1', 'u1', 'b4');
    expect(prisma.inboxChange.create).not.toHaveBeenCalled();
  });

  it('shows Paid late on the payments OurHomeInbox judged late', async () => {
    payments = [
      { id: 'p1', billId: 'b3', amount: 80, fee: 3.2, cycleDueDate: null, paidLate: true },
      // Recorded before the field existed.
      { id: 'p2', billId: 'b3', amount: 0, fee: null, cycleDueDate: null, paidLate: null },
    ];
    prisma.bill.findFirst.mockResolvedValueOnce(emailBill);
    const detail = await getBillDetail('h1', 'b3');
    expect(detail.payments.map((p) => p.paidLate)).toEqual([true, false]);
  });
});

describe('editing a bill keeps its balance right', () => {
  const NOV_20 = new Date('2026-11-20T12:00:00Z');
  const monthly = { kind: 'monthly', interval: 1, timezone: 'UTC' } as never;

  beforeEach(() => {
    vi.clearAllMocks();
    payments = [];
  });

  it('counts only the current cycle once Repeat is turned off', async () => {
    payments = [
      { id: 'p1', billId: 'b1', amount: 1850, fee: null, cycleDueDate: SEP_1 },
      { id: 'p2', billId: 'b1', amount: 1850, fee: null, cycleDueDate: OCT_1 },
      // Recorded before cycleDueDate existed: an earlier cycle too.
      { id: 'p3', billId: 'b1', amount: 1850, fee: null, cycleDueDate: null },
      // A part payment for the current cycle keeps counting.
      { id: 'p4', billId: 'b1', amount: 400, fee: null, cycleDueDate: NOV_1 },
    ];
    const oneOff = bill({ recurrenceId: null, recurrence: null });
    prisma.bill.findFirst.mockResolvedValueOnce({ id: 'b1', recurrenceId: 'r1', dueDate: NOV_1, kind: 'bill' });
    prisma.bill.update.mockResolvedValueOnce(oneOff);
    // The form's save: amount and due date as they were, Repeat none.
    const result = await updateBill('h1', 'u1', { id: 'b1', amount: 1850, dueDate: NOV_1, recurrence: null } as never);
    expect(result.paidTotal).toBe(400);
    expect(result.paymentCount).toBe(4);

    prisma.bill.findMany.mockResolvedValueOnce([oneOff]);
    const [listed] = await listBills('h1');
    expect(listed.paidTotal).toBe(400);

    // Paying it now defaults to what is left of this cycle, not nothing.
    prisma.bill.findFirst.mockResolvedValueOnce(oneOff);
    prisma.bill.update.mockResolvedValueOnce({ ...oneOff, status: 'paid' });
    await markBillPaid('h1', 'u1', { id: 'b1' } as never);
    expect(prisma.billPayment.create.mock.calls[0][0].data.amount).toBe(1450);
  });

  it("keeps this cycle's payments when a recurring bill's due date moves", async () => {
    payments = [
      { id: 'p1', billId: 'b1', amount: 1850, fee: null, cycleDueDate: OCT_1 },
      { id: 'p2', billId: 'b1', amount: 400, fee: null, cycleDueDate: NOV_1 },
    ];
    prisma.bill.findFirst.mockResolvedValueOnce({ id: 'b1', recurrenceId: 'r1', dueDate: NOV_1, kind: 'bill' });
    prisma.bill.update.mockResolvedValueOnce(bill({ dueDate: NOV_20 }));
    const result = await updateBill('h1', 'u1', { id: 'b1', dueDate: NOV_20, recurrence: monthly } as never);
    expect(result.paidTotal).toBe(400);
    // Last cycle's payment stays on its own cycle.
    expect(payments[0].cycleDueDate).toEqual(OCT_1);
  });

  it("recomputes a one-off bill's paid/unpaid when the form changes its amount", async () => {
    const existing = { id: 'b2', recurrenceId: null, dueDate: water.dueDate, kind: 'bill' };
    payments = [{ id: 'p1', billId: 'b2', amount: 64.3, fee: null, cycleDueDate: water.dueDate as Date }];
    // The form sends `recurrence: null` for a bill that doesn't repeat.
    prisma.bill.findFirst.mockResolvedValueOnce(existing);
    prisma.bill.update.mockResolvedValueOnce({ ...water, amount: 80 });
    await updateBill('h1', 'u1', { id: 'b2', amount: 80, recurrence: null } as never);
    expect(prisma.bill.update.mock.calls[0][0].data.status).toBe('unpaid');

    prisma.bill.findFirst.mockResolvedValueOnce(existing);
    prisma.bill.update.mockResolvedValueOnce(water);
    await updateBill('h1', 'u1', { id: 'b2', amount: 64.3, recurrence: null } as never);
    expect(prisma.bill.update.mock.calls[1][0].data.status).toBe('paid');
  });

  it('moves a paid one-off bill on to its next due date when Repeat is turned on', async () => {
    const OCT_6 = water.dueDate as Date;
    const NOV_6 = new Date('2026-11-06T12:00:00Z');
    payments = [{ id: 'p1', billId: 'b2', amount: 64.3, fee: null, cycleDueDate: OCT_6 }];
    const rule = { ...recurrence, id: 'r9', byMonthday: null, anchorDate: OCT_6, nextRunAt: OCT_6 };
    prisma.bill.findFirst.mockResolvedValueOnce({ id: 'b2', recurrenceId: null, dueDate: OCT_6, kind: 'bill', status: 'paid', recurrence: null });
    prisma.bill.update
      .mockResolvedValueOnce({ ...water, status: 'paid', recurrenceId: 'r9', recurrence: rule })
      .mockResolvedValueOnce({ ...water, status: 'unpaid', dueDate: NOV_6, recurrenceId: 'r9', recurrence: rule });
    // The form's save: same due date, Repeat now monthly.
    const result = await updateBill('h1', 'u1', { id: 'b2', dueDate: OCT_6, recurrence: monthly } as never);
    expect(prisma.bill.update.mock.calls[1][0].data).toEqual({ status: 'unpaid', dueDate: NOV_6 });
    expect(prisma.recurrenceRule.update).toHaveBeenCalledWith({ where: { id: 'r9' }, data: { nextRunAt: NOV_6 } });
    // October's payment was for October: nothing is paid toward November yet.
    expect(result.status).toBe('unpaid');
    expect(result.paidTotal).toBe(0);
    expect(payments[0].cycleDueDate).toEqual(OCT_6);
  });

  it('leaves an unpaid one-off bill where it is when Repeat is turned on', async () => {
    prisma.bill.findFirst.mockResolvedValueOnce({ id: 'b2', recurrenceId: null, dueDate: water.dueDate, kind: 'bill', status: 'unpaid', recurrence: null });
    prisma.bill.update.mockResolvedValueOnce({ ...water, recurrenceId: 'r9', recurrence: { ...recurrence, id: 'r9' } });
    await updateBill('h1', 'u1', { id: 'b2', dueDate: water.dueDate, recurrence: monthly } as never);
    expect(prisma.bill.update).toHaveBeenCalledOnce();
  });

  it('keeps counting a monthly bill from the 31st after an edit made on a short month’s date', async () => {
    const JAN_31 = new Date('2026-01-31T12:00:00Z');
    const FEB_28 = new Date('2026-02-28T12:00:00Z');
    const stored = { ...recurrence, byMonthday: null, anchorDate: JAN_31, nextRunAt: FEB_28 };
    const existing = { id: 'b1', recurrenceId: 'r1', dueDate: FEB_28, kind: 'bill', status: 'unpaid', recurrence: stored };
    // A rename: the form sends the same due date and the same repeat.
    prisma.bill.findFirst.mockResolvedValueOnce(existing);
    prisma.bill.update.mockResolvedValueOnce(bill({ dueDate: FEB_28, recurrence: stored }));
    await updateBill('h1', 'u1', { id: 'b1', name: 'Mortgage (house)', dueDate: FEB_28, recurrence: monthly } as never);
    expect(prisma.recurrenceRule.update.mock.calls[0][0].data.anchorDate).toEqual(JAN_31);

    // A new due date starts the count from that date, as before.
    const MAR_15 = new Date('2026-03-15T12:00:00Z');
    prisma.bill.findFirst.mockResolvedValueOnce(existing);
    prisma.bill.update.mockResolvedValueOnce(bill({ dueDate: MAR_15, recurrence: stored }));
    await updateBill('h1', 'u1', { id: 'b1', dueDate: MAR_15, recurrence: monthly } as never);
    expect(prisma.recurrenceRule.update.mock.calls[1][0].data.anchorDate).toEqual(MAR_15);
  });

  it('marks which payments count toward the current balance', async () => {
    payments = [
      { id: 'p1', billId: 'b1', amount: 1850, fee: null, cycleDueDate: OCT_1 },
      { id: 'p2', billId: 'b1', amount: 400, fee: null, cycleDueDate: NOV_1 },
    ];
    prisma.bill.findFirst.mockResolvedValueOnce(mortgage);
    const detail = await getBillDetail('h1', 'b1');
    expect(detail.payments.map((p) => [p.id, p.countsTowardBalance])).toEqual([['p1', false], ['p2', true]]);
  });
});

// Last: it sets the household's zone for its own calls.
describe('a repeating bill made without a due date', () => {
  const monthly = { kind: 'monthly', interval: 1, timezone: 'America/Chicago' } as never;
  const NOON_NOV_7_CHICAGO = new Date('2026-11-07T18:00:00Z');

  beforeEach(() => {
    vi.clearAllMocks();
    payments = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-07T21:37:00Z')); // 15:37 in Chicago
  });
  afterEach(() => vi.useRealTimers());

  it('is anchored at noon today in the household zone, not the time it was made', async () => {
    vi.mocked(getPointsSettings).mockResolvedValueOnce({ timezone: 'America/Chicago' } as never);
    prisma.bill.create.mockResolvedValueOnce(bill({ dueDate: null }));
    await createBill('h1', 'u1', { kind: 'bill', name: 'Lawn service', amount: 40, autoPay: false, recurrence: monthly } as never);
    expect(prisma.recurrenceRule.create.mock.calls[0][0].data.anchorDate).toEqual(NOON_NOV_7_CHICAGO);

    vi.mocked(getPointsSettings).mockResolvedValueOnce({ timezone: 'America/Chicago' } as never);
    prisma.bill.findFirst.mockResolvedValueOnce({ id: 'b1', recurrenceId: 'r1', dueDate: null, kind: 'bill' });
    prisma.bill.update.mockResolvedValueOnce(bill({ dueDate: null }));
    await updateBill('h1', 'u1', { id: 'b1', dueDate: null, recurrence: monthly } as never);
    expect(prisma.recurrenceRule.update.mock.calls[0][0].data.anchorDate).toEqual(NOON_NOV_7_CHICAGO);
  });
});

describe('claiming and assigning a bill', () => {
  const head = { id: 'u-head', role: 'head' };
  const adult = { id: 'u-adult', role: 'adult' };
  const teen = { id: 'u-teen', role: 'teen' };
  const NOBODY = { OR: [{ assignedUserId: null }, { assignedUserId: { isSet: false } }] };

  // The bill as assignBill first reads it, then as it reads it back after the change.
  function held(by: { id: string; name: string } | null) {
    prisma.bill.findFirst
      .mockResolvedValueOnce({ id: 'b2', name: 'Water', assignedUserId: by?.id ?? null, assignee: by ? { name: by.name } : null })
      .mockResolvedValueOnce(water);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    payments = [];
    // A refused change never reads the bill back: drop its unused queued read.
    prisma.bill.findFirst.mockReset();
    prisma.bill.updateMany.mockResolvedValue({ count: 1 });
    prisma.user.findFirst.mockImplementation(async ({ where }) => ({ name: where.id === 'u-adult' ? 'Sam' : 'Alex' }));
  });

  it('lets an adult claim a bill nobody has, only while nobody has it', async () => {
    held(null);
    await assignBill('h1', adult, { id: 'b2', assignedUserId: 'u-adult' });
    expect(prisma.bill.updateMany).toHaveBeenCalledWith({
      where: { id: 'b2', householdId: 'h1', ...NOBODY },
      data: { assignedUserId: 'u-adult' },
    });
    expect(vi.mocked(logActivity).mock.calls[0][0].message).toBe('claimed bill “Water”');
  });

  it('tells the second of two people claiming at once that someone beat them to it', async () => {
    held(null);
    prisma.bill.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(assignBill('h1', adult, { id: 'b2', assignedUserId: 'u-adult' })).rejects.toMatchObject({ name: 'ConflictError' });
    expect(logActivity).not.toHaveBeenCalled();
  });

  it('lets an adult unclaim their own bill', async () => {
    held({ id: 'u-adult', name: 'Sam' });
    await assignBill('h1', adult, { id: 'b2', assignedUserId: null });
    expect(prisma.bill.updateMany).toHaveBeenCalledWith({
      where: { id: 'b2', householdId: 'h1', assignedUserId: 'u-adult' },
      data: { assignedUserId: null },
    });
    expect(vi.mocked(logActivity).mock.calls[0][0].message).toBe('unclaimed bill “Water”');
  });

  it("refuses an adult taking someone else's bill, and says who has it", async () => {
    held({ id: 'u-other', name: 'Alex' });
    await expect(assignBill('h1', adult, { id: 'b2', assignedUserId: 'u-adult' })).rejects.toThrow(
      'Alex already has this bill. Ask the head of house to reassign it.',
    );
    expect(prisma.bill.updateMany).not.toHaveBeenCalled();
  });

  it('refuses an adult giving a bill nobody has to someone else', async () => {
    held(null);
    await expect(assignBill('h1', adult, { id: 'b2', assignedUserId: 'u-other' })).rejects.toThrow(
      'Only the head of house can give a bill to someone else.',
    );
  });

  it('refuses a teen claiming', async () => {
    held(null);
    await expect(assignBill('h1', teen, { id: 'b2', assignedUserId: 'u-teen' })).rejects.toThrow(
      'Only adults and above can claim bills.',
    );
    expect(prisma.bill.updateMany).not.toHaveBeenCalled();
  });

  it('lets the head reassign a bill from one member to another', async () => {
    held({ id: 'u-other', name: 'Alex' });
    await assignBill('h1', head, { id: 'b2', assignedUserId: 'u-adult' });
    expect(prisma.bill.updateMany).toHaveBeenCalledWith({
      where: { id: 'b2', householdId: 'h1', assignedUserId: 'u-other' },
      data: { assignedUserId: 'u-adult' },
    });
    expect(vi.mocked(logActivity).mock.calls[0][0].message).toBe('gave bill “Water” to Sam');
  });

  it('lets the head unassign a bill', async () => {
    held({ id: 'u-other', name: 'Alex' });
    await assignBill('h1', head, { id: 'b2', assignedUserId: null });
    expect(prisma.bill.updateMany.mock.calls[0][0].data).toEqual({ assignedUserId: null });
    expect(vi.mocked(logActivity).mock.calls[0][0].message).toBe('unassigned bill “Water”');
  });

  it('refuses someone outside the household', async () => {
    held(null);
    prisma.user.findFirst.mockResolvedValueOnce(null);
    await expect(assignBill('h1', head, { id: 'b2', assignedUserId: 'u-stranger' })).rejects.toMatchObject({
      name: 'UnprocessableError',
      field: 'assignedUserId',
    });
    expect(prisma.user.findFirst).toHaveBeenCalledWith({ where: { id: 'u-stranger', householdId: 'h1' }, select: { name: true } });
    expect(prisma.bill.updateMany).not.toHaveBeenCalled();
  });

  it('changes nothing when the bill already has that person', async () => {
    held({ id: 'u-adult', name: 'Sam' });
    await assignBill('h1', adult, { id: 'b2', assignedUserId: 'u-adult' });
    expect(prisma.bill.updateMany).not.toHaveBeenCalled();
    expect(logActivity).not.toHaveBeenCalled();
  });

  it('404s a bill from another household', async () => {
    prisma.bill.findFirst.mockResolvedValueOnce(null);
    await expect(assignBill('h1', head, { id: 'b9', assignedUserId: null })).rejects.toMatchObject({ name: 'NotFoundError' });
  });
});
