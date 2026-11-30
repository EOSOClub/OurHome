import { prisma } from '@/server/db/prisma';
import { ConflictError, NotFoundError } from '@/server/services/errors';
import { assertServerAdmin, clearHouseholdCaches } from '@/server/services/serverAdminService';

// Everything a household owns, for its export (Head of House) and for
// deleting it (server admin). Mongo has no foreign keys and several models
// point at their household or parent by a plain id (the ledger of points,
// pending credits, notification subjects), so both walk an explicit list instead of
// trusting cascades. `HOUSEHOLD_MODELS` / `SERVER_MODELS` must name every
// model in the schema - src/server/services/householdDataService.test.ts
// fails when a new one is added without deciding how it's exported and deleted.

/** Every model that belongs to a household, directly or through a parent. */
export const HOUSEHOLD_MODELS = [
  'Household',
  'User',
  'Session',
  'Account',
  'Category',
  'Floor',
  'Room',
  'Task',
  'RecurrenceRule',
  'TaskCompletion',
  'Subtask',
  'TaskSubmission',
  'TaskPhoto',
  'PendingCredit',
  'PointAward',
  'ActivityEntry',
  'Event',
  'EventAttendee',
  'Bill',
  'BillPayment',
  'ShoppingList',
  'ShoppingItem',
  'Request',
  'RequestNote',
  'BugReport',
  'InventoryItem',
  'Purchase',
  'Notification',
  'AlertRing',
  'PaperlessSync',
  'PaperlessConnection',
  'InboxSync',
  'InboxConnection',
  'InboxChange',
  'PushDevice',
  'EventLog',
  'NfcTag',
  'MapPlace',
  'MemberLocation',
  'LocationCheck',
  'Supervision',
  'PhoneStatus',
  'AppUsageDay',
  'AppIcon',
  'BlockedApp',
  'AppLimit',
  'AppSchedule',
  'PointsForTime',
  'ExtraTime',
  'HomeAssistantIntegration',
] as const;

/** Server-wide models no household owns (kept when a household goes). */
export const SERVER_MODELS = ['Verification', 'ContactMessage', 'ServerSettings'] as const;

// --- Export -----------------------------------------------------------------------------

export const EXPORT_VERSION = 1;

/**
 * The household's data as one JSON document (Head of House, Settings →
 * Export). Credentials are left out: passwords, sessions, the Home Assistant,
 * Paperless and OurHomeInbox tokens, phone push tokens. The request log (EventLog) is left
 * out too: it's operational, not the household's records. So is each member's
 * location consent and last known location (MemberLocation): a restored
 * household starts with everyone's sharing off, and each person turns it back
 * on themselves. Live location checks and their log (LocationCheck) stay out
 * for the same reason; they're gone after 30 days anyway. Phone check-ins
 * (PhoneStatus) stay out too: they're about the phones, not the household's
 * records, and come back with the next check-in. App usage (AppUsageDay) and
 * its app icons (AppIcon) stay out as well: it's a child's screen time, kept
 * two weeks, and sharing it starts again off after a restore. Apps blocked on
 * a child's phone (BlockedApp), their daily limits (AppLimit), schedules
 * (AppSchedule) and points-for-time rate (PointsForTime) stay out like the
 * other phone rules, and so does extra time an adult gave (ExtraTime without
 * points). Minutes bought with points go with the ledger of points
 * (points.spent), so a restored balance stays right. Tasks sent for a check
 * (TaskSubmission) go with their task, notes included, but never their
 * photos (TaskPhoto): a child's pictures stay on the server. The OurHomeInbox
 * import's progress (InboxSync) and its queue of changes to report back
 * (InboxChange) stay out too: they belong to that connection, which isn't
 * restored either.
 */
export async function exportHousehold(householdId: string) {
  const where = { householdId };
  const household = await prisma.household.findUnique({ where: { id: householdId } });
  if (!household) throw new NotFoundError('Household not found.');

  const [
    members,
    categories,
    floors,
    rooms,
    tasks,
    pendingCredits,
    pointAwards,
    pointsSpent,
    activity,
    events,
    bills,
    billPayments,
    shoppingLists,
    requests,
    bugReports,
    inventoryItems,
    purchases,
    notifications,
    nfcTags,
    mapPlaces,
    supervision,
    integrations,
    paperless,
    inbox,
  ] = await Promise.all([
    prisma.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        email: true,
        username: true,
        displayUsername: true,
        role: true,
        bio: true,
        avatarEmoji: true,
        profileColor: true,
        birthday: true,
        accessOverrides: true,
        createdAt: true,
      },
    }),
    prisma.category.findMany({ where }),
    prisma.floor.findMany({ where }),
    prisma.room.findMany({ where }),
    prisma.task.findMany({
      where,
      // `submissions: true` brings each submission's own fields only, not its photo.
      include: { subtasks: true, completions: true, recurrence: true, submissions: true },
    }),
    prisma.pendingCredit.findMany({ where }),
    prisma.pointAward.findMany({ where }),
    prisma.extraTime.findMany({ where: { ...where, pointsCenti: { gt: 0 } } }),
    prisma.activityEntry.findMany({ where, orderBy: { createdAt: 'asc' } }),
    prisma.event.findMany({ where, include: { attendees: true, recurrence: true } }),
    prisma.bill.findMany({ where, include: { recurrence: true } }),
    prisma.billPayment.findMany({ where }),
    prisma.shoppingList.findMany({ where, include: { items: true } }),
    // Each request with its notes.
    prisma.request.findMany({ where, include: { notes: true } }),
    prisma.bugReport.findMany({ where }),
    prisma.inventoryItem.findMany({ where }),
    prisma.purchase.findMany({ where }),
    prisma.notification.findMany({ where }),
    prisma.nfcTag.findMany({ where }),
    prisma.mapPlace.findMany({ where }),
    prisma.supervision.findMany({ where }),
    prisma.homeAssistantIntegration.findMany({
      where,
      select: { id: true, name: true, active: true, createdAt: true },
    }),
    prisma.paperlessConnection.findUnique({ where, select: { url: true, publicUrl: true, createdAt: true } }),
    prisma.inboxConnection.findUnique({ where, select: { url: true, publicUrl: true, createdAt: true } }),
  ]);

  return {
    format: 'ourhome-household-export',
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    household: {
      id: household.id,
      name: household.name,
      timezone: household.timezone,
      weekStartsOn: household.weekStartsOn,
      minutesPerPoint: household.minutesPerPoint,
      roleAccess: household.roleAccess,
      liveCheckMaxMinutes: household.liveCheckMaxMinutes,
      liveCheckMinIntervalSec: household.liveCheckMinIntervalSec,
      requestModules: household.requestModules,
      createdAt: household.createdAt,
    },
    members,
    categories,
    places: { floors, rooms },
    tasks,
    points: { awards: pointAwards, pending: pendingCredits, spent: pointsSpent },
    activity,
    calendar: events,
    bills,
    billPayments,
    shoppingLists,
    requests,
    bugReports,
    inventory: { items: inventoryItems, purchases },
    notifications,
    nfcTags,
    mapPlaces,
    supervision,
    homeAssistant: integrations,
    paperless,
    inbox,
  };
}

// --- Delete -----------------------------------------------------------------------------

/** Rows removed per model, for the confirmation and the server log. */
export type DeleteReport = Record<string, number>;

/**
 * Permanently delete a household and everything it owns, members included
 * (server admin). Only a household that's turned off, never the admin's own,
 * and only with its exact name typed as confirmation. One transaction: all of
 * it goes, or none.
 */
export async function deleteHousehold(adminId: string, householdId: string, confirmName: string): Promise<DeleteReport> {
  await assertServerAdmin(adminId);
  const [household, admin] = await Promise.all([
    prisma.household.findUnique({ where: { id: householdId }, select: { id: true, name: true, disabledAt: true } }),
    prisma.user.findUnique({ where: { id: adminId }, select: { householdId: true } }),
  ]);
  if (!household) throw new NotFoundError('Household not found.');
  if (admin?.householdId === householdId) throw new ConflictError('You can’t delete your own household.');
  if (!household.disabledAt) throw new ConflictError('Turn the household off before deleting it.');
  if (confirmName.trim() !== household.name.trim()) {
    throw new ConflictError('Type the household’s name exactly to confirm.');
  }

  const report: DeleteReport = {};
  const count = (model: string, n: { count: number }) => {
    report[model] = (report[model] ?? 0) + n.count;
  };
  const where = { householdId };

  await prisma.$transaction(
    async (tx) => {
      // The ids that the child rows hang off, plus rules that nothing else shares.
      const [tasks, events, bills, lists, users] = await Promise.all([
        tx.task.findMany({ where, select: { id: true, recurrenceId: true } }),
        tx.event.findMany({ where, select: { id: true, recurrenceId: true } }),
        tx.bill.findMany({ where, select: { recurrenceId: true } }),
        tx.shoppingList.findMany({ where, select: { id: true } }),
        tx.user.findMany({ where, select: { id: true } }),
      ]);
      const taskIds = tasks.map((t) => t.id);
      const eventIds = events.map((e) => e.id);
      const listIds = lists.map((l) => l.id);
      const userIds = users.map((u) => u.id);
      const ruleIds = [...tasks, ...events, ...bills]
        .map((r) => r.recurrenceId)
        .filter((id): id is string => !!id);

      // Children first, so nothing is left pointing at a deleted parent.
      count('Subtask', await tx.subtask.deleteMany({ where: { taskId: { in: taskIds } } }));
      count('TaskCompletion', await tx.taskCompletion.deleteMany({ where: { taskId: { in: taskIds } } }));
      // A photo hangs off its submission, which hangs off its task.
      count('TaskPhoto', await tx.taskPhoto.deleteMany({ where }));
      count('TaskSubmission', await tx.taskSubmission.deleteMany({ where }));
      count('PendingCredit', await tx.pendingCredit.deleteMany({ where }));
      count('PointAward', await tx.pointAward.deleteMany({ where }));
      count('Task', await tx.task.deleteMany({ where }));
      count('EventAttendee', await tx.eventAttendee.deleteMany({ where: { eventId: { in: eventIds } } }));
      count('Event', await tx.event.deleteMany({ where }));
      count('BillPayment', await tx.billPayment.deleteMany({ where }));
      count('Bill', await tx.bill.deleteMany({ where }));
      count('RecurrenceRule', await tx.recurrenceRule.deleteMany({ where: { id: { in: ruleIds } } }));
      count('ShoppingItem', await tx.shoppingItem.deleteMany({ where: { listId: { in: listIds } } }));
      count('ShoppingList', await tx.shoppingList.deleteMany({ where }));
      count('Purchase', await tx.purchase.deleteMany({ where }));
      count('InventoryItem', await tx.inventoryItem.deleteMany({ where }));
      count('RequestNote', await tx.requestNote.deleteMany({ where }));
      count('Request', await tx.request.deleteMany({ where }));
      count('BugReport', await tx.bugReport.deleteMany({ where }));
      count('Notification', await tx.notification.deleteMany({ where }));
      count('ActivityEntry', await tx.activityEntry.deleteMany({ where }));
      count('EventLog', await tx.eventLog.deleteMany({ where }));
      count('NfcTag', await tx.nfcTag.deleteMany({ where }));
      count('MapPlace', await tx.mapPlace.deleteMany({ where }));
      count('MemberLocation', await tx.memberLocation.deleteMany({ where }));
      count('LocationCheck', await tx.locationCheck.deleteMany({ where }));
      count('Supervision', await tx.supervision.deleteMany({ where }));
      count('PhoneStatus', await tx.phoneStatus.deleteMany({ where }));
      count('AppUsageDay', await tx.appUsageDay.deleteMany({ where }));
      count('AppIcon', await tx.appIcon.deleteMany({ where }));
      count('BlockedApp', await tx.blockedApp.deleteMany({ where }));
      count('AppLimit', await tx.appLimit.deleteMany({ where }));
      count('AppSchedule', await tx.appSchedule.deleteMany({ where }));
      count('PointsForTime', await tx.pointsForTime.deleteMany({ where }));
      count('ExtraTime', await tx.extraTime.deleteMany({ where }));
      count('HomeAssistantIntegration', await tx.homeAssistantIntegration.deleteMany({ where }));
      count('PaperlessSync', await tx.paperlessSync.deleteMany({ where }));
      count('PaperlessConnection', await tx.paperlessConnection.deleteMany({ where }));
      count('InboxSync', await tx.inboxSync.deleteMany({ where }));
      count('InboxConnection', await tx.inboxConnection.deleteMany({ where }));
      count('InboxChange', await tx.inboxChange.deleteMany({ where }));
      count('PushDevice', await tx.pushDevice.deleteMany({ where }));
      count('AlertRing', await tx.alertRing.deleteMany({ where }));
      count('Category', await tx.category.deleteMany({ where }));
      count('Room', await tx.room.deleteMany({ where }));
      count('Floor', await tx.floor.deleteMany({ where }));
      // Members last: their sign-ins, then the accounts themselves.
      count('Session', await tx.session.deleteMany({ where: { userId: { in: userIds } } }));
      count('Account', await tx.account.deleteMany({ where: { userId: { in: userIds } } }));
      count('User', await tx.user.deleteMany({ where: { id: { in: userIds } } }));
      count('Household', await tx.household.deleteMany({ where: { id: householdId } }));
    },
    // Big households take a while; the default 5 s would abort halfway.
    { timeout: 120_000, maxWait: 10_000 },
  );

  clearHouseholdCaches();
  console.log(`[server] household "${household.name}" (${householdId}) deleted by ${adminId}:`, JSON.stringify(report));
  return report;
}
