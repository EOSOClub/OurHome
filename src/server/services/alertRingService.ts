import { prisma } from '@/server/db/prisma';

// The memory of what rang lately, so the same thing doesn't ring again when
// its cause goes away and comes back: a child's phone battery dropping under
// 15% several times a day, a stock item flipping between "low" and "running
// out", a task that is overdue again after an undo. The bell row is deleted
// when the cause clears, so the memory is kept apart from it (AlertRing).
// What came back still shows in the bell; it's written quiet, which keeps
// phones from alerting and email from going out.
//
// A ring is remembered when the row reaches someone (markDelivered), not when
// it's written: a phone that only checks hourly may never see an alert that
// lasted twenty minutes, and then its return has to ring.

/** Something that comes back within this long of ringing stays quiet. */
export const RERING_GAP_MS = 24 * 60 * 60_000;

/** The longest gap anyone asks about; older rows are of no use. */
const KEEP_MS = RERING_GAP_MS;

/** Which of [keys] rang within [gapMs] before [now]. */
export async function recentlyRang(
  householdId: string,
  keys: string[],
  gapMs: number,
  now: Date,
): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await prisma.alertRing.findMany({
    where: { householdId, key: { in: keys }, rangAt: { gt: new Date(now.getTime() - gapMs) } },
    select: { key: true },
  });
  return new Set(rows.map((r) => r.key));
}

/** [keys] rang at [now]. */
export async function rememberRings(householdId: string, keys: string[], now: Date): Promise<void> {
  for (const key of new Set(keys)) {
    await prisma.alertRing.upsert({
      where: { householdId_key: { householdId, key } },
      update: { rangAt: now },
      create: { householdId, key, rangAt: now },
    });
  }
}

/**
 * These bell rows just reached someone they're for (listed for them, or
 * emailed): now their ring counts. Until then a row that goes away again was
 * never heard, so its return rings in full. Rows without a ringKey ring every
 * time and are left alone.
 */
export async function markDelivered(
  householdId: string,
  rows: { dedupeKey: string | null; ringKey: string | null }[],
  now: Date,
): Promise<void> {
  const heard = rows.filter((r): r is { dedupeKey: string; ringKey: string } => Boolean(r.dedupeKey && r.ringKey));
  if (heard.length === 0) return;
  await rememberRings(householdId, heard.map((r) => r.ringKey), now);
  await prisma.notification.updateMany({
    where: { householdId, dedupeKey: { in: heard.map((r) => r.dedupeKey) } },
    data: { deliveredAt: now },
  });
}

/** Drops the memory of rings too old to matter (the sweep). */
export async function forgetOldRings(now: Date = new Date()): Promise<number> {
  const { count } = await prisma.alertRing.deleteMany({
    where: { rangAt: { lt: new Date(now.getTime() - KEEP_MS) } },
  });
  return count;
}
