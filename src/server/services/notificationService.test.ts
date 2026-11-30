import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markReadSchema } from '@/lib/validation/notification';
import { FEATURES } from '@/lib/features';

// Read state is per person and shared by all of their devices: reading a
// notification anywhere wakes that member's phones, so the phone's own
// notification for it goes too.

const prisma = {
  notification: {
    updateMany: vi.fn(async (): Promise<{ count: number }> => ({ count: 0 })),
    findFirst: vi.fn(async (): Promise<{ id: string } | null> => null),
    findMany: vi.fn(async (): Promise<unknown[]> => []),
    count: vi.fn(async () => 0),
  },
};
const rings = { markDelivered: vi.fn(async () => undefined) };
vi.mock('@/server/services/alertRingService', () => rings);
vi.mock('@/server/db/prisma', () => ({ prisma }));
vi.mock('@/server/services/reminderService', () => ({ MANAGED_TYPES: ['overdue'] }));
vi.mock('@/server/services/serverAdminService', () => ({
  getHouseholdFeatures: vi.fn(async () => [...FEATURES]),
}));
const push = { pushSync: vi.fn() };
vi.mock('@/server/services/pushService', () => push);

const { listNotifications, markRead, visibleTo, addressedTypes } = await import('./notificationService');

const ID_A = 'c' + 'a'.repeat(24);
const ID_B = 'c' + 'b'.repeat(24);

function whereOf(call: number) {
  const args = prisma.notification.updateMany.mock.calls[call] as unknown as [{ where: { AND: unknown[] } }];
  return args[0].where.AND;
}

beforeEach(() => vi.clearAllMocks());

describe('markRead', () => {
  it('wakes only this member\'s phones when something was newly read', async () => {
    prisma.notification.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(markRead('h1', 'u1', { id: ID_A })).resolves.toEqual({ updated: 1 });
    expect(push.pushSync).toHaveBeenCalledWith('h1', { userIds: ['u1'] }, 'read');
  });

  it('sends nothing when it was already read', async () => {
    prisma.notification.updateMany.mockResolvedValueOnce({ count: 0 });
    prisma.notification.findFirst.mockResolvedValueOnce({ id: ID_A });
    await expect(markRead('h1', 'u1', { id: ID_A })).resolves.toEqual({ updated: 0 });
    expect(push.pushSync).not.toHaveBeenCalled();
  });

  it('still says not found for a single id the member can\'t see', async () => {
    await expect(markRead('h1', 'u1', { id: ID_A })).rejects.toThrow('Notification not found.');
  });

  it('marks a phone notification\'s list in one go, and tolerates ones already read', async () => {
    prisma.notification.updateMany.mockResolvedValueOnce({ count: 1 });
    await expect(markRead('h1', 'u1', { ids: [ID_A, ID_B] })).resolves.toEqual({ updated: 1 });
    expect(whereOf(0)).toContainEqual({ id: { in: [ID_A, ID_B] } });
    expect(push.pushSync).toHaveBeenCalledTimes(1);

    await expect(markRead('h1', 'u1', { ids: [ID_A] })).resolves.toEqual({ updated: 0 });
    expect(prisma.notification.findFirst).not.toHaveBeenCalled();
  });

  it('mark all read is one update and one wake-up', async () => {
    prisma.notification.updateMany.mockResolvedValueOnce({ count: 5 });
    await markRead('h1', 'u1', { all: true });
    expect(whereOf(0)).toHaveLength(2);
    expect(push.pushSync).toHaveBeenCalledTimes(1);
  });
});

describe('listing is when an alert reaches someone', () => {
  // A ring is remembered from the moment its row is listed for someone it's
  // for (their bell, or their phone's check), not from when it was written.
  const row = (over: Record<string, unknown>) => ({
    id: 'n',
    type: 'phone_alert',
    title: 'T',
    body: null,
    channel: 'in_app',
    subjectType: 'phone',
    subjectId: 'mia',
    dedupeKey: 'k',
    readAt: null,
    readByUserIds: [],
    quiet: false,
    ringKey: null,
    deliveredAt: null,
    createdAt: new Date('2026-11-30T12:00:00Z'),
    ...over,
  });

  it('marks the listed rows whose ring is remembered, once, and not quiet or ring-every-time ones', async () => {
    prisma.notification.findMany.mockResolvedValueOnce([
      row({ id: 'a', dedupeKey: 'phone:battery_low:mia:u1', ringKey: 'phone:battery_low:mia:u1' }),
      row({ id: 'b', dedupeKey: 'phone:quiet:mia:u1', ringKey: 'phone:quiet:mia:u1', deliveredAt: new Date() }),
      row({ id: 'c', dedupeKey: 'phone:no_signal:mia:u1', ringKey: 'phone:no_signal:mia:u1', quiet: true }),
      row({ id: 'd', dedupeKey: 'phone:location_off:mia:u1' }),
    ]);
    const list = await listNotifications('h1', 'u1', { unreadOnly: true, limit: 50 });
    expect(list.items.map((n) => [n.id, n.quiet])).toEqual([['a', false], ['b', false], ['c', true], ['d', false]]);
    expect(rings.markDelivered).toHaveBeenCalledTimes(1);
    const [household, rows] = rings.markDelivered.mock.calls[0] as unknown as [string, { id: string }[]];
    expect(household).toBe('h1');
    expect(rows.map((r) => r.id)).toEqual(['a']);
  });

  it('leaves out the extra row fetched only to know whether there are more', async () => {
    prisma.notification.findMany.mockResolvedValueOnce([
      row({ id: 'a', ringKey: 'ra' }),
      row({ id: 'b', dedupeKey: 'k2', ringKey: 'rb' }),
    ]);
    const list = await listNotifications('h1', 'u1', { unreadOnly: true, limit: 1 });
    expect(list.hasMore).toBe(true);
    const [, rows] = rings.markDelivered.mock.calls[0] as unknown as [string, { id: string }[]];
    expect(rows.map((r) => r.id)).toEqual(['a']);
  });

  it('still lists when the delivery could not be noted', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    prisma.notification.findMany.mockResolvedValueOnce([row({ id: 'a', ringKey: 'ra' })]);
    rings.markDelivered.mockRejectedValueOnce(new Error('database hiccup'));
    await expect(listNotifications('h1', 'u1', { unreadOnly: true, limit: 50 })).resolves.toMatchObject({
      items: [{ id: 'a' }],
    });
    warn.mockRestore();
  });
});

describe('markReadSchema', () => {
  it('takes exactly one of id, ids or all', () => {
    expect(markReadSchema.safeParse({ id: ID_A }).success).toBe(true);
    expect(markReadSchema.safeParse({ ids: [ID_A, ID_B] }).success).toBe(true);
    expect(markReadSchema.safeParse({ all: true }).success).toBe(true);
    expect(markReadSchema.safeParse({}).success).toBe(false);
    expect(markReadSchema.safeParse({ id: ID_A, all: true }).success).toBe(false);
    expect(markReadSchema.safeParse({ id: ID_A, ids: [ID_B] }).success).toBe(false);
    expect(markReadSchema.safeParse({ ids: [] }).success).toBe(false);
  });
});

describe('visibleTo and notices with no owner', () => {
  // A notice whose owner was removed has userId null (schema SetNull). Only
  // system notices are household-wide; anything written for one person must
  // not turn into a household-wide one.
  it('shows ownerless rows only when they are not addressed or managed types', () => {
    const where = visibleTo('hh', 'me') as { OR: [unknown, { AND: [unknown, { OR: [{ type: { notIn: string[] } }, unknown] }] }] };
    const hidden = where.OR[1].AND[1].OR[0].type.notIn;
    for (const t of ['parent_pin', 'new_app', 'limit_reached', 'extra_time', 'request_update', 'request_note', 'task_ready', 'bug_report', 'phone_alert', 'task_review', 'task_reviewed']) {
      expect(hidden).toContain(t);
    }
    expect(hidden).toContain('overdue'); // managed: goes by its audience
    expect(hidden).not.toContain('system');
    expect(addressedTypes()).not.toContain('system');
  });
});
