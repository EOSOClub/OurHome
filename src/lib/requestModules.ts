// Request modules: the kinds of request a household can make (media,
// maintenance, ...). Each is built in here - its form and its workflow - and the
// Head of House turns it on and configures it in Settings → Request types.
// Households can't invent their own kinds: a fixed list keeps every request
// checkable on the server and drawable by the Android app.
//
// Two workflows so far:
//   approve: whoever handles the module (chosen people, or by default everyone
//            with the Requests "Approve" switch) marks it done in one step, or
//            declines it where the module allows that. Where the head chose
//            `bySupervisors`, a request from someone with supervisors (People
//            you look after) goes to those supervisors instead.
//   assign: the requester asks one person, who accepts it (with a done-by
//           date unless the head made that optional) and later marks it done,
//           or declines it where the module allows that.
//
// Stored as JSON text in Household.requestModules. null, a missing module or a
// missing field means its default, so a household that never opened the card
// (or a module added later) works the way requests always did.
//
// Pauses: the head can pause new requests of one kind (Movies, TV shows, or a
// whole other module) for a while, with a message, e.g. "Storage is full".
// "warn" shows the message on the form and still takes the request; "closed"
// shows it and takes nothing. An optional last day lifts it by itself. Media
// problem reports are never paused, and requests already made are untouched.
//
// Pure: shared by the server (services, routes) and the client (forms, card).

import { z } from 'zod';
import { recordId } from '@/lib/validation/ids';
import { dateKey, formatDate } from '@/lib/format';
import {
  MEDIA_TYPES,
  MEDIA_TYPE_LABELS,
  MEDIA_TYPE_SECTION_LABELS,
  REQUEST_CATEGORIES,
  REQUEST_CATEGORY_LABELS,
  USER_ROLES,
  type MediaType,
  type RequestCategory,
  type UserRole,
} from '@/lib/enums';

export type RequestWorkflow = 'approve' | 'assign';

export const REQUEST_MODULE_WORKFLOWS: Record<RequestCategory, RequestWorkflow> = {
  media: 'approve',
  maintenance: 'assign',
  purchase: 'approve',
  permission: 'approve',
};

/** What each module is for, under its name on the Settings card. */
export const REQUEST_MODULE_DESCRIPTIONS: Record<RequestCategory, string> = {
  media: 'Movies and TV shows to get. Whoever approves them marks each one added.',
  maintenance:
    'Something to fix or do around the house. The person asked accepts it, then marks it done.',
  purchase:
    'Something someone would like bought. Whoever decides says yes or no, and can put it on a shopping list.',
  permission:
    'Asking to do something, like a sleepover or a new app. Whoever decides says yes or no.',
};

/** Modules that are always yes or no: declining is built in, not a switch. */
export const DECISION_MODULES: readonly RequestCategory[] = ['purchase', 'permission'];

export const REQUEST_MODULE_LIMITS = { label: 40, note: 300, pauseMessage: 300 } as const;

/** What can be paused: each kind of media on its own, every other module whole. */
export const PAUSE_TARGETS = ['movie', 'tv', 'maintenance', 'purchase', 'permission'] as const;
export type PauseTarget = (typeof PAUSE_TARGETS)[number];

/** warn: the message shows and the request still goes in. closed: nothing goes in. */
export const PAUSE_MODES = ['warn', 'closed'] as const;
export type PauseMode = (typeof PAUSE_MODES)[number];

/** The pause targets inside each module, in the order the card shows them. */
export const MODULE_PAUSE_TARGETS: Record<RequestCategory, readonly PauseTarget[]> = {
  media: MEDIA_TYPES,
  maintenance: ['maintenance'],
  purchase: ['purchase'],
  permission: ['permission'],
};

export interface RequestPause {
  mode: PauseMode;
  /** Why, shown to whoever picks this kind. */
  message: string;
  /** The last day it applies ("YYYY-MM-DD", household zone); null = until the head lifts it. */
  until: string | null;
}

/** One pause per target; null = open. */
export type RequestPauses = Record<PauseTarget, RequestPause | null>;

/** Every module has these. */
export interface CommonModuleSettings {
  enabled: boolean;
  /** The name shown on the Requests page; null = the built-in name. */
  label: string | null;
  /** Shown on the form once this kind is picked; null = nothing. */
  note: string | null;
  /** Roles that may ask (on top of the Requests "Add" switch). */
  askRoles: UserRole[];
}

/** Modules on the approval workflow. */
export interface ApproveModuleSettings {
  /** The people who handle it; empty = everyone with the Requests "Approve" switch. */
  handlerIds: string[];
  /** Whether those people may decline, with an optional reason. */
  allowDecline: boolean;
  /**
   * A request from someone with supervisors goes to their supervisors
   * instead; everyone else's to the people above. Media doesn't offer it.
   */
  bySupervisors: boolean;
}

export interface MediaModuleSettings extends CommonModuleSettings, ApproveModuleSettings {
  mediaTypes: MediaType[];
}

/** Purchase and Permission: yes or no, so `allowDecline` is always true. */
export type DecisionModuleSettings = CommonModuleSettings & ApproveModuleSettings;

export interface MaintenanceModuleSettings extends CommonModuleSettings {
  /** Who may be asked; empty = anyone in the household. */
  assigneeIds: string[];
  /** Picked for the requester to start with; null = nobody. */
  defaultAssigneeId: string | null;
  /** Accepting needs a done-by date (the deadline). Off: the date is optional. */
  requireDueDate: boolean;
  /** Whether the person asked may decline (before or after accepting), with an optional reason. */
  allowDecline: boolean;
}

export interface RequestModuleSettings {
  media: MediaModuleSettings;
  maintenance: MaintenanceModuleSettings;
  purchase: DecisionModuleSettings;
  permission: DecisionModuleSettings;
  /** Kept beside the modules, not in them, so a save without it keeps what's stored. */
  pauses: RequestPauses;
}

const COMMON_DEFAULTS: CommonModuleSettings = {
  enabled: true,
  label: null,
  note: null,
  askRoles: [...USER_ROLES],
};

// Purchase and Permission came later, so they start off: a household sees
// nothing new until the head turns them on.
const DECISION_DEFAULTS: DecisionModuleSettings = {
  ...COMMON_DEFAULTS,
  enabled: false,
  handlerIds: [],
  allowDecline: true,
  bySupervisors: true,
};

export const DEFAULT_REQUEST_MODULES: RequestModuleSettings = {
  media: {
    ...COMMON_DEFAULTS,
    handlerIds: [],
    allowDecline: false,
    bySupervisors: false,
    mediaTypes: [...MEDIA_TYPES],
  },
  maintenance: {
    ...COMMON_DEFAULTS,
    assigneeIds: [],
    defaultAssigneeId: null,
    requireDueDate: true,
    allowDecline: false,
  },
  purchase: DECISION_DEFAULTS,
  permission: { ...DECISION_DEFAULTS, askRoles: ['teen', 'child'] },
  pauses: { movie: null, tv: null, maintenance: null, purchase: null, permission: null },
};

// --- Validation ---------------------------------------------------------------

/** Blank → null, so "no custom name" and "no note" are stored the same way. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((s) => (s ? s : null));

const ids = z.array(recordId).max(100).transform((list) => [...new Set(list)]);

const commonSchema = z.object({
  enabled: z.boolean(),
  label: optionalText(REQUEST_MODULE_LIMITS.label),
  note: optionalText(REQUEST_MODULE_LIMITS.note),
  askRoles: z
    .array(z.enum(USER_ROLES))
    .transform((list) => USER_ROLES.filter((r) => list.includes(r))),
});

const approveSchema = z.object({
  handlerIds: ids,
  allowDecline: z.boolean(),
  // App builds from before Purchase and Permission don't send it.
  bySupervisors: z.boolean().default(false),
});

export const mediaModuleSchema = commonSchema.extend(approveSchema.shape).extend({
  // Not offered for media.
  bySupervisors: z.literal(false).default(false),
  mediaTypes: z
    .array(z.enum(MEDIA_TYPES))
    .min(1, 'Offer at least one kind of media, or turn Media off.')
    .transform((list) => MEDIA_TYPES.filter((t) => list.includes(t))),
});

export const maintenanceModuleSchema = commonSchema
  .extend({
    assigneeIds: ids,
    defaultAssigneeId: recordId.nullable(),
    requireDueDate: z.boolean(),
    allowDecline: z.boolean(),
  })
  .superRefine((m, ctx) => {
    if (m.defaultAssigneeId && m.assigneeIds.length > 0 && !m.assigneeIds.includes(m.defaultAssigneeId)) {
      ctx.addIssue({
        code: 'custom',
        message: 'The default person must be one of the people who can be asked.',
        path: ['defaultAssigneeId'],
      });
    }
  });

export const decisionModuleSchema = commonSchema.extend(approveSchema.shape).extend({
  allowDecline: z.literal(true),
});

export const requestPauseSchema = z.object({
  mode: z.enum(PAUSE_MODES),
  message: z
    .string()
    .trim()
    .min(1, 'Say why, so people know.')
    .max(REQUEST_MODULE_LIMITS.pauseMessage),
  until: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date, or leave it empty.')
    // A real day: "2026-02-30" passes the pattern but no calendar.
    .refine((s) => {
      const d = new Date(`${s}T00:00:00Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
    }, 'Pick a date, or leave it empty.')
    .nullable(),
});

const pauseField = requestPauseSchema.nullable().default(null);

export const requestPausesSchema = z.object({
  movie: pauseField,
  tv: pauseField,
  maintenance: pauseField,
  purchase: pauseField,
  permission: pauseField,
});

/**
 * What the Settings card sends: every module, every field. App builds from
 * before Purchase and Permission send only media and maintenance, and builds
 * from before pauses send none; the service keeps the stored settings of
 * whatever isn't sent.
 */
export const requestModulesSchema = z.object({
  media: mediaModuleSchema,
  maintenance: maintenanceModuleSchema,
  purchase: decisionModuleSchema.optional(),
  permission: decisionModuleSchema.optional(),
  pauses: requestPausesSchema.nullish(),
});

export type RequestModulesInput = z.infer<typeof requestModulesSchema>;

/**
 * One module's stored settings over its defaults. All of it when it's valid;
 * otherwise field by field, so one field that's no longer valid falls back to
 * its default without losing the rest.
 */
function readModule<T extends object>(defaults: T, saved: unknown, schema: z.ZodType<T>): T {
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return defaults;
  const known = Object.fromEntries(Object.entries(saved).filter(([key]) => key in defaults));
  const whole = schema.safeParse({ ...defaults, ...known });
  if (whole.success) return whole.data;
  let merged: T = defaults;
  for (const [key, value] of Object.entries(known)) {
    const candidate = schema.safeParse({ ...merged, [key]: value });
    if (candidate.success) merged = candidate.data;
  }
  return merged;
}

/** Stored pauses, one by one: one that's no longer valid is open, the rest stay. */
function readPauses(saved: unknown): RequestPauses {
  const pauses = { ...DEFAULT_REQUEST_MODULES.pauses };
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return pauses;
  for (const target of PAUSE_TARGETS) {
    const parsed = requestPauseSchema.safeParse((saved as Record<string, unknown>)[target]);
    if (parsed.success) pauses[target] = parsed.data;
  }
  return pauses;
}

/** The stored JSON text → every module's settings (null or unreadable: defaults). */
export function parseRequestModules(raw: string | null | undefined): RequestModuleSettings {
  let stored: Record<string, unknown> = {};
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stored = parsed as Record<string, unknown>;
    } catch {
      // Unreadable: all defaults.
    }
  }
  return {
    media: readModule(DEFAULT_REQUEST_MODULES.media, stored.media, mediaModuleSchema),
    maintenance: readModule(DEFAULT_REQUEST_MODULES.maintenance, stored.maintenance, maintenanceModuleSchema),
    purchase: readModule(DEFAULT_REQUEST_MODULES.purchase, stored.purchase, decisionModuleSchema),
    permission: readModule(DEFAULT_REQUEST_MODULES.permission, stored.permission, decisionModuleSchema),
    pauses: readPauses(stored.pauses),
  };
}

// --- Rules ------------------------------------------------------------------

export function moduleLabel(settings: RequestModuleSettings, id: RequestCategory): string {
  return settings[id].label ?? REQUEST_CATEGORY_LABELS[id];
}

export function enabledModules(settings: RequestModuleSettings): RequestCategory[] {
  return REQUEST_CATEGORIES.filter((id) => settings[id].enabled);
}

export function isRequestCategory(value: string): value is RequestCategory {
  return (REQUEST_CATEGORIES as readonly string[]).includes(value);
}

/** A module's approve-workflow settings (who handles it, declining), or null on another workflow. */
export function approveSettings(settings: RequestModuleSettings, id: RequestCategory): ApproveModuleSettings | null {
  return REQUEST_MODULE_WORKFLOWS[id] === 'approve' ? (settings[id] as unknown as ApproveModuleSettings) : null;
}

/** The module's role list allows this role to ask. */
export function roleMayAsk(settings: CommonModuleSettings, role: string): boolean {
  return (settings.askRoles as readonly string[]).includes(role);
}

/**
 * Whether `userId` handles an approve-workflow module: one of its chosen
 * people, or - when none are chosen, or none of them is still in the household
 * - anyone with the Requests "Approve" switch (`approveSwitch`).
 */
export function handlesApproval(
  settings: ApproveModuleSettings,
  userId: string,
  approveSwitch: boolean,
  memberIds: ReadonlySet<string>,
): boolean {
  const chosen = settings.handlerIds.filter((id) => memberIds.has(id));
  return chosen.length > 0 ? chosen.includes(userId) : approveSwitch;
}

/**
 * Whether `userId` decides one approve-workflow request: with `bySupervisors`,
 * a requester who has supervisors (`requesterSupervisorIds`, still in the
 * household) is decided by those supervisors only; anyone else's request by
 * handlesApproval's people.
 */
export function decidesRequest(
  settings: ApproveModuleSettings,
  userId: string,
  approveSwitch: boolean,
  memberIds: ReadonlySet<string>,
  requesterSupervisorIds: readonly string[],
): boolean {
  if (settings.bySupervisors) {
    const supervisors = requesterSupervisorIds.filter((id) => memberIds.has(id));
    if (supervisors.length > 0) return supervisors.includes(userId);
  }
  return handlesApproval(settings, userId, approveSwitch, memberIds);
}

/**
 * The same decision from a member's module view, as the Requests page and the
 * Android app make it for each request on the page.
 */
export function viewDecides(
  view: Pick<RequestModuleView, 'handles' | 'bySupervisors' | 'supervisedIds' | 'supervisingIds'>,
  requesterId: string,
): boolean {
  if (view.bySupervisors && view.supervisedIds.includes(requesterId)) return view.supervisingIds.includes(requesterId);
  return view.handles;
}

/**
 * The people a maintenance request may go to: the chosen ones still in the
 * household (everyone when none are). The requester among them when they're
 * one of those people: whoever may be asked may take on their own request
 * (owner, 2026-11-08).
 */
export function assigneeChoices(settings: MaintenanceModuleSettings, memberIds: readonly string[]): string[] {
  const chosen = settings.assigneeIds.filter((id) => memberIds.includes(id));
  return chosen.length > 0 ? chosen : [...memberIds];
}

// --- Pauses -----------------------------------------------------------------

/**
 * What a request would be paused under: its kind of media for a new movie or
 * show, its module otherwise. A media problem report is never paused (null).
 */
export function pauseTarget(r: {
  category: string;
  mediaType?: string | null;
  issue?: boolean | null;
}): PauseTarget | null {
  if (r.category === 'media') {
    if (r.issue) return null;
    return (MEDIA_TYPES as readonly string[]).includes(r.mediaType ?? '') ? (r.mediaType as MediaType) : null;
  }
  return (PAUSE_TARGETS as readonly string[]).includes(r.category) ? (r.category as PauseTarget) : null;
}

/** Whether a pause applies on `today` ("YYYY-MM-DD", household zone): it has no last day, or that day hasn't passed. */
export function pauseApplies(pause: RequestPause | null, today: string): pause is RequestPause {
  return pause !== null && (pause.until === null || today <= pause.until);
}

/** The pause on a target that applies today, or null. */
export function activePause(settings: RequestModuleSettings, target: PauseTarget | null, today: string): RequestPause | null {
  if (!target) return null;
  const pause = settings.pauses[target];
  return pauseApplies(pause, today) ? pause : null;
}

/** "Movie", "TV show", or the module's name: for "… requests are closed". */
export function pauseTargetLabel(settings: RequestModuleSettings, target: PauseTarget): string {
  return target === 'movie' || target === 'tv' ? MEDIA_TYPE_LABELS[target] : moduleLabel(settings, target);
}

/** "Movies", "TV shows", or the module's name: headings on the Settings card. */
export function pauseTargetHeading(settings: RequestModuleSettings, target: PauseTarget): string {
  return target === 'movie' || target === 'tv' ? MEDIA_TYPE_SECTION_LABELS[target] : moduleLabel(settings, target);
}

/** What the server says when it refuses a request because its kind is closed. */
export function closedMessage(settings: RequestModuleSettings, target: PauseTarget, pause: RequestPause): string {
  return `${pauseTargetLabel(settings, target)} requests are closed for now: ${pause.message}`;
}

/** A last day for people to read, e.g. "Dec 10, 2026". */
export function formatPauseUntil(until: string): string {
  return formatDate(`${until}T12:00:00Z`, 'UTC');
}

/**
 * One module as a member sees it: what the form offers them and what they
 * handle. The Requests page and the Android app draw from this
 * (GET /api/requests/modules). Only modules that are on are sent.
 */
export interface RequestModuleView {
  id: RequestCategory;
  workflow: RequestWorkflow;
  label: string;
  note: string | null;
  /** May ask: the Requests "Add" switch and the module's roles. */
  canAsk: boolean;
  /**
   * Approve workflow: marks these done (and declines, where allowed). With
   * `bySupervisors`, only the requests of people without supervisors; use
   * viewDecides for one request.
   */
  handles: boolean;
  /** Approve workflow: a request from someone with supervisors goes to them. */
  bySupervisors: boolean;
  /** With bySupervisors: the members who have supervisors. Empty otherwise. */
  supervisedIds: string[];
  /** With bySupervisors: those of them this member supervises. Empty otherwise. */
  supervisingIds: string[];
  /**
   * Purchase: the shopping lists this member may put an approved purchase on
   * (empty when they can't add to shopping). Empty for other modules.
   */
  shoppingLists: { id: string; name: string }[];
  /** Whoever handles one may decline it: approve workflow, the handlers; assign workflow, the person asked. */
  allowDecline: boolean;
  /** Media: the kinds offered. Empty for other modules. */
  mediaTypes: MediaType[];
  /** Assign workflow: who this member may ask. Empty for other modules. */
  assigneeIds: string[];
  /** Assign workflow: picked to start with, when it's one of assigneeIds. */
  defaultAssigneeId: string | null;
  /** Assign workflow: accepting needs a done-by date. */
  requireDueDate: boolean;
  /**
   * The pauses on this module that apply today: media's per kind (offered
   * kinds only), any other module's on itself. Empty when it's open.
   */
  pauses: RequestPauseView[];
}

export interface RequestPauseView extends RequestPause {
  target: PauseTarget;
}

/**
 * `supervisors`: each supervised member's supervisors (for bySupervisors).
 * `shoppingLists`: the lists the viewer may add to (Purchase), empty when they
 * can't add to shopping.
 * `today`: "YYYY-MM-DD" in the household's zone, for pauses with a last day
 * (default: today where this runs).
 */
export function moduleViews(
  settings: RequestModuleSettings,
  viewer: { id: string; role: string },
  access: { create: boolean; approve: boolean },
  memberIds: readonly string[],
  extra: {
    supervisors?: ReadonlyMap<string, readonly string[]>;
    shoppingLists?: { id: string; name: string }[];
    today?: string;
  } = {},
): RequestModuleView[] {
  const members = new Set(memberIds);
  const today = extra.today ?? dateKey(new Date());
  const pausesOf = (id: RequestCategory): RequestPauseView[] =>
    MODULE_PAUSE_TARGETS[id]
      .filter((t) => id !== 'media' || (settings.media.mediaTypes as readonly string[]).includes(t))
      .flatMap((target) => {
        const pause = activePause(settings, target, today);
        return pause ? [{ target, ...pause }] : [];
      });
  // Members with at least one supervisor still here, and which of them the viewer supervises.
  const supervisedIds: string[] = [];
  const supervisingIds: string[] = [];
  for (const [kid, sups] of extra.supervisors ?? []) {
    if (!members.has(kid)) continue;
    const here = sups.filter((s) => members.has(s));
    if (here.length === 0) continue;
    supervisedIds.push(kid);
    if (here.includes(viewer.id)) supervisingIds.push(kid);
  }
  const none = {
    bySupervisors: false,
    supervisedIds: [],
    supervisingIds: [],
    shoppingLists: [],
    mediaTypes: [],
    assigneeIds: [],
    defaultAssigneeId: null,
    requireDueDate: false,
  };
  return enabledModules(settings).map((id): RequestModuleView => {
    const common = {
      ...none,
      id,
      workflow: REQUEST_MODULE_WORKFLOWS[id],
      label: moduleLabel(settings, id),
      note: settings[id].note,
      canAsk: access.create && roleMayAsk(settings[id], viewer.role),
      pauses: pausesOf(id),
    };
    if (id === 'maintenance') {
      const m = settings.maintenance;
      const choices = assigneeChoices(m, memberIds);
      return {
        ...common,
        handles: false,
        allowDecline: m.allowDecline,
        assigneeIds: choices,
        // Taking it on yourself is a choice: your own form never starts on you.
        defaultAssigneeId:
          m.defaultAssigneeId && m.defaultAssigneeId !== viewer.id && choices.includes(m.defaultAssigneeId)
            ? m.defaultAssigneeId
            : null,
        requireDueDate: m.requireDueDate,
      };
    }
    const m = settings[id];
    return {
      ...common,
      handles: handlesApproval(m, viewer.id, access.approve, members),
      allowDecline: m.allowDecline,
      bySupervisors: m.bySupervisors,
      supervisedIds: m.bySupervisors ? supervisedIds : [],
      supervisingIds: m.bySupervisors ? supervisingIds : [],
      shoppingLists: id === 'purchase' ? (extra.shoppingLists ?? []) : [],
      mediaTypes: id === 'media' ? settings.media.mediaTypes : [],
    };
  });
}
