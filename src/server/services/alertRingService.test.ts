import { beforeEach, describe, expect, it, vi } from 'vitest';

const prisma = {
  alertRing: {
    findMany: vi.fn(async (): Promise<{ key: string }[]> => []),
    upsert: vi.fn<(args: { create: { key: string } }) => Promise<unknown>>(async () => ({})),
    deleteMany: vi.fn(async () => ({ count: 2 })),
  },
  notification: { updateMany: vi.fn(async () => ({ count: 1 })) },
};
vi.mock('@/server/db/prisma', () => ({ prisma }));

const { RERING_GAP_MS, forgetOldRings, markDelivered, recentlyRang, rememberRings } = await import('./alertRingService');

const now = new Date('2026-11-30T18:00:00Z');

describe('the memory of what rang', () => {
  beforeEach(() => vi.clearAllMocks());

  it('says which keys rang within the gap, for this household only', async () => {
    prisma.alertRing.findMany.mockResolvedValueOnce([{ key: 'a' }]);
    const rang = await recentlyRang('h1', ['a', 'b'], 60_000, now);
    expect([...rang]).toEqual(['a']);
    expect(prisma.alertRing.findMany).toHaveBeenCalledWith({
      where: { householdId: 'h1', key: { in: ['a', 'b'] }, rangAt: { gt: new Date(now.getTime() - 60_000) } },
      select: { key: true },
    });
  });

  it('asks nothing when there is nothing to ask about', async () => {
    expect((await recentlyRang('h1', [], RERING_GAP_MS, now)).size).toBe(0);
    expect(prisma.alertRing.findMany).not.toHaveBeenCalled();
  });

  it('remembers each key once, moving an older ring to now', async () => {
    await rememberRings('h1', ['a', 'a', 'b'], now);
    expect(prisma.alertRing.upsert).toHaveBeenCalledTimes(2);
    expect(prisma.alertRing.upsert).toHaveBeenCalledWith({
      where: { householdId_key: { householdId: 'h1', key: 'a' } },
      update: { rangAt: now },
      create: { householdId: 'h1', key: 'a', rangAt: now },
    });
  });

  it('a row that reached someone has its ring remembered from then, and is marked delivered', async () => {
    await markDelivered(
      'h1',
      [
        { dedupeKey: 'phone:battery_low:mia:alex', ringKey: 'phone:battery_low:mia:alex' },
        { dedupeKey: 'low_inventory:inventory_item:w', ringKey: 'stock:w' },
        // Rings every time: nothing to remember.
        { dedupeKey: 'phone:location_off:mia:alex', ringKey: null },
      ],
      now,
    );
    expect(prisma.alertRing.upsert.mock.calls.map(([a]) => a.create.key)).toEqual([
      'phone:battery_low:mia:alex',
      'stock:w',
    ]);
    expect(prisma.notification.updateMany).toHaveBeenCalledWith({
      where: { householdId: 'h1', dedupeKey: { in: ['phone:battery_low:mia:alex', 'low_inventory:inventory_item:w'] } },
      data: { deliveredAt: now },
    });
  });

  it('writes nothing when no row has a ring to remember', async () => {
    await markDelivered('h1', [{ dedupeKey: 'phone:location_off:mia:alex', ringKey: null }], now);
    expect(prisma.alertRing.upsert).not.toHaveBeenCalled();
    expect(prisma.notification.updateMany).not.toHaveBeenCalled();
  });

  it('forgets rings older than a day', async () => {
    expect(await forgetOldRings(now)).toBe(2);
    expect(prisma.alertRing.deleteMany).toHaveBeenCalledWith({
      where: { rangAt: { lt: new Date(now.getTime() - RERING_GAP_MS) } },
    });
  });
});
