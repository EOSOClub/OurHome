import { prisma } from '@/server/db/prisma';
import { STALE_GRACE_MS, reminderRuns } from '@/server/services/reminderRuns';
import { dateBefore, dateOnOrBefore } from '@/server/db/dateFilters';
import { sendEmail } from '@/server/email/mailer';
import { buildReminderEmail } from '@/server/email/notificationEmail';
import { pushSync } from '@/server/services/pushService';
import { RERING_GAP_MS, markDelivered, recentlyRang } from '@/server/services/alertRingService';
import { membersWithAccess } from '@/server/services/permissionService';
import type { AccessPage } from '@/lib/permissions';
import type { NotificationType } from '@/lib/enums';
import { isOverdue } from '@/lib/format';
import { getPointsSettings } from '@/server/services/pointsService';
import { getHouseholdFeatures } from '@/server/services/serverAdminService';
import { listOccurrences } from '@/server/services/calendarService';
import { isWriteConflict } from '@/server/services/taskService';
import { addDays, daysBetween, localDateOf, localTimeAt, startOfLocalDate } from '@/lib/taskCycles';
import { isPlaceholderEmail } from '@/lib/placeholderEmail';

// Turns current household state (overdue tasks, low / soon-depleted inventory,
// upcoming/overdue unpaid bills, free trials about to end, calendar events
// whose reminder time came) into
// notifications. The *selection* logic is
// kept as pure functions so it can be unit-tested without a database (see
// reminderService.test.ts); only `generateReminders` (and
// `refreshRemindersForRead`, which calls it) touches Prisma.

/** Days of look-ahead: an item predicted to run out within this many days gets a reminder. */
export const REORDER_WINDOW_DAYS = 3;

// Not awaiting_review: a task sent for a check gets no overdue reminder while
// it waits for an adult's OK.
const ACTIVE_STATUSES = ['pending', 'in_progress'];

/** How far back and ahead the sweep looks for event dates with a reminder. */
const EVENT_LOOKBACK_MS = 26 * 60 * 60 * 1000;
const EVENT_LOOKAHEAD_MS = 8 * 24 * 60 * 60 * 1000;

/** Notification types this generator owns. Used to scope stale cleanup so it
 *  never deletes manually created "system" notifications. */
export const MANAGED_TYPES: NotificationType[] = [
  'overdue',
  'low_inventory',
  'reminder',
  'bill_due',
  'event_reminder',
  'subscription_trial',
];

export interface ReminderCandidate {
  dedupeKey: string;
  type: NotificationType;
  title: string;
  body: string | null;
  subjectType: string;
  subjectId: string;
  /** Who sees it: the people tied to the subject (assignee, creator), plus
   *  the page's managers once [withManagers] has run. */
  audienceUserIds: string[];
  /** What its ring is remembered under when that isn't the dedupeKey (see [ringKey]). */
  ring?: string;
}

export interface TaskLike {
  id: string;
  title: string;
  dueDate: Date | null;
  /** Due all day (Task.dueAllDay); null or left out: the 12:00 marker decides. */
  dueAllDay?: boolean | null;
  status: string;
  assigneeId?: string | null;
  createdById?: string | null;
}

export interface InventoryLike {
  id: string;
  name: string;
  unit: string | null;
  quantity: number;
  isLow: boolean;
  predictedDepletionAt: Date | null;
  createdById?: string | null;
}

export interface BillLike {
  id: string;
  name: string;
  dueDate: Date | null;
  status: string;
  assignedUserId?: string | null;
  createdById?: string | null;
}

/** Distinct, non-empty user ids. */
export function tiedUsers(...ids: (string | null | undefined)[]): string[] {
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}

/**
 * Overdue = active task past its due date: an all-day one (its dueAllDay, or
 * stored at 12:00 local without it) from the next day in the household's
 * zone, a timed one once its time passed - the same rule the pages show
 * (lib/format isOverdue).
 */
export function buildOverdueReminders(
  tasks: TaskLike[],
  now: Date,
  timeZone?: string,
): ReminderCandidate[] {
  return tasks
    .filter(
      (t) =>
        ACTIVE_STATUSES.includes(t.status) &&
        t.dueDate !== null &&
        isOverdue(t.dueDate, timeZone, now, t.dueAllDay),
    )
    .map((t) => ({
      dedupeKey: `overdue:task:${t.id}`,
      type: 'overdue',
      title: t.title,
      body: 'This task is past its due date.',
      subjectType: 'task',
      subjectId: t.id,
      audienceUserIds: tiedUsers(t.assigneeId, t.createdById),
      // A repeating task keeps its id from one time round to the next (and
      // may change hands), so each due date is its own ring: today's overdue
      // dishes aren't hushed because yesterday's rang.
      ring: `overdue:task:${t.id}:${t.dueDate!.toISOString()}`,
    }));
}

/**
 * Low-stock items become a `low_inventory` notification; items predicted to
 * deplete within the window (and not already flagged low) become a `reminder`.
 */
export function buildInventoryReminders(
  items: InventoryLike[],
  now: Date,
  windowDays = REORDER_WINDOW_DAYS,
): ReminderCandidate[] {
  const horizon = now.getTime() + windowDays * 24 * 60 * 60 * 1000;
  const out: ReminderCandidate[] = [];

  for (const item of items) {
    if (item.isLow) {
      const left =
        item.unit !== null ? ` - ${item.quantity} ${item.unit} left` : '';
      out.push({
        dedupeKey: `low_inventory:inventory_item:${item.id}`,
        type: 'low_inventory',
        title: item.name,
        body: `Running low${left}.`,
        subjectType: 'inventory_item',
        subjectId: item.id,
        audienceUserIds: tiedUsers(item.createdById),
      });
      continue; // a low item is already actionable; skip the softer reminder.
    }
    if (
      item.predictedDepletionAt !== null &&
      item.predictedDepletionAt.getTime() <= horizon
    ) {
      out.push({
        dedupeKey: `reminder:inventory_item:${item.id}`,
        type: 'reminder',
        title: item.name,
        body: 'Predicted to run out soon - consider restocking.',
        subjectType: 'inventory_item',
        subjectId: item.id,
        audienceUserIds: tiedUsers(item.createdById),
      });
    }
  }

  return out;
}

/**
 * Unpaid bills due within the look-ahead window - or already past due - become
 * a `bill_due` notification. One stable dedupe key per bill, so a bill that
 * slides from "due soon" into "overdue" refreshes its body in place instead of
 * stacking a second notification.
 */
export function buildBillReminders(
  bills: BillLike[],
  now: Date,
  windowDays = REORDER_WINDOW_DAYS,
  timeZone?: string,
): ReminderCandidate[] {
  const horizon = now.getTime() + windowDays * 24 * 60 * 60 * 1000;
  return bills
    .filter(
      (b) =>
        b.status === 'unpaid' &&
        b.dueDate !== null &&
        b.dueDate.getTime() <= horizon,
    )
    .map((b) => ({
      dedupeKey: `bill_due:bill:${b.id}`,
      type: 'bill_due' as const,
      title: b.name,
      body:
        isOverdue(b.dueDate, timeZone, now)
          ? 'This bill is past its due date and still unpaid.'
          : 'This bill is due soon.',
      subjectType: 'bill',
      subjectId: b.id,
      audienceUserIds: tiedUsers(b.assignedUserId, b.createdById),
    }));
}

export interface TrialLike {
  id: string;
  name: string;
  trialEndsAt: Date;
  assignedUserId?: string | null;
  createdById?: string | null;
}

/** A free trial ending is said this many days ahead. */
export const TRIAL_NOTICE_DAYS = 3;

/**
 * A subscription whose free trial ends soon becomes a `subscription_trial`:
 * from 3 days before the day it ends until that day is over (household zone),
 * so there's time to cancel before it charges. One per subscription; the
 * text counts down each sweep.
 */
export function buildTrialReminders(
  subscriptions: TrialLike[],
  now: Date,
  timeZone: string,
): ReminderCandidate[] {
  const today = localDateOf(now, timeZone);
  const out: ReminderCandidate[] = [];
  for (const s of subscriptions) {
    const day = localDateOf(s.trialEndsAt, timeZone);
    const from = startOfLocalDate(addDays(day, -TRIAL_NOTICE_DAYS), timeZone);
    const until = startOfLocalDate(addDays(day, 1), timeZone);
    if (now < from || now >= until) continue;
    const left = daysBetween(today, day);
    out.push({
      dedupeKey: `subscription_trial:bill:${s.id}`,
      type: 'subscription_trial',
      title: s.name,
      body:
        left <= 0
          ? "Its free trial ends today. Cancel today if you don't want to pay for it."
          : `Its free trial ends ${left === 1 ? 'tomorrow' : `in ${left} days`}. Cancel before then if you don't want to pay for it.`,
      subjectType: 'bill',
      subjectId: s.id,
      audienceUserIds: tiedUsers(s.assignedUserId, s.createdById),
    });
  }
  return out;
}

export interface EventReminderLike {
  eventId: string;
  title: string;
  location?: string | null;
  start: Date;
  end: Date | null;
  allDay: boolean;
  /** Minutes before the start (all-day: before 9:00 on the day); null = none. */
  reminderMinutes: number | null;
  attendeeIds: string[];
  createdById: string | null;
  /**
   * Set on a date of a series changed on its own ("This event"): the series
   * it belongs to and the date it replaces. Its reminder keeps the key that
   * date had in the series, so the edit doesn't send the reminder again.
   */
  seriesId?: string | null;
  originalStart?: Date | null;
}

/**
 * The key of one date's reminder. A date changed on its own is a new row with
 * a new id; keyed on that, an edit made after the reminder went out counted
 * as a new reminder and alerted everyone a second time.
 */
export function eventReminderKey(o: EventReminderLike): string {
  const own = !!o.seriesId && !!o.originalStart;
  const id = own ? o.seriesId : o.eventId;
  const start = own ? o.originalStart! : o.start;
  return `event_reminder:event:${id}:${start.toISOString()}`;
}

/** All-day events remind counting back from this local time on their day. */
export const ALL_DAY_REMINDER_HOUR = 9;
/** A timed event without an end keeps its reminder this long after it starts. */
const NO_END_MS = 60 * 60 * 1000;

/**
 * When one date's reminder shows (`fireAt`) and when it's gone (`until`, once
 * that date's event is over): a timed event counts back from its start and
 * lasts until its end (or an hour); an all-day one counts back from 9:00 on
 * its day, household time, and lasts until its last day is over.
 */
export function eventReminderWindow(
  o: EventReminderLike,
  timeZone: string,
): { fireAt: Date; until: Date } | null {
  if (o.reminderMinutes === null) return null;
  const before = o.reminderMinutes * 60_000;
  if (!o.allDay) {
    return {
      fireAt: new Date(o.start.getTime() - before),
      until: o.end ?? new Date(o.start.getTime() + NO_END_MS),
    };
  }
  const day = localDateOf(o.start, timeZone);
  const lastDay = localDateOf(o.end ?? o.start, timeZone);
  // Whole days are counted back on the calendar, then 9:00 on that day:
  // subtracting 24-hour blocks came out at 8:00 or 10:00 across a daylight
  // saving change.
  const days = Math.floor(o.reminderMinutes / 1440);
  const rest = (o.reminderMinutes % 1440) * 60_000;
  return {
    fireAt: new Date(localTimeAt(addDays(day, -days), ALL_DAY_REMINDER_HOUR, 0, timeZone).getTime() - rest),
    until: startOfLocalDate(addDays(lastDay, 1), timeZone),
  };
}

/** "Today at 3:00 PM", "Tomorrow, all day", "Fri, Nov 6 at 9:30 AM". */
function eventWhen(o: EventReminderLike, now: Date, timeZone: string): string {
  const diff = daysBetween(localDateOf(now, timeZone), localDateOf(o.start, timeZone));
  const day =
    diff === 0
      ? 'Today'
      : diff === 1
        ? 'Tomorrow'
        : o.start.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', timeZone });
  if (o.allDay) return `${day}, all day`;
  const time = o.start.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZone });
  return `${day} at ${time}`;
}

/**
 * Events whose reminder time has come and that aren't over yet become an
 * `event_reminder` for their attendees and creator. One per date (the key has
 * the date's start), so each date of a repeating event reminds on its own.
 * The text is refreshed each sweep, so "Tomorrow" turns into "Today".
 */
export function buildEventReminders(
  occurrences: EventReminderLike[],
  now: Date,
  timeZone: string,
): ReminderCandidate[] {
  const out: ReminderCandidate[] = [];
  for (const o of occurrences) {
    const window = eventReminderWindow(o, timeZone);
    if (!window || now < window.fireAt || now >= window.until) continue;
    const where = o.location ? ` (${o.location})` : '';
    out.push({
      dedupeKey: eventReminderKey(o),
      type: 'event_reminder',
      title: o.title,
      body: `${eventWhen(o, now, timeZone)}${where}.`,
      subjectType: 'event',
      subjectId: o.eventId,
      audienceUserIds: tiedUsers(...o.attendeeIds, o.createdById),
    });
  }
  return out;
}

/** All reminder candidates for the given state. */
export function buildReminders(
  tasks: TaskLike[],
  items: InventoryLike[],
  bills: BillLike[],
  now: Date,
  windowDays = REORDER_WINDOW_DAYS,
  timeZone?: string,
): ReminderCandidate[] {
  return [
    ...buildOverdueReminders(tasks, now, timeZone),
    ...buildInventoryReminders(items, now, windowDays),
    ...buildBillReminders(bills, now, windowDays, timeZone),
  ];
}

/**
 * Candidates whose dedupeKey is not among the household's existing generated
 * notifications - i.e., the ones the upsert will *create* rather than refresh.
 * Only these trigger an email; refreshes stay silent.
 */
export function selectNewReminders(
  candidates: ReminderCandidate[],
  existingKeys: Iterable<string>,
): ReminderCandidate[] {
  const existing = new Set(existingKeys);
  return candidates.filter((c) => !existing.has(c.dedupeKey));
}

/**
 * What a reminder's ring is remembered under (AlertRing), so one that goes
 * away and comes back within a day stays quiet. Its own key, except: a task,
 * which names its due date ([ReminderCandidate.ring]), and stock, where an
 * item's "low" and "running out" reminders replace each other as its count
 * moves, and that swap is the same news about the same item.
 */
export function ringKey(c: Pick<ReminderCandidate, 'dedupeKey' | 'subjectType' | 'subjectId' | 'ring'>): string {
  if (c.ring) return c.ring;
  return c.subjectType === 'inventory_item' ? `stock:${c.subjectId}` : c.dedupeKey;
}

/** The page whose managers hear about each kind of subject. */
const SUBJECT_PAGE: Record<string, AccessPage> = {
  task: 'tasks',
  bill: 'bills',
  inventory_item: 'inventory',
};

/**
 * Adds each subject's managers - whoever the page-access grid lets edit
 * other people's entries on that page (head only for tasks; head, manager, and
 * member for bills and stock by default) - to the people tied to it.
 */
export function withManagers(
  candidates: ReminderCandidate[],
  managers: Partial<Record<AccessPage, string[]>>,
): ReminderCandidate[] {
  return candidates.map((c) => ({
    ...c,
    audienceUserIds: tiedUsers(
      ...c.audienceUserIds,
      ...(managers[SUBJECT_PAGE[c.subjectType]] ?? []),
    ),
  }));
}

/** The members who see [candidate]: its audience. Mirrors
 *  notificationService.visibleTo. */
export function reminderRecipients<M extends { id: string }>(
  candidate: ReminderCandidate,
  members: M[],
): M[] {
  return members.filter((m) => candidate.audienceUserIds.includes(m.id));
}

/** Minimal shape of the mail sender so tests can inject a stub. */
export type ReminderEmailSender = (args: {
  to: string;
  subject: string;
  text: string;
}) => Promise<void>;

// --- One run at a time per household -----------------------------------------
//
// Reminders are rebuilt by the 15-minute sweep (reminderSweep) and on reads
// (GET /api/notifications, the bell page). The bell polls every minute in
// every open tab, so without a limit several runs for one household overlapped:
// each read the "already sent" keys before the others wrote theirs, and the
// same new reminder was emailed and pushed more than once. So:
// - runs for one household never overlap: a run waits for the one going;
// - a read shares the run already going, and skips the rebuild altogether if
//   one started in the last READ_REFRESH_MS and nothing changed since (the
//   sweep still runs every 15 minutes regardless);
// - any change logged to the activity feed marks the household stale
//   (reminderRuns.markRemindersStale), so a reminder whose cause was just
//   fixed (a bill paid) leaves the bell on the next read, not a minute later.
// The state lives in reminderRuns.ts.

/** A read skips the rebuild when a run for the household started this recently. */
export const READ_REFRESH_MS = 60 * 1000;

const runs = reminderRuns;

/**
 * Rebuild the household's reminders now (see reconcileReminders). Always
 * runs, which the sweep relies on; when a run for the household is already
 * going, this one starts after it finishes, so two never overlap.
 */
export function generateReminders(
  householdId: string,
  send: ReminderEmailSender = sendEmail,
): Promise<void> {
  const previous = runs.inFlight.get(householdId);
  const run: Promise<void> = (previous ? previous.catch(() => undefined) : Promise.resolve())
    .then(() => {
      runs.lastStarted.set(householdId, Date.now());
      return reconcileReminders(householdId, send);
    })
    .catch((err: unknown) => {
      // A failed run doesn't count as fresh: the next read tries again.
      runs.lastStarted.delete(householdId);
      throw err;
    })
    .finally(() => {
      // Only the latest run clears the slot; one queued behind it keeps it.
      if (runs.inFlight.get(householdId) === run) runs.inFlight.delete(householdId);
    });
  runs.inFlight.set(householdId, run);
  runs.requestedAt.set(householdId, Date.now());
  return run;
}

/**
 * Rebuild the household's reminders for a read (the bell, the notifications
 * page): shares a run already going, skips one that started under
 * READ_REFRESH_MS ago, and otherwise runs as generateReminders does.
 */
export function refreshRemindersForRead(
  householdId: string,
  send: ReminderEmailSender = sendEmail,
): Promise<void> {
  const staleAt = runs.staleAt.get(householdId) ?? Number.NEGATIVE_INFINITY;
  const going = runs.inFlight.get(householdId);
  if (going) {
    // Shared only when it was asked for after the last change; otherwise it
    // was built from the old state, so a new run is queued behind it.
    if ((runs.requestedAt.get(householdId) ?? Number.NEGATIVE_INFINITY) > staleAt) return going;
    return generateReminders(householdId, send);
  }
  const last = runs.lastStarted.get(householdId);
  if (last !== undefined && last > staleAt + STALE_GRACE_MS && Date.now() - last < READ_REFRESH_MS) {
    return Promise.resolve();
  }
  return generateReminders(householdId, send);
}

/**
 * Reconcile the household's generated notifications with current state:
 * upsert a notification for each candidate (idempotent via the
 * `(householdId, dedupeKey)` unique index) and delete any previously generated
 * notification whose condition no longer holds. Manually created "system"
 * notifications are never touched.
 *
 * Newly created notifications (not refreshes of an existing dedupeKey) are also
 * emailed to every household member as a best-effort side effect. The rows stay
 * channel `in_app` - they remain the source of truth; email failures are logged
 * and never break generation. `send` is injectable for tests.
 */
async function reconcileReminders(
  householdId: string,
  send: ReminderEmailSender,
): Promise<void> {
  const now = new Date();
  const horizon = new Date(now.getTime() + REORDER_WINDOW_DAYS * 86_400_000);
  // A feature the server admin turned off has no reminders; its old rows are
  // cleared below like any other condition that no longer holds.
  const features = await getHouseholdFeatures(householdId);
  const none = Promise.resolve([]);

  const [tasks, items, bills, trials] = await Promise.all([
    !features.includes('tasks') ? none : prisma.task.findMany({
      where: {
        householdId,
        status: { in: ACTIVE_STATUSES },
        dueDate: dateBefore(now),
      },
      select: {
        id: true,
        title: true,
        dueDate: true,
        dueAllDay: true,
        status: true,
        assigneeId: true,
        createdById: true,
      },
    }),
    !features.includes('inventory') ? none : prisma.inventoryItem.findMany({
      where: {
        householdId,
        OR: [{ isLow: true }, { predictedDepletionAt: dateOnOrBefore(horizon) }],
      },
      select: {
        id: true,
        name: true,
        unit: true,
        quantity: true,
        isLow: true,
        predictedDepletionAt: true,
        createdById: true,
      },
    }),
    !features.includes('bills') ? none : prisma.bill.findMany({
      where: {
        householdId,
        status: 'unpaid',
        dueDate: dateOnOrBefore(horizon),
      },
      select: {
        id: true,
        name: true,
        dueDate: true,
        status: true,
        assignedUserId: true,
        createdById: true,
      },
    }),
    // Trials ending from yesterday (still today somewhere) to the notice ahead.
    !features.includes('bills') ? none : prisma.bill.findMany({
      where: {
        householdId,
        kind: 'subscription',
        trialEndsAt: {
          gte: new Date(now.getTime() - EVENT_LOOKBACK_MS),
          lte: new Date(now.getTime() + (TRIAL_NOTICE_DAYS + 1) * 86_400_000),
        },
      },
      select: {
        id: true,
        name: true,
        trialEndsAt: true,
        assignedUserId: true,
        createdById: true,
      },
    }),
  ]);

  const [taskManagers, billManagers, stockManagers, settings, occurrences] = await Promise.all([
    membersWithAccess(householdId, 'tasks', 'editOthers'),
    membersWithAccess(householdId, 'bills', 'editOthers'),
    membersWithAccess(householdId, 'inventory', 'editOthers'),
    getPointsSettings(householdId),
    // Dates that started up to a day ago (still on) or start within a week
    // and a bit (the earliest reminder is a week ahead of 9:00 on the day).
    !features.includes('calendar')
      ? Promise.resolve([])
      : listOccurrences(
          householdId,
          new Date(now.getTime() - EVENT_LOOKBACK_MS),
          new Date(now.getTime() + EVENT_LOOKAHEAD_MS),
        ),
  ]);
  const events: EventReminderLike[] = occurrences
    .filter((o) => o.reminderMinutes !== null)
    .map((o) => ({
      eventId: o.eventId,
      title: o.title,
      location: o.location,
      start: new Date(o.start),
      end: o.end ? new Date(o.end) : null,
      allDay: o.allDay,
      reminderMinutes: o.reminderMinutes,
      attendeeIds: o.attendees.map((a) => a.id),
      createdById: o.createdById,
      seriesId: o.seriesId,
      originalStart: o.originalStart ? new Date(o.originalStart) : null,
    }));
  const candidates = [
    ...withManagers([
      ...buildReminders(tasks, items, bills, now, REORDER_WINDOW_DAYS, settings.timezone),
      ...buildTrialReminders(
        trials.map((t) => ({ ...t, trialEndsAt: t.trialEndsAt! })),
        now,
        settings.timezone,
      ),
    ], {
      tasks: taskManagers,
      bills: billManagers,
      inventory: stockManagers,
    }),
    // Only the people on the event: no managers added.
    ...buildEventReminders(events, now, settings.timezone),
  ];

  // This runs inside reads (GET /api/notifications, the bell page), and its
  // rows are best effort: a write conflict with another transaction writing
  // notifications at the same moment (a Take back putting a task's "your
  // turn" row back, another reminder run) is tried once more, then left to
  // the next run instead of failing the read.
  let created: ReminderCandidate[] = [];
  for (let attempt = 1; ; attempt++) {
    try {
      created = await writeReminders(householdId, candidates, now);
      break;
    } catch (err) {
      if (!isWriteConflict(err)) throw err;
      if (attempt === 2) {
        console.warn(`[reminders] household ${householdId}: lost a write race twice; the next run catches up`);
        return;
      }
    }
  }

  // Wake the phones of whoever can see a new row so the app alerts now rather
  // than on its next hourly check. Only for new rows that ring: refreshes are
  // silent there too, and so is one that came back within a day of ringing.
  if (created.length > 0) {
    pushSync(householdId, { userIds: created.flatMap((c) => c.audienceUserIds) }, 'reminder');
  }

  // Best-effort email for the newly created notifications, after the rows are
  // committed. Each goes to the members who see it in the bell (its
  // audience). Any failure is logged and swallowed - email must never break
  // reminder generation.
  if (created.length > 0) {
    try {
      const members = await prisma.user.findMany({
        where: { householdId },
        select: { id: true, email: true },
      });
      const mailed = new Set<string>();
      await Promise.all(
        created.flatMap((c) => {
          const { subject, text } = buildReminderEmail(c);
          // Members added without an email (usually children) have a stand-in
          // address nobody reads: they get the bell and the phone, not mail.
          const mailable = reminderRecipients(c, members).filter((m) => !isPlaceholderEmail(m.email));
          return mailable.map((m) =>
            send({ to: m.email, subject, text })
              .then(() => void mailed.add(c.dedupeKey))
              .catch((err) => {
                console.warn(
                  `[reminders] failed to email ${m.email} for ${c.dedupeKey}:`,
                  err,
                );
              }),
          );
        }),
      );
      // An email that went out reached someone: the ring counts from now.
      await markDelivered(
        householdId,
        created.filter((c) => mailed.has(c.dedupeKey)).map((c) => ({ dedupeKey: c.dedupeKey, ringKey: ringKey(c) })),
        new Date(),
      );
    } catch (err) {
      console.warn('[reminders] failed to send reminder emails:', err);
    }
  }
}

/**
 * Write the household's generated rows to match [candidates] in one
 * transaction (see generateReminders), and return the ones that ring: a
 * new row whose reminder already rang in the last day (it went away and came
 * back) is written quiet and left out, so it's in the bell without a push,
 * a phone alert or an email. If it's still there once that day is up, it
 * rings then.
 */
async function writeReminders(
  householdId: string,
  candidates: ReminderCandidate[],
  now: Date,
): Promise<ReminderCandidate[]> {
  const keep = candidates.map((c) => c.dedupeKey);

  // Snapshot existing generated keys so we can tell created from refreshed:
  // upsert alone doesn't report which branch it took. Read just before the
  // transaction - a concurrent run could at worst duplicate a best-effort email.
  const existing = await prisma.notification.findMany({
    where: {
      householdId,
      type: { in: MANAGED_TYPES },
      dedupeKey: { not: null },
    },
    select: { dedupeKey: true, quiet: true },
  });
  const created = selectNewReminders(
    candidates,
    existing.map((n) => n.dedupeKey!),
  );
  // Rows that came back quietly and are still there: once a day has passed
  // since their ring they ring again, so "quiet" never means "never".
  const hushed = new Set(existing.filter((n) => n.quiet === true).map((n) => n.dedupeKey!));
  const waiting = candidates.filter((c) => hushed.has(c.dedupeKey));
  const rang = await recentlyRang(householdId, [...created, ...waiting].map(ringKey), RERING_GAP_MS, now);
  const ringing = [...created, ...waiting].filter((c) => !rang.has(ringKey(c)));
  const quiet = new Set(created.filter((c) => rang.has(ringKey(c))).map((c) => c.dedupeKey));
  const late = new Set(waiting.filter((c) => !rang.has(ringKey(c))).map((c) => c.dedupeKey));

  await prisma.$transaction(async (tx) => {
    for (const c of candidates) {
      await tx.notification.upsert({
        where: { householdId_dedupeKey: { householdId, dedupeKey: c.dedupeKey } },
        // Refresh the human-readable fields if state changed; leave the read
        // state (readByUserIds) alone so a notification someone dismissed
        // doesn't come back for them while it persists. The audience follows
        // reassignment and grid changes. The subject follows too: a date of
        // a series changed on its own keeps its key but is a new event row.
        update: {
          title: c.title,
          body: c.body,
          type: c.type,
          subjectId: c.subjectId,
          audienceUserIds: c.audienceUserIds,
          ringKey: ringKey(c),
          ...(late.has(c.dedupeKey) ? { quiet: false } : {}),
        },
        create: {
          householdId,
          type: c.type,
          title: c.title,
          body: c.body,
          channel: 'in_app',
          subjectType: c.subjectType,
          subjectId: c.subjectId,
          dedupeKey: c.dedupeKey,
          audienceUserIds: c.audienceUserIds,
          // Write the field explicitly so unread rows match `readAt: null`
          // (Mongo leaves an omitted optional field unset; see notificationService).
          readAt: null,
          quiet: quiet.has(c.dedupeKey),
          // Its ring is remembered once it reaches someone (markDelivered).
          ringKey: ringKey(c),
          deliveredAt: null,
        },
      });
    }

    // Drop generated notifications whose underlying condition cleared.
    await tx.notification.deleteMany({
      where: {
        householdId,
        type: { in: MANAGED_TYPES },
        dedupeKey: { notIn: keep },
      },
    });
  });
  return ringing;
}
