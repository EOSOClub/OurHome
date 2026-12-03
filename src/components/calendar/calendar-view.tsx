'use client';

import { useId, useMemo, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  BellRing,
  CalendarPlus,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  ListChecks,
  Loader2,
  MapPin,
  Phone as PhoneIcon,
  Receipt,
  Repeat,
  Trash2,
  Users,
} from 'lucide-react';
import type { CalendarChoreDTO, EventOccurrenceDTO, MemberDTO } from '@/lib/types';
import type { PickedEventKind } from '@/lib/enums';
import { canModify, type PageAccess } from '@/lib/permissions';
import { apiFetch, ApiError } from '@/lib/api';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { FieldNote } from '@/components/ui/field-note';
import { useFieldErrors } from '@/lib/use-field-errors';
import { Dialog } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/components/ui/toast';
import { useHouseholdZone } from '@/components/household-zone';
import {
  APP_LOCALE,
  coveredDayKeys,
  dateKey,
  formatDate,
  repeatUntil,
  timeKey,
  zonedInstant,
} from '@/lib/format';
import { ALL_DAY_REMINDERS, TIMED_REMINDERS } from '@/lib/validation/calendar';
import { MONTHS, MonthPicker } from '@/components/calendar/month-picker';
import { gridDayKey, monthGridBounds } from '@/components/calendar/month-grid';
import { BillDialog } from '@/components/bills/bill-dialog';
import {
  KIND_ICONS,
  KIND_LABELS,
  TypePicker,
  entryTitle,
  pickerKind,
  whoseOf,
  yearlyTitle,
  type NewKind,
} from '@/components/calendar/item-types';

type YearMonth = { year: number; month: number };
type Repeat = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly';
type Scope = 'this' | 'following' | 'all';
type ViewMode = 'month' | 'week' | 'agenda';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEKDAY_PILLS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

const pad = (n: number) => String(n).padStart(2, '0');
const dateValue = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

// Midnight that starts the day `key` in the household's zone (the page's
// first render uses the same bounds).
const dayStart = (key: string, timeZone?: string) => zonedInstant(key, '00:00', timeZone);

/** [start, end] of the days `first` through `last` in the household's zone. */
function dayRange(first: Date, last: Date, timeZone?: string) {
  const after = new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1);
  return {
    start: dayStart(dateValue(first), timeZone),
    end: new Date(dayStart(dateValue(after), timeZone).getTime() - 1),
  };
}

/**
 * [start, end] of every day the month grid shows, the greyed days of the
 * months either side too, so a tap on one lists what's really on it. The
 * page's first render loads the same range (monthGridBounds).
 */
function monthRange(ym: YearMonth, timeZone?: string) {
  const { first, afterLast } = monthGridBounds(ym);
  return {
    start: dayStart(gridDayKey(first), timeZone),
    end: new Date(dayStart(gridDayKey(afterLast), timeZone).getTime() - 1),
  };
}

function monthMatrix({ year, month }: YearMonth): Date[][] {
  const startDay = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const weeks = Math.ceil((startDay + daysInMonth) / 7);
  const rows: Date[][] = [];
  let cur = new Date(year, month, 1 - startDay);
  for (let w = 0; w < weeks; w += 1) {
    const row: Date[] = [];
    for (let d = 0; d < 7; d += 1) {
      row.push(cur);
      cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
    }
    rows.push(row);
  }
  return rows;
}

// Event times in the household's zone, so the server render and the browser
// agree (see HouseholdZoneProvider).
function timeLabel(iso: string, timeZone?: string) {
  return new Date(iso).toLocaleTimeString(APP_LOCALE, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
  });
}

// RecurrenceDTO carries byWeekday/byMonthday as comma-delimited strings.
function parseList(value: string | null | undefined): number[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n));
}

const REMINDER_LABELS: Record<'timed' | 'allDay', Record<number, string>> = {
  timed: {
    0: 'At the start',
    15: '15 minutes before',
    30: '30 minutes before',
    60: '1 hour before',
    120: '2 hours before',
    1440: '1 day before',
  },
  allDay: {
    0: 'On the day, 9 AM',
    1440: '1 day before, 9 AM',
    2880: '2 days before, 9 AM',
    10080: '1 week before, 9 AM',
  },
};

function toggleIn(list: number[], value: number): number[] {
  return list.includes(value)
    ? list.filter((d) => d !== value)
    : [...list, value];
}

/** One thing on a day: an event's date, or a chore's due date. */
type Entry =
  | {
      kind: 'event';
      at: string;
      allDay: boolean;
      o: EventOccurrenceDTO;
      /**
       * Set on the later days of an event that runs over several: it started
       * on an earlier day, and on its last day a timed one ends at `until`.
       */
      carried?: { until: string | null };
    }
  | { kind: 'chore'; at: string; allDay: boolean; c: CalendarChoreDTO };
type Who = 'everyone' | 'mine';
type Kind = 'events' | 'chores' | 'bills';
/** A range's events and chores, fetched together so they show up together. */
type RangeData = { events: EventOccurrenceDTO[]; chores: CalendarChoreDTO[] };

/**
 * Entries by their day in the household's zone: all-day ones first, then by
 * time. An event that runs over several days is on each of them (it was only
 * on its first, so a trip vanished after day one and one already under way
 * didn't show at all); on the later days it sits with the all-day ones.
 */
function groupByDay(entries: Entry[], timeZone?: string): Map<string, Entry[]> {
  const sorted = [...entries].sort(
    (a, b) =>
      Number(a.allDay === false) - Number(b.allDay === false) ||
      new Date(a.at).getTime() - new Date(b.at).getTime(),
  );
  const map = new Map<string, Entry[]>();
  const put = (key: string, e: Entry, first: boolean) => {
    const list = map.get(key);
    if (!list) map.set(key, [e]);
    // A carried-over entry goes ahead of the day's timed ones.
    else if (first) {
      const timed = list.findIndex((x) => !x.allDay);
      list.splice(timed === -1 ? list.length : timed, 0, e);
    } else list.push(e);
  };
  for (const e of sorted) {
    // The days in the household zone (same on server and browser).
    const days =
      e.kind === 'event'
        ? coveredDayKeys(e.o.start, e.o.end, e.o.allDay, timeZone)
        : [dateKey(e.at, timeZone)];
    days.forEach((key, i) => {
      if (i === 0 || e.kind !== 'event') return put(key, e, false);
      const last = i === days.length - 1;
      put(
        key,
        { ...e, allDay: true, carried: { until: last && !e.o.allDay ? e.o.end : null } },
        true,
      );
    });
  }
  return map;
}

/** "2 events", "1 event, 1 chore", "No events". */
function countLabel(entries: Entry[]): string {
  const events = entries.filter((e) => e.kind === 'event').length;
  const chores = entries.length - events;
  const parts = [
    events || !chores ? `${events} event${events === 1 ? '' : 's'}` : null,
    chores ? `${chores} chore${chores === 1 ? '' : 's'}` : null,
  ];
  return parts.filter(Boolean).join(', ');
}

export function CalendarView({
  initialMonth,
  initialOccurrences,
  initialChores,
  choresOn,
  billsOn,
  canAddBills,
  members,
  access,
  userId,
}: {
  initialMonth: YearMonth;
  initialOccurrences: EventOccurrenceDTO[];
  /** The first month's chores, rendered with the events. */
  initialChores: CalendarChoreDTO[];
  /** Tasks is on for the household, so chores can show. */
  choresOn: boolean;
  /** Bills is on for the household, so bills can be on the calendar. */
  billsOn: boolean;
  /** The viewer may add bills (Bills Add access): New offers Bill and Subscription. */
  canAddBills: boolean;
  members: MemberDTO[];
  /** The viewer's Calendar access (Members → Permissions). */
  access: PageAccess;
  userId: string;
}) {
  const timeZone = useHouseholdZone();
  // Clicking a day / "New event" creates, so it follows the Add permission.
  const canWrite = access.create;
  const queryClient = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [ym, setYm] = useState<YearMonth>(initialMonth);
  const [view, setView] = useState<ViewMode>(() => {
    const v = searchParams.get('view');
    return v === 'agenda' || v === 'week' ? v : 'month';
  });
  // Anchor day for week view (?d=YYYY-MM-DD); defaults to today.
  const [anchor, setAnchor] = useState<string>(() => {
    const d = searchParams.get('d');
    return d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : dateKey(new Date(), timeZone);
  });
  // Filters (?who=mine, ?hide=chores): whose things, and which kinds, show.
  const [who, setWho] = useState<Who>(() =>
    searchParams.get('who') === 'mine' ? 'mine' : 'everyone',
  );
  const [hidden, setHidden] = useState<Set<Kind>>(
    () =>
      new Set(
        (searchParams.get('hide') ?? '')
          .split(',')
          .filter((k): k is Kind => k === 'events' || k === 'chores' || k === 'bills'),
      ),
  );
  const [editing, setEditing] = useState<EventOccurrenceDTO | null>(null);
  const [creatingDate, setCreatingDate] = useState<string | null>(null);
  // What the new item is; each one starts as a plain event.
  const [newKind, setNewKind] = useState<NewKind>('event');
  const [viewingDay, setViewingDay] = useState<string | null>(null);

  const isInitial = ym.year === initialMonth.year && ym.month === initialMonth.month;
  const range = monthRange(ym, timeZone);

  const fetchRange = async (start: Date, end: Date): Promise<RangeData> => {
    const qs = `start=${start.toISOString()}&end=${end.toISOString()}`;
    const [events, chores] = await Promise.all([
      apiFetch<EventOccurrenceDTO[]>(`/api/calendar/events?${qs}`),
      choresOn ? apiFetch<CalendarChoreDTO[]>(`/api/calendar/items?${qs}`) : [],
    ]);
    return { events, chores };
  };

  const {
    data: { events: occurrences, chores } = { events: [], chores: [] },
    isFetching,
    isError,
    refetch,
  } = useQuery({
    queryKey: ['calendar', ym.year, ym.month],
    queryFn: () => fetchRange(range.start, range.end),
    initialData: isInitial ? { events: initialOccurrences, chores: initialChores } : undefined,
    // Keep showing the previous month's grid while the next one refetches.
    placeholderData: keepPreviousData,
  });

  // Sunday-first week containing the anchor day.
  const weekDays = useMemo(() => {
    const a = new Date(`${anchor}T00:00`);
    const start = new Date(a.getFullYear(), a.getMonth(), a.getDate() - a.getDay());
    return Array.from(
      { length: 7 },
      (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i),
    );
  }, [anchor]);

  const weekStartKey = dateValue(weekDays[0]);
  const weekRange = dayRange(weekDays[0], weekDays[6], timeZone);

  // Week view fetches its own range, so a week spanning two months stays complete.
  const {
    data: { events: weekOccurrences, chores: weekChores } = { events: [], chores: [] },
    isFetching: isFetchingWeek,
    isError: isErrorWeek,
    refetch: refetchWeek,
  } = useQuery({
    queryKey: ['calendar', 'week', weekStartKey],
    queryFn: () => fetchRange(weekRange.start, weekRange.end),
    enabled: view === 'week',
    // Keep showing the previous week while the next one refetches.
    placeholderData: keepPreviousData,
  });

  // What the filters let through, as day entries.
  // A bill's entry counts as a bill (Bills button; Mine = assigned to me).
  const toEntries = (events: EventOccurrenceDTO[], choreList: CalendarChoreDTO[]): Entry[] => [
    ...events
      .filter((o) => (o.billId ? billsOn && !hidden.has('bills') : !hidden.has('events')))
      .filter((o) =>
        who === 'everyone' ||
        (o.billId
          ? o.billAssigneeId === userId
          : o.createdById === userId || o.attendees.some((a) => a.id === userId)),
      )
      .map((o): Entry => ({ kind: 'event', at: o.start, allDay: o.allDay, o })),
    ...(hidden.has('chores') || !choresOn ? [] : choreList)
      .filter((c) => who === 'everyone' || c.assigneeId === userId)
      .map((c): Entry => ({ kind: 'chore', at: c.due, allDay: c.allDay, c })),
  ];

  const weekByDay = groupByDay(toEntries(weekOccurrences, weekChores), timeZone);
  const byDay = groupByDay(toEntries(occurrences, chores), timeZone);

  const matrix = useMemo(() => monthMatrix(ym), [ym]);
  const todayKey = dateKey(new Date(), timeZone);
  const todayYm = {
    year: Number(todayKey.slice(0, 4)),
    month: Number(todayKey.slice(5, 7)) - 1,
  };

  // Chronological [dayKey, entries] pairs for the agenda list: this month's
  // days only (the month data also covers the grid's greyed days).
  const monthPrefix = `${ym.year}-${pad(ym.month + 1)}-`;
  const agendaDays = [...byDay.entries()]
    .filter(([key]) => key.startsWith(monthPrefix))
    .sort(([a], [b]) => a.localeCompare(b));

  // Mirror month + view (and the filters) into the URL so the view can be
  // linked/restored. Month view and no filters are the default, so they stay
  // out of the query string; the ?d anchor day only applies to (and is only
  // kept for) week view.
  const syncUrl = (
    nextYm: YearMonth,
    nextView: ViewMode,
    nextAnchor: string,
    nextWho: Who = who,
    nextHidden: Set<Kind> = hidden,
  ) => {
    const params = new URLSearchParams();
    params.set('ym', `${nextYm.year}-${pad(nextYm.month + 1)}`);
    if (nextView !== 'month') params.set('view', nextView);
    if (nextView === 'week') params.set('d', nextAnchor);
    if (nextWho === 'mine') params.set('who', 'mine');
    if (nextHidden.size) params.set('hide', [...nextHidden].sort().join(','));
    router.replace(`${pathname}?${params.toString()}`, { scroll: false });
  };

  const changeWho = (next: Who) => {
    setWho(next);
    syncUrl(ym, view, anchor, next);
  };

  const toggleKind = (kind: Kind) => {
    const next = new Set(hidden);
    if (next.has(kind)) next.delete(kind);
    else next.add(kind);
    setHidden(next);
    syncUrl(ym, view, anchor, who, next);
  };

  const changeMonth = (next: YearMonth) => {
    setYm(next);
    syncUrl(next, view, anchor);
  };

  // Week navigation moves the anchor day; ym follows it so the month/agenda
  // views (and their query) stay pointed at the anchor's month.
  const changeAnchor = (nextAnchor: string) => {
    const d = new Date(`${nextAnchor}T00:00`);
    const nextYm = { year: d.getFullYear(), month: d.getMonth() };
    setAnchor(nextAnchor);
    setYm(nextYm);
    syncUrl(nextYm, view, nextAnchor);
  };

  // The week to show for a month: today's when it is the current month,
  // otherwise the one with the 1st.
  const anchorIn = (target: YearMonth) => {
    const today = dateKey(new Date(), timeZone);
    return today.startsWith(`${target.year}-${pad(target.month + 1)}-`)
      ? today
      : dateValue(new Date(target.year, target.month, 1));
  };

  const changeView = (next: ViewMode) => {
    let nextAnchor = anchor;
    if (next === 'week') {
      // Re-anchor when the kept anchor left the viewed month.
      const a = new Date(`${anchor}T00:00`);
      if (a.getFullYear() !== ym.year || a.getMonth() !== ym.month) {
        nextAnchor = anchorIn(ym);
        setAnchor(nextAnchor);
      }
    }
    setView(next);
    syncUrl(ym, next, nextAnchor);
  };

  // The heading's month chooser: week view jumps to a week in that month.
  const jumpTo = (target: YearMonth) => {
    if (view === 'week') changeAnchor(anchorIn(target));
    else changeMonth(target);
  };

  const shift = (delta: number) => {
    if (view === 'week') {
      const a = new Date(`${anchor}T00:00`);
      changeAnchor(
        dateValue(new Date(a.getFullYear(), a.getMonth(), a.getDate() + delta * 7)),
      );
      return;
    }
    const d = new Date(ym.year, ym.month + delta, 1);
    changeMonth({ year: d.getFullYear(), month: d.getMonth() });
  };

  const closeDialogs = () => {
    setEditing(null);
    setCreatingDate(null);
    setNewKind('event');
  };
  const onSaved = () => {
    void queryClient.invalidateQueries({ queryKey: ['calendar'] });
    closeDialogs();
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Calendar</h1>
          <p className="text-sm text-muted-foreground">
            Shared household events and appointments.
          </p>
        </div>
        {canWrite ? (
          <Button onClick={() => setCreatingDate(dateKey(new Date(), timeZone))}>
            <CalendarPlus /> New
          </Button>
        ) : null}
      </div>

      {/* Phones: the toolbar box dissolves (`contents`) so the view switcher
          can drop to its own full-width row under the title and arrows. */}
      <div className="flex flex-wrap items-center gap-x-1 gap-y-3">
        <MonthPicker value={ym} today={todayYm} onPick={jumpTo}>
          {view === 'week'
            ? weekDays[0].getMonth() === weekDays[6].getMonth()
              ? `${MONTHS[weekDays[0].getMonth()]} ${weekDays[0].getDate()} - ${weekDays[6].getDate()}, ${weekDays[6].getFullYear()}`
              : `${MONTHS[weekDays[0].getMonth()]} ${weekDays[0].getDate()} - ${MONTHS[weekDays[6].getMonth()]} ${weekDays[6].getDate()}, ${weekDays[6].getFullYear()}`
            : `${MONTHS[ym.month]} ${ym.year}`}
        </MonthPicker>
        <div className="contents sm:flex sm:items-center sm:gap-1">
          <div
            role="group"
            aria-label="Calendar view"
            className="order-last flex basis-full rounded-md border border-border p-0.5 sm:order-none sm:mr-1 sm:basis-auto"
          >
            {(['month', 'week', 'agenda'] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => changeView(v)}
                className={`flex-1 rounded px-2.5 py-1 text-xs font-medium transition-colors sm:flex-none ${
                  view === v
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {v === 'month' ? 'Month' : v === 'week' ? 'Week' : 'Agenda'}
              </button>
            ))}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              // Today in the household's zone, like the highlighted day.
              const today = dateKey(new Date(), timeZone);
              if (view === 'week') changeAnchor(today);
              else {
                const [y, m] = today.split('-').map(Number);
                changeMonth({ year: y, month: m - 1 });
              }
            }}
          >
            Today
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={view === 'week' ? 'Previous week' : 'Previous month'}
            onClick={() => shift(-1)}
          >
            <ChevronLeft />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={view === 'week' ? 'Next week' : 'Next month'}
            onClick={() => shift(1)}
          >
            <ChevronRight />
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div
          role="group"
          aria-label="Whose"
          className="flex rounded-md border border-border p-0.5"
        >
          {(['everyone', 'mine'] as const).map((w) => (
            <button
              key={w}
              type="button"
              aria-pressed={who === w}
              onClick={() => changeWho(w)}
              className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                who === w
                  ? 'bg-primary text-primary-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              {w === 'everyone' ? 'Everyone' : 'Mine'}
            </button>
          ))}
        </div>
        {choresOn || billsOn ? (
          <div role="group" aria-label="Show" className="flex flex-wrap gap-1">
            {(['events', 'chores', 'bills'] as const)
              .filter((k) => k === 'events' || (k === 'chores' ? choresOn : billsOn))
              .map((k) => {
              const shown = !hidden.has(k);
              return (
                <button
                  key={k}
                  type="button"
                  aria-pressed={shown}
                  onClick={() => toggleKind(k)}
                  className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                    shown
                      ? 'border-border text-foreground'
                      : 'border-dashed border-border text-muted-foreground'
                  }`}
                >
                  <span
                    aria-hidden
                    className={`size-2 rounded-full ${
                      k === 'events' ? 'bg-primary' : k === 'chores' ? 'bg-success' : 'bg-warning'
                    } ${shown ? '' : 'opacity-40'}`}
                  />
                  {k === 'events' ? 'Events' : k === 'chores' ? 'Chores' : 'Bills'}
                </button>
              );
            })}
          </div>
        ) : null}
      </div>

      {/* A failed load would otherwise look like an empty month. */}
      {(view === 'week' ? isErrorWeek : isError) ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm"
        >
          <span>Couldn&apos;t load the calendar. What&apos;s shown may be missing things.</span>
          <Button
            variant="outline"
            size="sm"
            disabled={view === 'week' ? isFetchingWeek : isFetching}
            onClick={() => void (view === 'week' ? refetchWeek() : refetch())}
          >
            Try again
          </Button>
        </div>
      ) : null}

      {view === 'month' ? (
      <div className="overflow-hidden rounded-lg border border-border">
        <div className="grid grid-cols-7 border-b border-border bg-muted/40">
          {WEEKDAYS.map((d) => (
            <div
              key={d}
              className="px-2 py-1.5 text-center text-xs font-medium text-muted-foreground"
            >
              {d}
            </div>
          ))}
        </div>
        <div
          className={`grid grid-cols-7 transition-opacity ${
            isFetching ? 'opacity-60' : ''
          }`}
        >
          {matrix.flat().map((day) => {
            const key = dateValue(day);
            const inMonth = day.getMonth() === ym.month;
            // What's really on the day (the label, and the day dialog a tap
            // opens); a greyed day's cell still shows no dots or chips.
            const dayEntries = byDay.get(key) ?? [];
            const entries = inMonth ? dayEntries : [];
            const dayLabel = `${MONTHS[day.getMonth()]} ${day.getDate()}, ${countLabel(dayEntries)}`;
            // The cell itself is not a button (its chips are): a full-cell
            // button sits behind the chips instead, so nothing interactive is
            // nested and a cell is only in the Tab order when it does something.
            return (
              <div
                key={key}
                className={`relative min-h-24 border-b border-r border-border p-1.5 last:border-r-0 ${
                  inMonth ? '' : 'bg-muted/30'
                }`}
              >
                {/* Phones: titles don't fit a seventh of the screen, so a tap
                    opens the day (what's on, and Add for those who may). */}
                <button
                  type="button"
                  aria-label={dayLabel}
                  onClick={() => setViewingDay(key)}
                  className="absolute inset-0 hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:hidden"
                />
                {/* From sm up, as before: a click on the cell starts a new event. */}
                {canWrite ? (
                  <button
                    type="button"
                    aria-label={`Add on ${dayLabel}`}
                    onClick={() => setCreatingDate(key)}
                    className="absolute inset-0 hidden cursor-pointer hover:bg-accent/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:block"
                  />
                ) : null}
                <div className="pointer-events-none relative mb-1 flex justify-end">
                  <span
                    className={`flex size-6 items-center justify-center rounded-full text-xs ${
                      key === todayKey
                        ? 'bg-primary font-semibold text-primary-foreground'
                        : inMonth
                          ? 'text-foreground'
                          : 'text-muted-foreground'
                    }`}
                  >
                    {day.getDate()}
                  </span>
                </div>
                {/* Phones: a dot per entry (events, chores, bills), the day's
                    button says how many. */}
                {entries.length > 0 ? (
                  <div aria-hidden className="pointer-events-none relative flex flex-wrap items-center gap-0.5 sm:hidden">
                    {entries.slice(0, 4).map((entry, i) => (
                      <span
                        key={entryKey(entry, i)}
                        className={`size-1.5 rounded-full ${
                          entry.kind === 'chore'
                            ? entry.c.overdue
                              ? 'bg-destructive'
                              : 'bg-success'
                            : entry.o.billId
                              ? 'bg-warning'
                              : 'bg-primary'
                        }`}
                      />
                    ))}
                    {entries.length > 4 ? (
                      <span className="text-[10px] leading-none text-muted-foreground">+{entries.length - 4}</span>
                    ) : null}
                  </div>
                ) : null}
                {/* From sm up: the chips, above the cell's Add button; the gaps
                    between them let a click through to it. */}
                <div className="pointer-events-none relative hidden space-y-1 *:pointer-events-auto sm:block">
                  {entries.slice(0, 3).map((entry, i) => (
                    <EntryChip
                      key={entryKey(entry, i)}
                      entry={entry}
                      onOpen={setEditing}
                    />
                  ))}
                  {entries.length > 3 ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setViewingDay(key);
                      }}
                      className="w-full rounded px-1 py-0.5 text-left text-xs text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                    >
                      +{entries.length - 3} more
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      ) : view === 'week' ? (
      <div className="overflow-hidden rounded-lg border border-border">
        <div
          className={`grid grid-cols-1 sm:grid-cols-7 transition-opacity ${
            isFetchingWeek ? 'opacity-60' : ''
          }`}
        >
          {weekDays.map((day, i) => {
            const key = dateValue(day);
            const entries = weekByDay.get(key) ?? [];
            return (
              <div
                key={key}
                className={`sm:min-h-40 ${
                  i < 6 ? 'border-b border-border sm:border-b-0 sm:border-r' : ''
                }`}
              >
                {/* A button (starts a new event on that day) only for those who
                    may add; for the rest it's just the day's heading. */}
                <div
                  role={canWrite ? 'button' : undefined}
                  tabIndex={canWrite ? 0 : undefined}
                  aria-label={canWrite ? `Add on ${MONTHS[day.getMonth()]} ${day.getDate()}, ${countLabel(entries)}` : undefined}
                  className={`flex items-center gap-1.5 border-b border-border bg-muted/40 px-2 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:flex-col sm:gap-0.5 ${
                    canWrite ? 'cursor-pointer hover:bg-accent/40' : ''
                  }`}
                  onClick={canWrite ? () => setCreatingDate(key) : undefined}
                  onKeyDown={
                    canWrite
                      ? (e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            setCreatingDate(key);
                          }
                        }
                      : undefined
                  }
                >
                  <span className="text-xs font-medium text-muted-foreground">
                    {WEEKDAYS[day.getDay()]}
                  </span>
                  <span
                    className={`flex size-6 items-center justify-center rounded-full text-xs ${
                      key === todayKey
                        ? 'bg-primary font-semibold text-primary-foreground'
                        : 'text-foreground'
                    }`}
                  >
                    {day.getDate()}
                  </span>
                </div>
                <div className="space-y-1 p-1.5">
                  {entries.length === 0 ? (
                    <p className="px-1.5 text-xs text-muted-foreground">-</p>
                  ) : (
                    entries.map((entry, j) => (
                      <EntryChip
                        key={entryKey(entry, j)}
                        entry={entry}
                        onOpen={setEditing}
                      />
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      ) : (
      <div
        className={`space-y-4 transition-opacity ${isFetching ? 'opacity-60' : ''}`}
      >
        {agendaDays.length === 0 ? (
          // After a failed load the box above says so; "nothing on" would be wrong.
          isError ? null : (
            <p className="rounded-lg border border-border px-4 py-6 text-center text-sm text-muted-foreground">
              {/* With Mine or a hidden kind on, the filter may be why. */}
              {who === 'mine' || hidden.size > 0
                ? 'Nothing this month matches what you chose to show.'
                : 'Nothing on the calendar this month.'}
            </p>
          )
        ) : (
          agendaDays.map(([key, entries]) => {
            const day = new Date(`${key}T00:00`);
            return (
              <section key={key} className="space-y-1.5">
                <h3
                  className={`text-sm font-medium ${
                    key === todayKey ? 'text-primary' : 'text-muted-foreground'
                  }`}
                >
                  {WEEKDAYS[day.getDay()]} · {MONTHS[day.getMonth()]}{' '}
                  {day.getDate()}
                  {key === todayKey ? ' · Today' : ''}
                </h3>
                <div className="space-y-1.5">
                  {entries.map((entry, i) => (
                    <EntryRow
                      key={entryKey(entry, i)}
                      entry={entry}
                      onOpen={setEditing}
                    />
                  ))}
                </div>
              </section>
            );
          })
        )}
      </div>
      )}

      {viewingDay && (
        <DayDialog
          dayKey={viewingDay}
          entries={byDay.get(viewingDay) ?? []}
          onClose={() => setViewingDay(null)}
          onOpen={setEditing}
          // On a phone this is what tapping a day opens, so it carries Add.
          onAdd={
            canWrite
              ? () => {
                  setViewingDay(null);
                  setCreatingDate(viewingDay);
                }
              : undefined
          }
        />
      )}

      {creatingDate && !editing && (newKind === 'bill' || newKind === 'subscription') ? (
        // A bill or subscription made here is a real bill, on the calendar from the start.
        <BillDialog
          key={`bill-${creatingDate}`}
          bill={null}
          members={members}
          kind={newKind}
          defaultDate={creatingDate}
          onCalendar
          typePicker={(kind, setKind) => (
            <TypePicker
              value={kind}
              bills
              onPick={(k) => (k === 'bill' || k === 'subscription' ? setKind(k) : setNewKind(k))}
            />
          )}
          onClose={closeDialogs}
          onSaved={() => {
            void queryClient.invalidateQueries({ queryKey: ['bills'] });
            onSaved();
          }}
        />
      ) : editing?.billId ? (
        <BillEntryDialog
          occurrence={editing}
          canRemove={access.create}
          onClose={closeDialogs}
          onRemoved={onSaved}
        />
      ) : (editing || creatingDate) && (
        <EventDialog
          key={editing ? `${editing.eventId}-${editing.start}` : `new-${creatingDate}`}
          occurrence={editing}
          defaultDate={creatingDate}
          initialKind={newKind}
          bills={billsOn && canAddBills}
          onPickKind={setNewKind}
          members={members}
          access={access}
          userId={userId}
          onClose={closeDialogs}
          onSaved={onSaved}
        />
      )}
    </div>
  );
}

// A bill's entry from before kinds (email and Paperless bills) still shows as a bill.
const shownKind = (o: EventOccurrenceDTO) =>
  o.billId && o.kind !== 'subscription' ? 'bill' : o.kind;

const entryKey = (entry: Entry, i: number) =>
  entry.kind === 'event' ? `${entry.o.eventId}-${i}` : `chore-${entry.c.id}`;

const choreHref = (c: CalendarChoreDTO) => `/tasks?task=${encodeURIComponent(c.id)}`;

/** A compact entry in a month cell or week column. Events open the event; chores open the task. */
function EntryChip({
  entry,
  onOpen,
}: {
  entry: Entry;
  onOpen: (o: EventOccurrenceDTO) => void;
}) {
  const timeZone = useHouseholdZone();
  const time = entry.allDay ? '' : `${timeLabel(entry.at, timeZone)} `;
  if (entry.kind === 'chore') {
    const { c } = entry;
    return (
      <Link
        href={choreHref(c)}
        // The day cell behind it would start a new event.
        onClick={(e) => e.stopPropagation()}
        title={c.overdue ? `${c.title} (overdue)` : c.title}
        // 44px tall on a phone (the week list); the compact chip from sm up.
        className={`flex min-h-11 w-full items-center gap-1 truncate rounded px-1.5 py-0.5 text-left text-xs sm:min-h-0 ${
          c.overdue
            ? 'bg-destructive/10 text-destructive hover:bg-destructive/20'
            : 'bg-success/15 text-foreground hover:bg-success/25'
        }`}
      >
        <ListChecks
          className={`size-2.5 shrink-0 ${c.overdue ? '' : 'text-success'}`}
          aria-label="Chore"
        />
        <span className="truncate">
          {time}
          {c.title}
        </span>
      </Link>
    );
  }
  const { o } = entry;
  const KindIcon = KIND_ICONS[shownKind(o)];
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onOpen(o);
      }}
      // 44px tall on a phone (the week list); the compact chip from sm up.
      className={`flex min-h-11 w-full items-center gap-1 truncate rounded px-1.5 py-0.5 text-left text-xs sm:min-h-0 ${
        o.billId
          ? 'bg-warning/15 text-foreground hover:bg-warning/25'
          : 'bg-primary/15 text-primary hover:bg-primary/25'
      }`}
    >
      {KindIcon ? (
        <KindIcon
          className={`size-2.5 shrink-0 ${o.billId ? 'text-warning' : ''}`}
          aria-label={KIND_LABELS[shownKind(o)]}
        />
      ) : o.recurring ? (
        <Repeat className="size-2.5 shrink-0" aria-label="Repeats" />
      ) : null}
      <span className="truncate">
        {time}
        {entryTitle(o, timeZone)}
      </span>
    </button>
  );
}

/** A full-width entry in the agenda list and the day dialog. */
function EntryRow({
  entry,
  onOpen,
}: {
  entry: Entry;
  onOpen: (o: EventOccurrenceDTO) => void;
}) {
  const timeZone = useHouseholdZone();
  // The last day of a timed event that started earlier says when it ends.
  const until = entry.kind === 'event' ? entry.carried?.until : null;
  const when = (
    <span className="min-w-16 shrink-0 whitespace-nowrap text-xs text-muted-foreground">
      {until
        ? `Until ${timeLabel(until, timeZone)}`
        : entry.allDay
          ? 'All day'
          : timeLabel(entry.at, timeZone)}
    </span>
  );
  const rowClass =
    'flex w-full items-center gap-2 rounded-md border border-border px-3 py-2 text-left text-sm hover:bg-accent/40';
  if (entry.kind === 'chore') {
    const { c } = entry;
    return (
      <Link href={choreHref(c)} className={rowClass}>
        {when}
        <ListChecks
          className={`size-3 shrink-0 ${c.overdue ? 'text-destructive' : 'text-success'}`}
          aria-label="Chore"
        />
        <span className="truncate">{c.title}</span>
        {c.overdue ? (
          <span className="shrink-0 text-xs text-destructive">Overdue</span>
        ) : null}
        {c.assigneeName ? (
          <span className="ml-auto flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            <Users className="size-3 shrink-0" />
            <span className="truncate">{c.assigneeName}</span>
          </span>
        ) : null}
      </Link>
    );
  }
  const { o } = entry;
  const KindIcon = KIND_ICONS[shownKind(o)];
  return (
    <button type="button" onClick={() => onOpen(o)} className={rowClass}>
      {when}
      {KindIcon ? (
        <KindIcon
          className={`size-3 shrink-0 ${o.billId ? 'text-warning' : 'text-muted-foreground'}`}
          aria-label={KIND_LABELS[shownKind(o)]}
        />
      ) : o.recurring ? (
        <Repeat className="size-3 shrink-0 text-muted-foreground" aria-label="Repeats" />
      ) : null}
      <span className="truncate">{entryTitle(o, timeZone)}</span>
      {o.provider ? (
        <span className="shrink-0 text-xs text-muted-foreground">with {o.provider}</span>
      ) : null}
      {o.location ? (
        <span className="ml-auto flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <MapPin className="size-3 shrink-0" />
          <span className="truncate">{o.location}</span>
        </span>
      ) : null}
    </button>
  );
}

function DayDialog({
  dayKey,
  entries,
  onClose,
  onOpen,
  onAdd,
}: {
  dayKey: string;
  entries: Entry[];
  onClose: () => void;
  onOpen: (o: EventOccurrenceDTO) => void;
  /** Start a new item on this day; left out for those who can't add. */
  onAdd?: () => void;
}) {
  const day = new Date(`${dayKey}T00:00`);
  return (
    <Dialog
      open
      onClose={onClose}
      title={`${MONTHS[day.getMonth()]} ${day.getDate()}, ${day.getFullYear()}`}
      description={countLabel(entries)}
      footer={
        onAdd ? (
          <Button onClick={onAdd}>
            <CalendarPlus /> Add on this day
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-2">
        {entries.length === 0 ? (
          <p className="text-sm text-muted-foreground">No events on this day.</p>
        ) : null}
        {entries.map((entry, i) => (
          <EntryRow key={entryKey(entry, i)} entry={entry} onOpen={onOpen} />
        ))}
      </div>
    </Dialog>
  );
}

/**
 * A bill's entry: it follows the bill, so it opens the bill rather than
 * editing here. Taking it off the calendar leaves the bill as it is.
 */
function BillEntryDialog({
  occurrence: o,
  canRemove,
  onClose,
  onRemoved,
}: {
  occurrence: EventOccurrenceDTO;
  /** Calendar Add access, the same that puts a bill on it. */
  canRemove: boolean;
  onClose: () => void;
  onRemoved: () => void;
}) {
  const timeZone = useHouseholdZone();
  const queryClient = useQueryClient();
  const sub = o.kind === 'subscription';
  const remove = useMutation({
    mutationFn: () =>
      apiFetch('/api/bills/calendar/remove', {
        method: 'POST',
        body: JSON.stringify({ id: o.billId }),
      }),
    onSuccess: () => {
      toast.success('Taken off the calendar');
      void queryClient.invalidateQueries({ queryKey: ['bills'] });
      onRemoved();
    },
  });
  return (
    <Dialog
      open
      onClose={onClose}
      title={o.title}
      description={`${sub ? 'Renews' : 'Due'} ${formatDate(o.start, timeZone)}${o.description ? ` · ${o.description}` : ''}`}
      footer={
        <>
          {canRemove ? (
            <Button
              variant="ghost"
              className="mr-auto text-muted-foreground hover:text-destructive"
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending ? <Loader2 className="animate-spin" /> : <Trash2 />}
              Take off calendar
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          <Link href={`/bills/${o.billId}`} className={buttonVariants()}>
            {sub ? <CreditCard /> : <Receipt />} Open {sub ? 'subscription' : 'bill'}
          </Link>
        </>
      }
    >
      <p className="text-sm text-muted-foreground">
        Its date follows the {sub ? 'subscription' : 'bill'}: change it there, and paying moves it to
        the next due date.
      </p>
    </Dialog>
  );
}

function EventDialog({
  occurrence,
  defaultDate,
  initialKind,
  bills,
  onPickKind,
  members,
  access,
  userId,
  onClose,
  onSaved,
}: {
  occurrence: EventOccurrenceDTO | null;
  defaultDate: string | null;
  /** A new item's type, from the picker (Bill and Subscription open the bill form). */
  initialKind: NewKind;
  /** The picker offers Bill and Subscription. */
  bills: boolean;
  onPickKind: (kind: NewKind) => void;
  members: MemberDTO[];
  access: PageAccess;
  userId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  // A new event needs Add; an existing one is edited/deleted by own vs. others'.
  const canWrite = occurrence
    ? canModify(access, 'edit', occurrence.createdById, userId)
    : access.create;
  const canDelete =
    !!occurrence && canModify(access, 'delete', occurrence.createdById, userId);
  const editingDisabled = !canWrite;
  // Dates and times in the household's zone, the same one the grid shows.
  const timeZone = useHouseholdZone();
  // The date that was opened (for a repeating event, the one clicked).
  const baseStart = occurrence ? new Date(occurrence.start) : null;
  const baseEnd = occurrence?.end ? new Date(occurrence.end) : null;

  // What it is: picked when making one, fixed after.
  const [kind, setKind] = useState<PickedEventKind>(
    occurrence ? (occurrence.kind as PickedEventKind) : (initialKind as PickedEventKind),
  );
  const yearly = kind === 'birthday' || kind === 'anniversary';
  const [title, setTitle] = useState(occurrence?.title ?? '');
  // Birthday / anniversary: whose it is makes the title ("Jordan's birthday").
  // An existing one whose title was typed another way keeps a plain title.
  const [whose, setWhose] = useState(
    occurrence && yearly ? (whoseOf(occurrence.title, kind) ?? '') : '',
  );
  const byWhose = yearly && (!occurrence || whoseOf(occurrence.title, kind) !== null);
  // The Dialog focuses the name field on open (data-autofocus). Once a type
  // has been picked, the name field it swaps in (Title <-> Whose) takes focus
  // as it mounts (autoFocus), as before; not on open, where autoFocus would
  // run before the Dialog notes where focus was and break its return.
  const [typePicked, setTypePicked] = useState(false);
  const [sinceYear, setSinceYear] = useState(
    occurrence?.sinceYear != null ? String(occurrence.sinceYear) : '',
  );
  const [provider, setProvider] = useState(occurrence?.provider ?? '');
  const [phone, setPhone] = useState(occurrence?.phone ?? '');
  const [description, setDescription] = useState(occurrence?.description ?? '');
  const [location, setLocation] = useState(occurrence?.location ?? '');
  const [allDay, setAllDay] = useState(occurrence?.allDay ?? false);
  const [startDate, setStartDate] = useState(
    baseStart ? dateKey(baseStart, timeZone) : (defaultDate ?? dateKey(new Date(), timeZone)),
  );
  const [startTime, setStartTime] = useState(baseStart ? timeKey(baseStart, timeZone) : '09:00');
  const [endDate, setEndDate] = useState(baseEnd ? dateKey(baseEnd, timeZone) : '');
  const [endTime, setEndTime] = useState(baseEnd ? timeKey(baseEnd, timeZone) : '10:00');
  const [attendees, setAttendees] = useState<Set<string>>(
    new Set(occurrence?.attendees.map((a) => a.id) ?? []),
  );
  const [repeat, setRepeat] = useState<Repeat>(
    (occurrence?.recurrence?.kind as Repeat) ?? 'none',
  );
  const [interval, setInterval] = useState(occurrence?.recurrence?.interval ?? 1);
  const [weekdays, setWeekdays] = useState<number[]>(
    parseList(occurrence?.recurrence?.byWeekday),
  );
  const [monthdays, setMonthdays] = useState<number[]>(
    parseList(occurrence?.recurrence?.byMonthday),
  );
  const [until, setUntil] = useState(
    occurrence?.recurrence?.until
      ? dateKey(occurrence.recurrence.until, timeZone)
      : '',
  );
  // A new date for an event that repeats on its one picked day ("weekly on
  // Tuesdays", "monthly on the 5th") takes the picked day along. Left on the
  // old day, the moved date was no longer one of the repeat's days (the
  // server refuses that). More than one picked day is left for the user.
  const changeStartDate = (next: string) => {
    const dayOf = (d: string) => new Date(`${d}T00:00:00Z`);
    const from = dayOf(startDate);
    const to = dayOf(next);
    if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime())) {
      if (weekdays.length === 1 && weekdays[0] === from.getUTCDay()) setWeekdays([to.getUTCDay()]);
      if (monthdays.length === 1 && monthdays[0] === from.getUTCDate()) setMonthdays([to.getUTCDate()]);
    }
    setStartDate(next);
  };
  // Minutes before, as the select's value; '' = no reminder.
  const [reminder, setReminder] = useState(
    occurrence?.reminderMinutes != null ? String(occurrence.reminderMinutes) : '',
  );
  const reminderChoices: readonly number[] = allDay ? ALL_DAY_REMINDERS : TIMED_REMINDERS;
  const [error, setError] = useState<string | null>(null);

  const formId = useId();

  // Mirrors buildPayload's date assembly so validation matches what is saved.
  const startAt = startDate
    ? zonedInstant(startDate, allDay ? '00:00' : startTime, timeZone)
    : null;
  const endAt = endDate
    ? zonedInstant(endDate, allDay ? '23:59' : endTime, timeZone)
    : null;
  const endBeforeStart = Boolean(startAt && endAt && endAt < startAt);
  const canSave = Boolean((byWhose ? whose : title).trim() && startDate && !endBeforeStart);

  // A type's starting point: a birthday is all day every year with a week's
  // notice, an appointment reminds the day before, a reminder goes off at
  // its time.
  const pickKind = (next: NewKind) => {
    if (next === 'bill' || next === 'subscription') {
      onPickKind(next);
      return;
    }
    if (yearly && next !== 'birthday') {
      setRepeat('none');
      setAllDay(false);
    }
    setTypePicked(true);
    setKind(next);
    if (next === 'birthday') {
      setAllDay(true);
      setRepeat('yearly');
      setInterval(1);
      setEndDate('');
      setReminder('10080');
    } else if (next === 'appointment') {
      setAllDay(false);
      setReminder('1440');
    } else if (next === 'reminder') {
      setEndDate('');
      setReminder('0');
    } else {
      setReminder('');
    }
  };

  // For the "which dates?" choice on a repeating event: a new repeat can't
  // apply to one date, and a moved time or new repeat resets the dates that
  // were changed one at a time.
  const listKey = (l: number[]) => [...l].sort((a, b) => a - b).join(',');
  const orig = occurrence?.recurrence;
  const repeatEdited =
    !!occurrence &&
    (repeat !== ((orig?.kind as Repeat | undefined) ?? 'none') ||
      (repeat !== 'none' &&
        (interval !== (orig?.interval ?? 1) ||
          (repeat === 'weekly' && listKey(weekdays) !== listKey(parseList(orig?.byWeekday))) ||
          (repeat === 'monthly' && listKey(monthdays) !== listKey(parseList(orig?.byMonthday))))));
  const timeEdited =
    !!occurrence &&
    (allDay !== occurrence.allDay ||
      startAt?.getTime() !== new Date(occurrence.start).getTime());
  const [scopeFor, setScopeFor] = useState<'save' | 'delete' | null>(null);
  // Which date of the series was opened (a changed date answers for its series).
  const scopeFields = (scope: Scope | undefined) =>
    occurrence && scope
      ? { scope, occurrenceStart: occurrence.originalStart ?? occurrence.start }
      : {};

  const queryClient = useQueryClient();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ['calendar'] });

  const buildPayload = () => {
    const startAt = zonedInstant(startDate, allDay ? '00:00' : startTime, timeZone);
    // A birthday and a reminder have no end.
    const endAt = endDate && !yearly && kind !== 'reminder'
      ? zonedInstant(endDate, allDay ? '23:59' : endTime, timeZone)
      : null;
    const recurrence =
      repeat === 'none'
        ? occurrence
          ? null
          : undefined
        : {
            kind: repeat,
            interval: Math.max(1, interval),
            // Stored for reference; the server repeats events in the
            // household's zone.
            timezone:
              timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
            // The whole end date counts (12:00 dropped a repeat later that
            // day); an unchanged date is sent back as stored.
            until: repeatUntil(until, occurrence?.recurrence?.until, timeZone),
            ...(repeat === 'weekly' && weekdays.length > 0
              ? { byWeekday: weekdays }
              : {}),
            ...(repeat === 'monthly' && monthdays.length > 0
              ? { byMonthday: monthdays }
              : {}),
          };
    const placeless = yearly || kind === 'reminder';
    return {
      // The type is only sent when making one; it's fixed after.
      ...(occurrence ? {} : { kind }),
      title: byWhose ? yearlyTitle(whose, kind as 'birthday' | 'anniversary') : title.trim(),
      description: kind === 'reminder' ? null : description.trim() || null,
      location: placeless ? null : location.trim() || null,
      startAt: startAt.toISOString(),
      endAt: endAt ? endAt.toISOString() : null,
      allDay,
      attendeeIds: [...attendees],
      recurrence,
      // A reminder goes off at its time.
      reminderMinutes: kind === 'reminder' ? 0 : reminder === '' ? null : Number(reminder),
      ...(yearly ? { sinceYear: sinceYear ? Number(sinceYear) : null } : {}),
      ...(kind === 'appointment'
        ? { provider: provider.trim() || null, phone: phone.trim() || null }
        : {}),
    };
  };

  // Which fields the server named; the reason is said in the alert at the top.
  const fe = useFieldErrors('ev');

  const save = useMutation({
    mutationFn: (scope?: Scope) => {
      const payload = buildPayload();
      return occurrence
        ? apiFetch('/api/calendar/events/update', {
            method: 'POST',
            body: JSON.stringify({ id: occurrence.eventId, ...scopeFields(scope), ...payload }),
          })
        : apiFetch('/api/calendar/events', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
    },
    onSuccess: () => {
      toast.success(`${KIND_LABELS[kind]} ${occurrence ? 'updated' : 'added'}`);
      onSaved();
    },
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : 'Failed to save event');
      fe.mark(err);
    },
  });

  const remove = useMutation({
    mutationFn: (scope?: Scope) =>
      apiFetch('/api/calendar/events/delete', {
        method: 'POST',
        body: JSON.stringify({ id: occurrence!.eventId, ...scopeFields(scope) }),
      }),
    onSuccess: () => {
      toast.success(`${KIND_LABELS[kind]} deleted`);
      void invalidate();
      onSaved();
    },
    onError: (err) =>
      setError(err instanceof ApiError ? err.message : 'Failed to delete'),
  });

  const [confirmDelete, setConfirmDelete] = useState(false);

  const toggleAttendee = (id: string) =>
    setAttendees((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <>
    <Dialog
      open
      onClose={onClose}
      // A stray tap outside must not throw away the event being typed.
      preventOutsideClose
      title={occurrence ? KIND_LABELS[kind] : 'New'}
      description={
        occurrence?.recurring
          ? 'This event repeats. When you save or delete, you pick which dates it applies to.'
          : undefined
      }
      footer={
        <>
          {canDelete ? (
            <Button
              variant="ghost"
              className="mr-auto text-destructive hover:text-destructive"
              disabled={remove.isPending}
              onClick={() =>
                occurrence?.recurring ? setScopeFor('delete') : setConfirmDelete(true)
              }
            >
              {remove.isPending ? (
                <Loader2 className="animate-spin" />
              ) : (
                <Trash2 />
              )}
              Delete
            </Button>
          ) : null}
          <Button variant="ghost" onClick={onClose}>
            Close
          </Button>
          {canWrite ? (
            <Button
              type="submit"
              form={formId}
              disabled={save.isPending || !canSave}
            >
              {save.isPending ? <Loader2 className="animate-spin" /> : null}
              Save
            </Button>
          ) : null}
        </>
      }
    >
      {/* Footer Save lives outside this form; it targets it via form={formId}. */}
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault();
          if (!canWrite || save.isPending || !canSave) return;
          if (occurrence?.recurring) setScopeFor('save');
          else save.mutate(undefined);
        }}
        {...fe.formProps}
      >
      <fieldset disabled={editingDisabled} className="space-y-4">
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}

        {occurrence ? null : (
          <TypePicker value={pickerKind(kind)} bills={bills} onPick={pickKind} />
        )}

        {yearly && !occurrence ? (
          <div role="radiogroup" aria-label="Which" className="flex rounded-md border border-border p-0.5">
            {(['birthday', 'anniversary'] as const).map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={kind === k}
                onClick={() => setKind(k)}
                className={`flex-1 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                  kind === k
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {k === 'birthday' ? 'Birthday' : 'Anniversary'}
              </button>
            ))}
          </div>
        ) : null}

        {byWhose ? (
          <div className="space-y-1.5" data-field="title">
            <Label htmlFor="ev-whose">
              {kind === 'birthday' ? 'Whose birthday' : 'Whose anniversary'}
            </Label>
            <Input
              id="ev-whose"
              data-autofocus
              autoFocus={typePicked}
              value={whose}
              onChange={(e) => setWhose(e.target.value)}
              placeholder={kind === 'birthday' ? 'e.g. Jordan' : 'e.g. Mom and Dad'}
              {...fe.invalid('title')}
            />
            <FieldNote
              id={fe.noteId('title')}
              error={fe.get('title')}
              hint={whose.trim() ? `Shows as "${yearlyTitle(whose, kind as 'birthday' | 'anniversary')}".` : undefined}
            />
          </div>
        ) : (
          <div className="space-y-1.5" data-field="title">
            <Label htmlFor="ev-title">{kind === 'event' ? 'Title' : 'What'}</Label>
            <Input
              id="ev-title"
              data-autofocus
              autoFocus={typePicked}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={
                kind === 'appointment'
                  ? 'e.g. Dentist checkup'
                  : kind === 'reminder'
                    ? 'e.g. Take the recycling out'
                    : 'e.g. Family movie night'
              }
              {...fe.invalid('title')}
            />
            <FieldNote id={fe.noteId('title')} error={fe.get('title')} />
          </div>
        )}

        {kind === 'appointment' ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5" data-field="provider">
              <Label htmlFor="ev-provider">With</Label>
              <Input
                id="ev-provider"
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
                placeholder="e.g. Dr. Patel"
                {...fe.invalid('provider')}
              />
              <FieldNote id={fe.noteId('provider')} error={fe.get('provider')} />
            </div>
            <div className="space-y-1.5" data-field="phone">
              <Label htmlFor="ev-phone" className="flex items-center justify-between gap-2">
                Phone
                {phone.trim() ? (
                  <a
                    href={`tel:${phone.replace(/[^\d+]/g, '')}`}
                    className="flex items-center gap-1 text-xs font-normal text-primary hover:underline"
                  >
                    <PhoneIcon className="size-3" /> Call
                  </a>
                ) : null}
              </Label>
              <Input
                id="ev-phone"
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                placeholder="optional"
                {...fe.invalid('phone')}
              />
              <FieldNote id={fe.noteId('phone')} error={fe.get('phone')} />
            </div>
          </div>
        ) : null}

        {yearly ? null : (
        <label className="flex items-center gap-2 text-sm" data-field="allDay">
          <input
            type="checkbox"
            className="size-4 rounded border-input"
            checked={allDay}
            onChange={(e) => {
              setAllDay(e.target.checked);
              // Keep the reminder when the other kind offers it too.
              const choices: readonly number[] = e.target.checked ? ALL_DAY_REMINDERS : TIMED_REMINDERS;
              if (reminder && !choices.includes(Number(reminder))) setReminder('');
            }}
          />
          All day
        </label>
        )}
        <FieldNote id={fe.noteId('allDay')} error={fe.get('allDay')} />
        {allDay && !yearly ? (
          <p className="text-xs text-muted-foreground">
            Times are set automatically - starts at 00:00
            {endDate ? ' and ends at 23:59' : ''}.
          </p>
        ) : null}

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5" data-field="startAt">
            <Label htmlFor="ev-start-date">
              {yearly || kind === 'reminder' ? 'Date' : 'Starts'}
            </Label>
            <Input
              id="ev-start-date"
              type="date"
              value={startDate}
              onChange={(e) => changeStartDate(e.target.value)}
              {...fe.invalid('startAt')}
            />
            <FieldNote id={fe.noteId('startAt')} error={fe.get('startAt')} />
          </div>
          {!allDay ? (
            <div className="space-y-1.5" data-field="startAt">
              <Label htmlFor="ev-start-time">{kind === 'reminder' ? 'Time' : 'Start time'}</Label>
              <Input
                id="ev-start-time"
                type="time"
                value={startTime}
                onChange={(e) => setStartTime(e.target.value)}
                {...fe.invalid('startAt')}
              />
            </div>
          ) : null}
          {yearly ? (
            <div className="space-y-1.5" data-field="sinceYear">
              <Label htmlFor="ev-year">
                {kind === 'birthday' ? 'Year born (optional)' : 'Year it began (optional)'}
              </Label>
              <Input
                id="ev-year"
                type="number"
                inputMode="numeric"
                min={1900}
                max={new Date().getFullYear()}
                value={sinceYear}
                onChange={(e) => setSinceYear(e.target.value)}
                placeholder="e.g. 2014"
                {...fe.invalid('sinceYear')}
              />
              <FieldNote
                id={fe.noteId('sinceYear')}
                error={fe.get('sinceYear')}
                hint={kind === 'birthday' ? 'Shows the age it turns.' : 'Shows how many years.'}
              />
            </div>
          ) : null}
          {yearly || kind === 'reminder' ? null : (
          <div className="space-y-1.5" data-field="endAt">
            <Label htmlFor="ev-end-date">Ends (optional)</Label>
            <Input
              id="ev-end-date"
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              {...fe.invalid('endAt')}
            />
            <FieldNote id={fe.noteId('endAt')} error={fe.get('endAt')} />
          </div>
          )}
          {!allDay && endDate && !yearly && kind !== 'reminder' ? (
            <div className="space-y-1.5" data-field="endAt">
              <Label htmlFor="ev-end-time">End time</Label>
              <Input
                id="ev-end-time"
                type="time"
                value={endTime}
                onChange={(e) => setEndTime(e.target.value)}
                {...fe.invalid('endAt')}
              />
            </div>
          ) : null}
          {endBeforeStart ? (
            <p className="text-xs text-destructive sm:col-span-2" role="alert">
              End must be on or after the start.
            </p>
          ) : null}
        </div>

        {yearly || kind === 'reminder' ? null : (
        <div className="space-y-1.5" data-field="location">
          <Label htmlFor="ev-location" className="flex items-center gap-1.5">
            <MapPin className="size-3.5" /> Location
          </Label>
          <Input
            id="ev-location"
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            placeholder="optional"
            {...fe.invalid('location')}
          />
          <FieldNote id={fe.noteId('location')} error={fe.get('location')} />
        </div>
        )}

        {kind === 'reminder' ? (
          <p className="flex items-start gap-1.5 text-xs text-muted-foreground" data-field="reminderMinutes">
            <BellRing className="mt-0.5 size-3.5 shrink-0" />
            Goes off at this time for the people picked below and for whoever made it,
            up to 15 minutes late.
          </p>
        ) : (
        <div className="space-y-1.5" data-field="reminderMinutes">
          <Label htmlFor="ev-reminder" className="flex items-center gap-1.5">
            <BellRing className="size-3.5" /> Remind
          </Label>
          <Select
            id="ev-reminder"
            value={reminder}
            onChange={(e) => setReminder(e.target.value)}
            {...fe.invalid('reminderMinutes')}
          >
            <option value="">No reminder</option>
            {reminderChoices.map((m) => (
              <option key={m} value={String(m)}>
                {REMINDER_LABELS[allDay ? 'allDay' : 'timed'][m]}
              </option>
            ))}
          </Select>
          <FieldNote
            id={fe.noteId('reminderMinutes')}
            error={fe.get('reminderMinutes')}
            hint={
              reminder
                ? 'Goes to the people picked below and whoever made it. It can arrive up to 15 minutes late.'
                : undefined
            }
          />
        </div>
        )}

        {/* Every repeat field comes back as "recurrence"; editing any of them clears it. */}
        {yearly ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-field="recurrence">
            <Repeat className="size-3.5" /> Repeats every year on this date.
          </p>
        ) : (
        <div className="grid gap-3 sm:grid-cols-2" data-field="recurrence">
          <div className="space-y-1.5">
            <Label htmlFor="ev-repeat" className="flex items-center gap-1.5">
              <Repeat className="size-3.5" /> Repeats
            </Label>
            <Select
              id="ev-repeat"
              value={repeat}
              onChange={(e) => setRepeat(e.target.value as Repeat)}
              {...fe.invalid('recurrence')}
            >
              <option value="none">Does not repeat</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
              <option value="yearly">Yearly</option>
            </Select>
            <FieldNote id={fe.noteId('recurrence')} error={fe.get('recurrence')} />
          </div>
          {repeat !== 'none' ? (
            <div className="space-y-1.5">
              {/* Reads as a sentence, "Every [2] weeks", so the unit is by the box. */}
              <Label htmlFor="ev-interval">How often</Label>
              <div className="flex items-center gap-2 text-sm">
                <span>Every</span>
                <Input
                  id="ev-interval"
                  type="number"
                  min={1}
                  max={365}
                  // Empty while it's being retyped (saving reads that as 1):
                  // snapping back to 1 turned "clear, then 2" into 12.
                  value={interval || ''}
                  onChange={(e) => setInterval(Number(e.target.value) || 0)}
                  className="w-20"
                  {...fe.invalid('recurrence')}
                />
                <span>
                  {repeat === 'daily'
                    ? interval === 1 ? 'day' : 'days'
                    : repeat === 'weekly'
                      ? interval === 1 ? 'week' : 'weeks'
                      : repeat === 'monthly'
                        ? interval === 1 ? 'month' : 'months'
                        : interval === 1 ? 'year' : 'years'}
                </span>
              </div>
            </div>
          ) : null}
          {repeat === 'weekly' ? (
            <div className="space-y-1.5 sm:col-span-2">
              <Label>On days (optional)</Label>
              <div className="flex flex-wrap items-center gap-1.5">
                {WEEKDAY_PILLS.map((label, day) => (
                  <button
                    key={day}
                    type="button"
                    onClick={() => setWeekdays((p) => toggleIn(p, day))}
                    aria-pressed={weekdays.includes(day)}
                    className={`size-9 rounded-md border text-sm font-medium transition-colors ${
                      weekdays.includes(day)
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-input hover:bg-accent'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {repeat === 'monthly' ? (
            <div className="space-y-1.5 sm:col-span-2">
              <Label>On days of month (optional)</Label>
              <div className="grid grid-cols-7 gap-1.5 sm:grid-cols-10">
                {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                  <button
                    key={day}
                    type="button"
                    onClick={() => setMonthdays((p) => toggleIn(p, day))}
                    aria-pressed={monthdays.includes(day)}
                    className={`size-8 rounded-md border text-xs font-medium transition-colors ${
                      monthdays.includes(day)
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-input hover:bg-accent'
                    }`}
                  >
                    {day}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {repeat !== 'none' ? (
            <div className="space-y-1.5">
              <Label htmlFor="ev-until">Ends on (optional)</Label>
              <Input
                id="ev-until"
                type="date"
                value={until}
                onChange={(e) => setUntil(e.target.value)}
                {...fe.invalid('recurrence')}
              />
            </div>
          ) : null}
        </div>
        )}
        {yearly ? <FieldNote id={fe.noteId('recurrence')} error={fe.get('recurrence')} /> : null}

        {members.length > 0 ? (
          <div className="space-y-1.5" data-field="attendeeIds">
            <Label className="flex items-center gap-1.5">
              <Users className="size-3.5" />
              {kind === 'appointment'
                ? 'For'
                : yearly
                  ? 'Who to tell'
                  : kind === 'reminder'
                    ? 'Who to remind'
                    : 'Attendees'}
            </Label>
            <FieldNote id={fe.noteId('attendeeIds')} error={fe.get('attendeeIds')} />
            <div className="flex flex-wrap gap-2">
              {members.map((m) => {
                const on = attendees.has(m.id);
                return (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => toggleAttendee(m.id)}
                    aria-pressed={on}
                    className={`rounded-full border px-3 py-1 text-sm transition-colors ${
                      on
                        ? 'border-transparent bg-primary text-primary-foreground'
                        : 'border-border text-muted-foreground hover:bg-accent'
                    }`}
                  >
                    {m.name}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        {kind === 'reminder' ? null : (
        <div className="space-y-1.5" data-field="description">
          <Label htmlFor="ev-desc">{kind === 'appointment' ? 'Bring or notes' : 'Notes'}</Label>
          <Textarea
            id="ev-desc"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={kind === 'appointment' ? 'e.g. insurance card, list of questions' : 'optional'}
            {...fe.invalid('description')}
          />
          <FieldNote id={fe.noteId('description')} error={fe.get('description')} />
        </div>
        )}
      </fieldset>
      </form>
    </Dialog>

    <ConfirmDialog
      open={confirmDelete}
      onClose={() => setConfirmDelete(false)}
      onConfirm={() => {
        setConfirmDelete(false);
        remove.mutate(undefined);
      }}
      title={`Delete ${KIND_LABELS[kind].toLowerCase()}`}
      description={`Delete "${occurrence?.title ?? ''}"?`}
      confirmLabel="Delete"
      destructive
    />

    {scopeFor ? (
      <ScopeDialog
        mode={scopeFor}
        // A new repeat can't apply to a single date.
        thisDisabled={scopeFor === 'save' && repeatEdited}
        resetsChanges={scopeFor === 'save' && (timeEdited || repeatEdited)}
        onClose={() => setScopeFor(null)}
        onPick={(scope) => {
          setScopeFor(null);
          if (scopeFor === 'save') save.mutate(scope);
          else remove.mutate(scope);
        }}
      />
    ) : null}
    </>
  );
}

const SCOPE_OPTIONS: { value: Scope; label: string }[] = [
  { value: 'this', label: 'This event' },
  { value: 'following', label: 'This and following events' },
  { value: 'all', label: 'All events' },
];

/** "Which dates?" for saving or deleting one date of a repeating event. */
function ScopeDialog({
  mode,
  thisDisabled,
  resetsChanges,
  onClose,
  onPick,
}: {
  mode: 'save' | 'delete';
  thisDisabled: boolean;
  /** The edit moves the time or changes the repeat. */
  resetsChanges: boolean;
  onClose: () => void;
  onPick: (scope: Scope) => void;
}) {
  const [scope, setScope] = useState<Scope>(thisDisabled ? 'following' : 'this');
  const name = useId();
  return (
    <Dialog
      open
      onClose={onClose}
      title={mode === 'save' ? 'Save repeating event' : 'Delete repeating event'}
      description={
        mode === 'save'
          ? 'Which dates should the change apply to?'
          : 'Which dates should be deleted?'
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={mode === 'delete' ? 'destructive' : 'default'}
            onClick={() => onPick(scope)}
          >
            {mode === 'save' ? 'Save' : 'Delete'}
          </Button>
        </>
      }
    >
      <div role="radiogroup" className="space-y-2">
        {SCOPE_OPTIONS.map((o) => {
          const disabled = o.value === 'this' && thisDisabled;
          return (
            <label
              key={o.value}
              className={`flex items-start gap-2 rounded-md border border-border px-3 py-2 text-sm ${
                disabled ? 'opacity-50' : 'cursor-pointer hover:bg-accent/40'
              }`}
            >
              <input
                type="radio"
                name={name}
                className="mt-0.5 size-4"
                value={o.value}
                checked={scope === o.value}
                disabled={disabled}
                onChange={() => setScope(o.value)}
              />
              <span>
                {o.label}
                {disabled ? (
                  <span className="block text-xs text-muted-foreground">
                    A new repeat can only apply to this and later dates.
                  </span>
                ) : null}
                {o.value !== 'this' && resetsChanges ? (
                  <span className="block text-xs text-muted-foreground">
                    Dates you changed one at a time
                    {o.value === 'following' ? ' from here on' : ''} go back to
                    following the series.
                  </span>
                ) : null}
              </span>
            </label>
          );
        })}
      </div>
    </Dialog>
  );
}
