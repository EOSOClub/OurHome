import { prisma } from '@/server/db/prisma';
import { generateReminders } from '@/server/services/reminderService';
import { resetDueSubtasks, rollTaskCycles } from '@/server/services/taskService';
import { deleteExpiredPhotos, settleOrphanedSubmissions } from '@/server/services/taskSubmissionService';
import { runPaperlessSync } from '@/server/services/paperlessSync';
import { runInboxSync } from '@/server/inbox/sync';
import { announceAppRelease } from '@/server/services/appReleaseService';
import { isFeatureEnabled } from '@/server/services/serverAdminService';
import { refreshPhoneAlerts } from '@/server/services/phoneStatusService';
import { forgetStaleDevices } from '@/server/services/pushService';
import { forgetOldRings } from '@/server/services/alertRingService';

// One reminder sweep over every household. Runs every 15 minutes inside the
// production server (startReminderSchedule, from src/instrumentation.ts) and on
// demand via POST /api/cron/reminders.
export async function runReminderSweep(): Promise<{ households: number }> {
  // Import new bills from Paperless first, so this sweep's bill-due reminders
  // already include them. Off unless configured; a Paperless problem is
  // logged (and shown in Settings) but never stops the reminders.
  await runPaperlessSync().catch((err) => {
    console.warn('[paperless] import failed; retrying next sweep:', err instanceof Error ? err.message : err);
  });
  // The same for bills from OurHomeInbox, the email bill reader.
  await runInboxSync().catch((err) => {
    console.warn('[inbox] import failed; retrying next sweep:', err instanceof Error ? err.message : err);
  });

  // A new Android app build (from the deployment) → tell everyone, once per version.
  await announceAppRelease().catch((err) => {
    console.warn('[app] announcing the new app failed; retrying next sweep:', err instanceof Error ? err.message : err);
  });

  // Phones that stopped re-registering their push token (the app does daily).
  await forgetStaleDevices().catch((err) => {
    console.warn('[push] forgetting stale devices failed; retrying next sweep:', err instanceof Error ? err.message : err);
  });

  // The memory of what rang is only needed for a day (alertRingService).
  await forgetOldRings().catch((err) => {
    console.warn('[reminders] forgetting old rings failed; retrying next sweep:', err instanceof Error ? err.message : err);
  });

  // Turned-off households are left alone (no rollovers, reminders or email).
  const households = (await prisma.household.findMany({ select: { id: true, disabledAt: true } })).filter(
    (h) => !h.disabledAt,
  );
  for (const { id } of households) {
    // Roll finished task cycles over (missed ones are recorded and their queued
    // points dropped), then flip recurring checklist items back, so this
    // sweep's reminders see the current state. Each step stands alone: one
    // household's (or one step's) failure is logged and the sweep goes on.
    // With Tasks turned off (server admin) the tasks are left as they are.
    const tasksOn = await isFeatureEnabled(id, 'tasks').catch(() => true);
    for (const [step, run] of [
      ...(tasksOn
        ? ([
            ['task cycles', () => rollTaskCycles(id)],
            ['step resets', () => resetDueSubtasks(id)],
            // Task checks nobody can decide any more, and photos kept long enough.
            ['task checks', () => settleOrphanedSubmissions(id)],
            ['check photos', () => deleteExpiredPhotos(id)],
          ] as const)
        : []),
      ['reminders', () => generateReminders(id)],
      // Supervised children's phones gone quiet, or location or Usage access
      // turned off while needed.
      ['phone alerts', () => refreshPhoneAlerts(id)],
    ] as const) {
      try {
        await run();
      } catch (err) {
        console.error(`[reminders] ${step} failed for household ${id}; continuing`, err);
      }
    }
  }
  return { households: households.length };
}

const INTERVAL_MS = 15 * 60 * 1000;
// Give the server a minute to finish booting (and Mongo to be reachable)
// before the first sweep.
const FIRST_RUN_DELAY_MS = 60 * 1000;

// Survives module re-evaluation, so register() running twice can't start a
// second timer.
const scheduleState = globalThis as typeof globalThis & { __reminderSchedule?: boolean };

export function startReminderSchedule(): void {
  if (scheduleState.__reminderSchedule) return;
  scheduleState.__reminderSchedule = true;

  let running = false;
  const tick = async () => {
    // A slow sweep must not overlap the next one.
    if (running) return;
    running = true;
    try {
      const { households } = await runReminderSweep();
      console.log(`[reminders] sweep done (${households} households)`);
    } catch (err) {
      // Same as the old cron container: log and retry on the next interval.
      console.error('[reminders] sweep failed; retrying next interval', err);
    } finally {
      running = false;
    }
  };

  console.log('[reminders] in-app sweep scheduled every 15 minutes');
  setTimeout(() => {
    void tick();
    setInterval(() => void tick(), INTERVAL_MS);
  }, FIRST_RUN_DELAY_MS);
}
