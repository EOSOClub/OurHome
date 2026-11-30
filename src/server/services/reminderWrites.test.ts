import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';

// generateReminders runs inside reads (GET /api/notifications, the bell
// page), so a write conflict with another transaction writing notifications
// at the same moment (a Take back putting a "your turn" row back) is tried
// once more and then left to the next run: the read never fails because of it.

type RingFind = { where: { householdId: string; key: { in: string[] }; rangAt: { gt: Date } } };
type RingUpsert = { where: { householdId_key: { householdId: string; key: string } } };
const tx = {
  notification: {
    upsert: vi.fn<(args: { create: Record<string, unknown>; update: Record<string, unknown> }) => Promise<unknown>>(
      async () => ({}),
    ),
    deleteMany: vi.fn(async () => ({ count: 0 })),
  },
};
const prisma = {
  task: { findMany: vi.fn(async (): Promise<unknown[]> => []) },
  notification: {
    findMany: vi.fn(async (): Promise<unknown[]> => []),
    updateMany: vi.fn<(args: { where: unknown; data: { deliveredAt: Date } }) => Promise<unknown>>(async () => ({ count: 1 })),
  },
  alertRing: {
    findMany: vi.fn<(args: RingFind) => Promise<{ key: string }[]>>(async () => []),
    upsert: vi.fn<(args: RingUpsert) => Promise<unknown>>(async () => ({})),
  },
  user: { findMany: vi.fn(async (): Promise<unknown[]> => [{ id: 'mum', email: 'mum@example.com' }]) },
  $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
};
vi.mock('@/server/db/prisma', () => ({ prisma }));
const pushSync = vi.fn();
vi.mock('@/server/services/pushService', () => ({ pushSync }));
vi.mock('@/server/services/permissionService', () => ({ membersWithAccess: vi.fn(async () => []) }));
vi.mock('@/server/services/serverAdminService', () => ({ getHouseholdFeatures: vi.fn(async () => ['tasks']) }));
vi.mock('@/server/services/pointsService', () => ({
  getPointsSettings: vi.fn(async () => ({ timezone: 'UTC', weekStartsOn: 0, minutesPerPoint: 10 })),
}));
vi.mock('@/server/services/calendarService', () => ({ listOccurrences: vi.fn(async () => []) }));

// The real isWriteConflict (taskService) decides what counts as a lost race.
const { generateReminders, refreshRemindersForRead, READ_REFRESH_MS } = await import('./reminderService');

const H = 'household1';
const conflict = () =>
  new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock.', {
    code: 'P2034',
    clientVersion: 'test',
  });
const send = vi.fn(async () => undefined);
let due = new Date();
const task = () => ({ id: 't1', title: 'Dishes', dueDate: due, status: 'pending', assigneeId: 'mum', createdById: 'mum' });
/** What the overdue reminder's ring is remembered under. */
const ring = () => `overdue:task:t1:${due.toISOString()}`;

beforeEach(() => {
  vi.clearAllMocks();
  // One overdue task, so there is a new reminder to write, push and email.
  due = new Date(Date.now() - 2 * 86_400_000);
  prisma.task.findMany.mockResolvedValue([task()]);
  prisma.$transaction.mockImplementation(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx));
});

describe('generateReminders and a write conflict', () => {
  it('writes as before when nothing races it', async () => {
    await generateReminders(H, send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.notification.upsert).toHaveBeenCalledTimes(1);
    expect(pushSync).toHaveBeenCalledWith(H, { userIds: ['mum'] }, 'reminder');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a lost race is tried once more, re-reading which rows are new, and then goes on as usual', async () => {
    prisma.$transaction.mockRejectedValueOnce(conflict());
    await expect(generateReminders(H, send)).resolves.toBeUndefined();
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(prisma.notification.findMany).toHaveBeenCalledTimes(2);
    expect(pushSync).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a second lost race is skipped quietly: no error, no push, no email', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    prisma.$transaction.mockRejectedValueOnce(conflict()).mockRejectedValueOnce(conflict());
    await expect(generateReminders(H, send)).resolves.toBeUndefined();
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    expect(pushSync).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('any other failure still fails, and is not tried again', async () => {
    prisma.$transaction.mockRejectedValueOnce(new Error('database down'));
    await expect(generateReminders(H, send)).rejects.toThrow('database down');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});

describe('a reminder that went away and came back', () => {
  it('a new reminder counts as rung once its email went out', async () => {
    await generateReminders(H, send);
    // Written with what its ring is remembered under (its due date too: a
    // repeating task keeps its id), and as not yet delivered.
    expect(tx.notification.upsert.mock.calls[0][0].create).toMatchObject({
      dedupeKey: 'overdue:task:t1',
      quiet: false,
      ringKey: ring(),
      deliveredAt: null,
    });
    expect(ring()).toMatch(/^overdue:task:t1:\d{4}-/);
    expect(prisma.alertRing.upsert.mock.calls[0][0].where.householdId_key).toEqual({ householdId: H, key: ring() });
    expect(prisma.notification.updateMany.mock.calls[0][0]).toMatchObject({
      where: { householdId: H, dedupeKey: { in: ['overdue:task:t1'] } },
      data: { deliveredAt: expect.any(Date) },
    });
  });

  it('one that reached nobody yet is not remembered, so it rings in full if it goes and comes back', async () => {
    // Only a child with a stand-in address: no email, and their phone hasn't
    // asked yet. The ring is remembered when it does (notificationService).
    prisma.user.findMany.mockResolvedValueOnce([{ id: 'mum', email: 'mum@household.local' }]);
    await generateReminders(H, send);
    expect(pushSync).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(prisma.alertRing.upsert).not.toHaveBeenCalled();
    expect(prisma.notification.updateMany).not.toHaveBeenCalled();
  });

  it('an email that failed is not a delivery', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    send.mockRejectedValueOnce(new Error('mail server down'));
    await generateReminders(H, send);
    expect(prisma.alertRing.upsert).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('is back in the bell quietly within a day of ringing: no push, no email, no new ring', async () => {
    // The task was done and then undone: its row is new, its ring is not.
    prisma.alertRing.findMany.mockResolvedValueOnce([{ key: ring() }]);
    await generateReminders(H, send);
    expect(prisma.alertRing.findMany.mock.calls[0][0].where).toMatchObject({ householdId: H, key: { in: [ring()] } });
    expect(tx.notification.upsert.mock.calls[0][0].create).toMatchObject({ dedupeKey: 'overdue:task:t1', quiet: true });
    expect(pushSync).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(prisma.alertRing.upsert).not.toHaveBeenCalled();
  });

  it('a repeating task rings for its next due date though the last one rang under a day ago', async () => {
    await generateReminders(H, send);
    const yesterday = ring();
    vi.clearAllMocks();
    // Done, and overdue again the next time round: same task id, later date.
    due = new Date(due.getTime() + 86_400_000 - 5 * 60_000);
    prisma.task.findMany.mockResolvedValue([{ ...task(), dueDate: due }]);
    prisma.alertRing.findMany.mockImplementationOnce(async ({ where }) =>
      where.key.in.filter((k) => k === yesterday).map((key) => ({ key })),
    );
    await generateReminders(H, send);
    expect(tx.notification.upsert.mock.calls[0][0].create).toMatchObject({ quiet: false });
    expect(pushSync).toHaveBeenCalledTimes(1);
  });

  it('one that came back quietly and is still there a day after its ring rings then', async () => {
    prisma.notification.findMany.mockResolvedValue([{ dedupeKey: 'overdue:task:t1', quiet: true }]);
    // Still inside the day: nothing.
    prisma.alertRing.findMany.mockResolvedValueOnce([{ key: ring() }]);
    await generateReminders(H, send);
    expect(pushSync).not.toHaveBeenCalled();
    expect(tx.notification.upsert.mock.calls[0][0].update).not.toHaveProperty('quiet');

    // The day is up: it rings, loses the mark, and is remembered again.
    vi.clearAllMocks();
    await generateReminders(H, send);
    expect(tx.notification.upsert.mock.calls[0][0].update).toMatchObject({ quiet: false });
    expect(pushSync).toHaveBeenCalledWith(H, { userIds: ['mum'] }, 'reminder');
    expect(send).toHaveBeenCalledTimes(1);
    expect(prisma.alertRing.upsert).toHaveBeenCalledTimes(1);
    prisma.notification.findMany.mockResolvedValue([]);
  });

  it('asks only about rings of the last day', async () => {
    const before = Date.now();
    await generateReminders(H, send);
    const since = prisma.alertRing.findMany.mock.calls[0][0].where.rangAt.gt.getTime();
    expect(since).toBeGreaterThanOrEqual(before - 24 * 3_600_000);
    expect(since).toBeLessThanOrEqual(Date.now() - 24 * 3_600_000);
  });

  it('a reminder still there is not asked about and rings nothing', async () => {
    prisma.notification.findMany.mockResolvedValueOnce([{ dedupeKey: 'overdue:task:t1', quiet: false }]);
    await generateReminders(H, send);
    expect(prisma.alertRing.findMany).not.toHaveBeenCalled();
    expect(prisma.alertRing.upsert).not.toHaveBeenCalled();
    expect(pushSync).not.toHaveBeenCalled();
  });

  it('still rings when the ring could not be remembered', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    prisma.alertRing.upsert.mockRejectedValueOnce(new Error('database hiccup'));
    await expect(generateReminders(H, send)).resolves.toBeUndefined();
    expect(pushSync).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('who a reminder is emailed to', () => {
  it('skips members with a stand-in address: they see it in the bell and on the phone only', async () => {
    prisma.user.findMany.mockResolvedValueOnce([
      { id: 'mum', email: 'mum@example.com' },
      { id: 'kid', email: 'kid@household.local' },
    ]);
    prisma.task.findMany.mockResolvedValueOnce([
      { id: 't1', title: 'Dishes', dueDate: new Date(Date.now() - 2 * 86_400_000), status: 'pending', assigneeId: 'kid', createdById: 'mum' },
    ]);
    await generateReminders(H, send);
    expect(pushSync).toHaveBeenCalledWith(H, { userIds: ['kid', 'mum'] }, 'reminder');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: 'mum@example.com' }));
  });
});

describe('overlapping runs', () => {
  // Holds the next transaction open until released, to line runs up.
  function holdNextTransaction() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    prisma.$transaction.mockImplementationOnce(async (fn: (t: typeof tx) => Promise<unknown>) => {
      await gate;
      return fn(tx);
    });
    return release;
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('never overlap for one household: the second starts once the first is done, and still runs', async () => {
    const release = holdNextTransaction();
    const first = generateReminders('overlap1', send);
    const second = generateReminders('overlap1', send);
    await flush();
    // The second hasn't read which rows exist yet: that waits for the first.
    expect(prisma.notification.findMany).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(prisma.notification.findMany).toHaveBeenCalledTimes(2);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it('a read shares the run already going instead of starting its own', async () => {
    const release = holdNextTransaction();
    const sweep = generateReminders('overlap2', send);
    const bellA = refreshRemindersForRead('overlap2', send);
    const bellB = refreshRemindersForRead('overlap2', send);
    release();
    await Promise.all([sweep, bellA, bellB]);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a read skips the rebuild within a minute of the last run; the sweep never does', async () => {
    const now = vi.spyOn(Date, 'now');
    const t0 = 1_800_000_000_000;
    now.mockReturnValue(t0);
    await refreshRemindersForRead('fresh1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);

    now.mockReturnValue(t0 + READ_REFRESH_MS - 1);
    await refreshRemindersForRead('fresh1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // The 15-minute sweep always runs.
    await generateReminders('fresh1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);

    now.mockReturnValue(t0 + 2 * READ_REFRESH_MS);
    await refreshRemindersForRead('fresh1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    now.mockRestore();
  });

  it('a failed run does not count: the next read tries again', async () => {
    prisma.$transaction.mockRejectedValueOnce(new Error('database down'));
    await expect(refreshRemindersForRead('failed1', send)).rejects.toThrow('database down');
    await refreshRemindersForRead('failed1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it('a change in the household makes the next read rebuild at once', async () => {
    const { markRemindersStale } = await import('./reminderRuns');
    await refreshRemindersForRead('changed1', send);
    await refreshRemindersForRead('changed1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    // A bill marked paid, say (logActivity marks the household stale).
    markRemindersStale('changed1');
    await refreshRemindersForRead('changed1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    // Another household is not affected.
    await refreshRemindersForRead('other1', send);
    await refreshRemindersForRead('other1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
  });

  it('a read after a change does not share a run asked for before it', async () => {
    const { markRemindersStale } = await import('./reminderRuns');
    const release = holdNextTransaction();
    const before = refreshRemindersForRead('during1', send);
    // The change lands while that run is still going.
    markRemindersStale('during1');
    const after = refreshRemindersForRead('during1', send);
    expect(after).not.toBe(before);
    release();
    await Promise.all([before, after]);
    // The second read queued its own run behind the first.
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it('a run that starts right after a change does not count as fresh', async () => {
    const { markRemindersStale, STALE_GRACE_MS } = await import('./reminderRuns');
    const now = vi.spyOn(Date, 'now');
    const t0 = 1_900_000_000_000;
    now.mockReturnValue(t0);
    // The change marks stale inside its own transaction...
    markRemindersStale('gap1');
    // ...and a read lands before that transaction commits.
    now.mockReturnValue(t0 + 100);
    await refreshRemindersForRead('gap1', send);
    // The next read rebuilds, since the first may have seen the old state.
    now.mockReturnValue(t0 + 200);
    await refreshRemindersForRead('gap1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
    // Once past the grace time, a run counts as fresh again.
    now.mockReturnValue(t0 + STALE_GRACE_MS + 1_000);
    await refreshRemindersForRead('gap1', send);
    now.mockReturnValue(t0 + STALE_GRACE_MS + 2_000);
    await refreshRemindersForRead('gap1', send);
    expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    now.mockRestore();
  });
});
