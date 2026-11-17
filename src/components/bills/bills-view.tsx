'use client';

import type * as React from 'react';
import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CalendarClock,
  CalendarDays,
  CheckCircle2,
  ChevronDown,
  Copy,
  CreditCard,
  Loader2,
  Plus,
  Receipt,
  Repeat,
  Trash2,
  UserCog,
  UserMinus,
  UserPlus,
} from 'lucide-react';
import type { BillDTO, MemberDTO } from '@/lib/types';
import {
  canAssignBills,
  canClaimBills,
  canModify,
  hasAnyAccess,
  type PageAccess,
} from '@/lib/permissions';
import { BILL_STATUS_LABELS, type BillKind, type BillStatus } from '@/lib/enums';
import {
  dateKey,
  formatDueDate,
  formatMoney,
  sharedCurrency,
  isDueWithinDays,
  isOverdue,
  zonedInstant,
} from '@/lib/format';
import { apiFetch, ApiError } from '@/lib/api';
import { useFieldErrors } from '@/lib/use-field-errors';
import { FieldNote } from '@/components/ui/field-note';
import { toast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Dialog } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { StatCard } from '@/components/dashboard/stat-card';
import { EmptyState } from '@/components/empty-state';
import { PaymentDialog } from '@/components/bills/payment-dialog';
import { balanceLeft } from '@/components/bills/payment-amounts';
import { useHouseholdZone } from '@/components/household-zone';

const KEY = ['bills'];
// 'interval' = every N days (the API allows it; imported bills can use it).
type Repeat = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'interval';

// Suggestions for a bill's or subscription's type (the category; anything
// else can still be typed).
const CATEGORY_SUGGESTIONS: Record<BillKind, string[]> = {
  bill: ['Electric', 'Gas', 'Water', 'Sewer and trash', 'Internet and cable', 'Phone', 'Rent or mortgage', 'Insurance', 'Other'],
  subscription: ['Streaming', 'Music', 'Software', 'AI', 'Gaming', 'Membership', 'News', 'Cloud storage', 'Other'],
};

// How many paid bills the disclosure shows before "Show all (N)".
const PAID_PREVIEW = 12;

// A date input's day as a stored instant: 12:00 in the household's zone, how
// a date with no time is marked (isDateOnly), whatever zone the device is in.
const noonIn = (date: string, timeZone?: string) => zonedInstant(date, '12:00', timeZone).toISOString();

const WEEKDAY_LABELS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

// RecurrenceDTO carries byWeekday/byMonthday as comma-delimited strings.
function parseList(value: string | null | undefined): number[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n));
}

function toggleIn(list: number[], value: number): number[] {
  return list.includes(value)
    ? list.filter((d) => d !== value)
    : [...list, value];
}

/**
 * POST /api/bills payload cloning a bill's descriptive fields (shared with the
 * detail page's Duplicate action). Payments, status, and email-linkage fields
 * (reference/invoiceNo/…) intentionally aren't copied; recurring bills start at
 * their next occurrence. 'cron' rules can't round-trip through the creation
 * schema, so the copy of such a bill is one-off.
 */
export function duplicateBillPayload(bill: BillDTO) {
  const byWeekday = parseList(bill.recurrence?.byWeekday);
  const byMonthday = parseList(bill.recurrence?.byMonthday);
  const recurrence =
    bill.recurrence && bill.recurrence.kind !== 'cron'
      ? {
          kind: bill.recurrence.kind,
          interval: bill.recurrence.interval,
          timezone: bill.recurrence.timezone,
          until: bill.recurrence.until,
          ...(byWeekday.length > 0 ? { byWeekday } : {}),
          ...(byMonthday.length > 0 ? { byMonthday } : {}),
        }
      : undefined;
  return {
    kind: bill.kind,
    website: bill.website,
    name: `${bill.name} (copy)`.slice(0, 160),
    amount: bill.amount,
    currency: bill.currency,
    dueDate: bill.recurrence?.nextRunAt ?? bill.dueDate,
    category: bill.category,
    autoPay: bill.autoPay,
    notes: bill.notes,
    assignedUserId: bill.assignee?.id ?? null,
    recurrence,
  };
}

/**
 * What a repeating bill costs a month on average: yearly / 12, every 2 months
 * / 2, weekly x 52 / 12. A one-off counts nothing.
 */
export function monthlyCost(b: Pick<BillDTO, 'amount' | 'recurrence'>): number {
  const r = b.recurrence;
  if (!r) return 0;
  const every = Math.max(1, r.interval);
  switch (r.kind) {
    case 'yearly':
      return b.amount / (12 * every);
    case 'monthly':
      return b.amount / every;
    case 'weekly':
      return (b.amount * 52) / 12 / every;
    case 'daily':
    case 'interval':
      return (b.amount * 365) / 12 / every;
    default:
      return 0;
  }
}

/** Amount still owed on a bill (balance minus payments already applied). */
const outstanding = (b: BillDTO) => Math.max(0, b.amount - b.paidTotal);
const sum = (bills: BillDTO[], f: (b: BillDTO) => number) =>
  bills.reduce((acc, b) => acc + f(b), 0);

export function BillsView({
  initialBills,
  members,
  access,
  userId,
  role,
  paidThisMonth,
}: {
  initialBills: BillDTO[];
  members: MemberDTO[];
  /** The viewer's Bills access (Members → Permissions). */
  access: PageAccess;
  userId: string;
  /** The viewer's role: adults and up claim bills, the head assigns them. */
  role: string;
  paidThisMonth: number;
}) {
  // The rest of what a bill row needs to show its buttons.
  const viewer: Viewer = { access, userId, role, members };
  const timeZone = useHouseholdZone();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<'new' | null>(null);
  const [showPaid, setShowPaid] = useState(false);
  const [showAllPaid, setShowAllPaid] = useState(false);
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [shownKind, setShownKind] = useState<BillKind | 'all'>('all');

  const { data: bills = [] } = useQuery({
    queryKey: KEY,
    queryFn: () => apiFetch<BillDTO[]>('/api/bills'),
    initialData: initialBills,
  });

  const unpaid = bills.filter((b) => b.status === 'unpaid');
  const paid = bills.filter((b) => b.status === 'paid');
  const overdue = unpaid.filter((b) => isOverdue(b.dueDate, timeZone));
  const upcoming = unpaid.filter((b) => !isOverdue(b.dueDate, timeZone));

  const dueThisWeek = upcoming.filter((b) => isDueWithinDays(b.dueDate, 7, timeZone));

  // Stats always cover every bill; only the buckets below honor the filters.
  // Totals take the bills' own currency when they all share one.
  const totalsCurrency = sharedCurrency(bills.map((b) => b.currency));
  const totalDue = sum(unpaid, outstanding);
  const overdueTotal = sum(overdue, outstanding);
  const dueThisWeekTotal = sum(dueThisWeek, outstanding);

  const categories = [...new Set(bills.map((b) => b.category))]
    .filter((c): c is string => !!c)
    .sort();
  const subscriptions = bills.filter((b) => b.kind === 'subscription');
  const subscriptionsMonthly = sum(subscriptions, monthlyCost);
  const query = search.trim().toLowerCase();
  const filtersActive = query !== '' || category !== '' || shownKind !== 'all';
  const matchesFilters = (b: BillDTO) =>
    (!query || b.name.toLowerCase().includes(query)) &&
    (!category || b.category === category) &&
    (shownKind === 'all' || b.kind === shownKind);
  const shownOverdue = overdue.filter(matchesFilters);
  const shownUpcoming = upcoming.filter(matchesFilters);
  const shownPaid = paid.filter(matchesFilters);

  const onSaved = () => {
    void queryClient.invalidateQueries({ queryKey: KEY });
    setEditing(null);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Bills &amp; expenses</h1>
          <p className="text-sm text-muted-foreground">
            {unpaid.length} unpaid · {formatMoney(totalDue, totalsCurrency)} outstanding
            {subscriptions.length > 0
              ? ` · subscriptions ${formatMoney(subscriptionsMonthly, totalsCurrency)} a month`
              : ''}
          </p>
        </div>
        {access.create ? (
          <Button onClick={() => setEditing('new')}>
            <Plus /> New bill
          </Button>
        ) : null}
      </div>

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Outstanding" value={formatMoney(totalDue, totalsCurrency)} icon={Receipt} />
        <StatCard
          label="Overdue"
          value={formatMoney(overdueTotal, totalsCurrency)}
          icon={AlertTriangle}
          tone={overdue.length > 0 ? 'danger' : 'default'}
        />
        <StatCard
          label="Due this week"
          value={formatMoney(dueThisWeekTotal, totalsCurrency)}
          icon={CalendarClock}
          tone={dueThisWeek.length > 0 ? 'warning' : 'default'}
        />
        <StatCard
          label="Paid this month"
          value={formatMoney(paidThisMonth, totalsCurrency)}
          icon={CheckCircle2}
          tone="success"
        />
      </div>

      {bills.length === 0 ? (
        <EmptyState
          icon={Receipt}
          title="No bills yet"
          description="Track recurring bills and one-off expenses here."
        />
      ) : (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center gap-2">
            <div role="group" aria-label="Show" className="flex rounded-md border border-border p-0.5">
              {(['all', 'bill', 'subscription'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={shownKind === k}
                  onClick={() => setShownKind(k)}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    shownKind === k
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {k === 'all' ? 'All' : k === 'bill' ? 'Bills' : 'Subscriptions'}
                </button>
              ))}
            </div>
            <Input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search bills…"
              aria-label="Search bills by name"
              className="w-full sm:max-w-xs"
            />
            <Select
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              aria-label="Filter by category"
              className="w-auto"
            >
              <option value="">All categories</option>
              {categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </Select>
          </div>

          {filtersActive &&
          shownOverdue.length + shownUpcoming.length + shownPaid.length === 0 ? (
            <p className="px-1 text-sm text-muted-foreground">
              No bills match your filters.
            </p>
          ) : (
            <>
              {shownOverdue.length > 0 ? (
                <Section title="Overdue" count={shownOverdue.length}>
                  <BillList bills={shownOverdue} viewer={viewer} />
                </Section>
              ) : null}

              <Section title="Upcoming" count={shownUpcoming.length}>
                {shownUpcoming.length > 0 ? (
                  <BillList bills={shownUpcoming} viewer={viewer} />
                ) : (
                  <p className="px-1 text-sm text-muted-foreground">
                    Nothing due - you&apos;re all caught up.
                  </p>
                )}
              </Section>

              {shownPaid.length > 0 ? (
                <div>
                  <button
                    type="button"
                    aria-expanded={showPaid}
                    onClick={() => setShowPaid((v) => !v)}
                    className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
                  >
                    <ChevronDown
                      className={`size-4 transition-transform ${showPaid ? '' : '-rotate-90'}`}
                    />
                    Paid ({shownPaid.length})
                  </button>
                  {showPaid ? (
                    <div className="mt-3 space-y-3">
                      <BillList
                        bills={
                          showAllPaid ? shownPaid : shownPaid.slice(0, PAID_PREVIEW)
                        }
                        viewer={viewer}
                      />
                      {!showAllPaid && shownPaid.length > PAID_PREVIEW ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setShowAllPaid(true)}
                        >
                          Show all ({shownPaid.length})
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>
      )}

      {editing !== null ? (
        <BillDialog
          bill={null}
          members={members}
          onClose={() => setEditing(null)}
          onSaved={onSaved}
        />
      ) : null}
    </div>
  );
}

function Section({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-3">
      <h2 className="text-sm font-medium text-muted-foreground">
        {title} ({count})
      </h2>
      {children}
    </section>
  );
}

/** Who is looking at the list: what their bill rows let them do. */
type Viewer = {
  access: PageAccess;
  userId: string;
  role: string;
  members: MemberDTO[];
};

function BillList({ bills, viewer }: { bills: BillDTO[]; viewer: Viewer }) {
  return (
    <ul className="space-y-2">
      {bills.map((bill) => (
        <BillRow key={bill.id} bill={bill} viewer={viewer} />
      ))}
    </ul>
  );
}

function BillRow({ bill, viewer }: { bill: BillDTO; viewer: Viewer }) {
  const { access, userId, role, members } = viewer;
  const timeZone = useHouseholdZone();
  const router = useRouter();
  // Paying and duplicating add records (Add); deleting follows own vs. others'.
  const canDelete = canModify(access, 'delete', bill.createdById, userId);
  // The head assigns and reassigns any bill (that covers taking one too);
  // anyone else adult or above claims one nobody has, or unclaims their own.
  const canAssign = canAssignBills(role);
  const claimable =
    !canAssign && canClaimBills(role) && hasAnyAccess(access, 'bills') &&
    (!bill.assignee || bill.assignee.id === userId);
  const queryClient = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [paying, setPaying] = useState(false);
  const [assigning, setAssigning] = useState(false);

  // Also re-render the server component - the "Paid this month" stat is a
  // server prop and would go stale on invalidation alone.
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: KEY });
    router.refresh();
  };

  const remove = useMutation({
    mutationFn: () =>
      apiFetch<{ id: string }>('/api/bills/delete', {
        method: 'POST',
        body: JSON.stringify({ id: bill.id }),
      }),
    onSuccess: () => {
      toast.success('Bill deleted');
      refresh();
    },
  });

  const duplicate = useMutation({
    mutationFn: () =>
      apiFetch<BillDTO>('/api/bills', {
        method: 'POST',
        body: JSON.stringify(duplicateBillPayload(bill)),
      }),
    onSuccess: () => {
      toast.success('Bill duplicated');
      refresh();
    },
  });

  const claim = useMutation({
    mutationFn: (assignedUserId: string | null) => assignBillRequest(bill.id, assignedUserId),
    onSuccess: (_bill, assignedUserId) => {
      toast.success(assignedUserId ? 'Bill claimed' : 'Bill unclaimed');
      refresh();
    },
    // Someone else may have claimed it first: say so and show who has it now.
    onError: (err) => {
      toast.error(err instanceof ApiError ? err.message : "Couldn't change who has this bill");
      refresh();
    },
  });

  const overdue = bill.status === 'unpaid' && isOverdue(bill.dueDate, timeZone);
  const partial =
    bill.status === 'unpaid' && bill.paidTotal > 0 && bill.paidTotal < bill.amount;
  const statusVariant =
    bill.status === 'paid' ? 'success' : overdue ? 'destructive' : 'warning';
  const statusLabel = overdue
    ? 'Overdue'
    : partial
      ? 'Partial'
      : (BILL_STATUS_LABELS[bill.status as BillStatus] ?? bill.status);
  const pct =
    bill.amount > 0 ? Math.min(100, Math.round((bill.paidTotal / bill.amount) * 100)) : 0;

  return (
    <li className="relative flex flex-wrap items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 transition-colors hover:bg-muted/40">
      {/* Stretched link makes the whole row navigate; action buttons sit above it. */}
      <Link
        href={`/bills/${bill.id}`}
        className="absolute inset-0 rounded-lg"
        aria-label={`View ${bill.name}`}
      />

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {bill.kind === 'subscription' ? (
            <CreditCard className="size-3.5 shrink-0 text-muted-foreground" aria-label="Subscription" />
          ) : null}
          <p className="truncate font-medium">{bill.name}</p>
          {bill.recurrence ? (
            <Repeat className="size-3.5 shrink-0 text-muted-foreground" aria-label="Repeats" />
          ) : null}
          {bill.onCalendar ? (
            <CalendarDays className="size-3.5 shrink-0 text-muted-foreground" aria-label="On the calendar" />
          ) : null}
          {bill.source === 'email' || bill.source === 'paperless' ? (
            <Badge variant="secondary" className="text-[10px]">
              {bill.source === 'paperless' ? 'Paperless' : 'Email'}
            </Badge>
          ) : null}
          {bill.autoPay ? (
            <Badge variant="secondary" className="text-[10px]">
              Auto-pay
            </Badge>
          ) : null}
        </div>
        <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <CalendarClock className="size-3.5" />
          {bill.dueDate ? formatDueDate(bill.dueDate, timeZone) : 'No due date'}
          {bill.category ? ` · ${bill.category}` : ''}
          {bill.assignee ? ` · ${bill.assignee.name}` : ''}
        </p>
        {partial ? (
          <p className="mt-1 text-xs text-muted-foreground">
            Paid {formatMoney(bill.paidTotal, bill.currency)} of{' '}
            {formatMoney(bill.amount, bill.currency)} · {pct}%
          </p>
        ) : null}
      </div>

      {/* Part paid: the headline figure is what's still owed; the full amount
          stays in the "Paid ... of ..." line above. */}
      {partial ? (
        <span className="flex flex-col items-end leading-tight">
          <span className="font-semibold tabular-nums">
            {formatMoney(balanceLeft(bill), bill.currency)}
          </span>
          <span className="text-xs text-muted-foreground">left to pay</span>
        </span>
      ) : (
        <span className="text-right font-semibold tabular-nums">
          {formatMoney(bill.amount, bill.currency)}
        </span>
      )}
      <Badge variant={statusVariant}>{statusLabel}</Badge>

      {access.create || canDelete || canAssign || claimable ? (
        <div className="relative z-10 flex items-center gap-1">
          {access.create && bill.status === 'unpaid' ? (
            <Button variant="outline" size="sm" onClick={() => setPaying(true)}>
              <CheckCircle2 />
              Mark paid
            </Button>
          ) : null}
          {claimable ? (
            <Button
              variant={bill.assignee ? 'ghost' : 'outline'}
              size="sm"
              disabled={claim.isPending}
              onClick={() => claim.mutate(bill.assignee ? null : userId)}
            >
              {claim.isPending ? (
                <Loader2 className="animate-spin" />
              ) : bill.assignee ? (
                <UserMinus />
              ) : (
                <UserPlus />
              )}
              {bill.assignee ? 'Unclaim' : 'Claim'}
            </Button>
          ) : null}
          {canAssign ? (
            <Button variant="outline" size="sm" onClick={() => setAssigning(true)}>
              <UserCog />
              {bill.assignee ? 'Reassign' : 'Assign'}
            </Button>
          ) : null}
          {access.create ? (
            <Button
              variant="ghost"
              size="icon"
              className="size-9 text-muted-foreground"
              aria-label={`Duplicate ${bill.name}`}
              disabled={duplicate.isPending}
              onClick={() => duplicate.mutate()}
            >
              {duplicate.isPending ? <Loader2 className="animate-spin" /> : <Copy />}
            </Button>
          ) : null}
          {canDelete ? (
            <Button
              variant="ghost"
              size="icon"
              className="size-9 text-muted-foreground hover:text-destructive"
              aria-label={`Delete ${bill.name}`}
              disabled={remove.isPending}
              onClick={() => setConfirmDelete(true)}
            >
              {remove.isPending ? <Loader2 className="animate-spin" /> : <Trash2 />}
            </Button>
          ) : null}
        </div>
      ) : null}

      {paying ? (
        <PaymentDialog
          bill={bill}
          onClose={() => setPaying(false)}
          onSaved={() => {
            setPaying(false);
            refresh();
          }}
        />
      ) : null}

      {assigning ? (
        <AssignBillDialog
          bill={bill}
          members={members}
          userId={userId}
          onClose={() => setAssigning(false)}
          onSaved={() => {
            setAssigning(false);
            refresh();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false);
          remove.mutate();
        }}
        title="Delete bill"
        description={`Delete "${bill.name}"? This can't be undone.`}
        confirmLabel="Delete"
        destructive
      />
    </li>
  );
}

/** Set who has a bill (null: nobody). The server decides who may (assignBill). */
function assignBillRequest(id: string, assignedUserId: string | null) {
  return apiFetch<BillDTO>('/api/bills/assign', {
    method: 'POST',
    body: JSON.stringify({ id, assignedUserId }),
  });
}

/** The head's Assign / Reassign: pick who has the bill, or nobody. */
function AssignBillDialog({
  bill,
  members,
  userId,
  onClose,
  onSaved,
}: {
  bill: BillDTO;
  members: MemberDTO[];
  userId: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const current = bill.assignee?.id ?? '';
  const [assignedUserId, setAssignedUserId] = useState(current);
  const [error, setError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: () => assignBillRequest(bill.id, assignedUserId || null),
    onSuccess: () => {
      const name = members.find((m) => m.id === assignedUserId)?.name;
      toast.success(name ? `Bill assigned to ${name}` : 'Bill unassigned');
      onSaved();
    },
    onError: (err) => setError(err instanceof ApiError ? err.message : "Couldn't assign the bill"),
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={bill.assignee ? 'Reassign bill' : 'Assign bill'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="assign-bill-form"
            disabled={save.isPending || assignedUserId === current}
          >
            {save.isPending ? <Loader2 className="animate-spin" /> : null}
            Save
          </Button>
        </>
      }
    >
      <form
        id="assign-bill-form"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!save.isPending && assignedUserId !== current) save.mutate();
        }}
      >
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <div className="space-y-1.5">
          <Label htmlFor="assign-bill-member">Who pays “{bill.name}”</Label>
          <Select
            id="assign-bill-member"
            data-autofocus
            value={assignedUserId}
            onChange={(e) => setAssignedUserId(e.target.value)}
          >
            <option value="">Nobody</option>
            {members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.id === userId ? `${m.name} (you)` : m.name}
              </option>
            ))}
          </Select>
        </div>
      </form>
    </Dialog>
  );
}

export function BillDialog({
  bill,
  members,
  onClose,
  onSaved,
  kind: newKind = 'bill',
  defaultDate,
  onCalendar,
  typePicker,
}: {
  bill: BillDTO | null;
  members: MemberDTO[];
  onClose: () => void;
  onSaved: () => void;
  /** A new one's kind (the calendar's type picker chooses it). */
  kind?: BillKind;
  /** A new one's due date (YYYY-MM-DD), the calendar day it was made on. */
  defaultDate?: string;
  /** Made on the calendar: it goes on the calendar as it's saved. */
  onCalendar?: boolean;
  /** The calendar's type picker, in place of the Bill / Subscription switch;
   *  it switches this form's kind, or leaves it for an event. */
  typePicker?: (kind: BillKind, setKind: (kind: BillKind) => void) => React.ReactNode;
}) {
  // A service to the home or an extra; an existing one can be switched.
  const [kind, setKind] = useState<BillKind>(bill?.kind ?? newKind);
  const sub = kind === 'subscription';
  // Dates are read and written in the household's zone (Settings).
  const timeZone = useHouseholdZone();
  const [name, setName] = useState(bill?.name ?? '');
  const [amount, setAmount] = useState(bill ? String(bill.amount) : '');
  const [dueDate, setDueDate] = useState(
    bill?.dueDate ? dateKey(bill.dueDate, timeZone) : (defaultDate ?? ''),
  );
  const [website, setWebsite] = useState(bill?.website ?? '');
  const [accountNo, setAccountNo] = useState(bill?.accountNo ?? '');
  const [trialEndsAt, setTrialEndsAt] = useState(
    bill?.trialEndsAt ? dateKey(bill.trialEndsAt, timeZone) : '',
  );
  const [category, setCategory] = useState(bill?.category ?? '');
  // A subscription renews by itself unless it's cancelled.
  const [autoPay, setAutoPay] = useState(bill?.autoPay ?? newKind === 'subscription');
  const [assignedUserId, setAssignedUserId] = useState(bill?.assignee?.id ?? '');
  const [notes, setNotes] = useState(bill?.notes ?? '');
  // Bills and subscriptions mostly come every month.
  const [repeat, setRepeat] = useState<Repeat>(
    bill ? ((bill.recurrence?.kind as Repeat) ?? 'none') : 'monthly',
  );
  const [interval, setInterval] = useState(bill?.recurrence?.interval ?? 1);
  const [weekdays, setWeekdays] = useState<number[]>(
    parseList(bill?.recurrence?.byWeekday),
  );
  const [monthdays, setMonthdays] = useState<number[]>(
    parseList(bill?.recurrence?.byMonthday),
  );
  const [until, setUntil] = useState(
    bill?.recurrence?.until ? dateKey(bill.recurrence.until, timeZone) : '',
  );
  const [error, setError] = useState<string | null>(null);
  // Which fields the server named; the reason is said in the alert at the top.
  const fe = useFieldErrors('bill');

  const save = useMutation({
    mutationFn: () => {
      const recurrence =
        repeat === 'none'
          ? bill
            ? null
            : undefined
          : {
              kind: repeat,
              interval: Math.max(1, interval),
              // The server uses the household's zone; this just says the same.
              timezone: timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
              until: until ? noonIn(until, timeZone) : null,
              // Day picks only count for a bill (a subscription doesn't show them).
              ...(repeat === 'weekly' && !sub && weekdays.length > 0
                ? { byWeekday: weekdays }
                : {}),
              ...(repeat === 'monthly' && !sub && monthdays.length > 0
                ? { byMonthday: monthdays }
                : {}),
            };
      const payload = {
        kind,
        website: website.trim() || null,
        // A bill's account number; a subscription's free trial.
        ...(sub ? {} : { accountNo: accountNo.trim() || null }),
        trialEndsAt: sub && trialEndsAt ? noonIn(trialEndsAt, timeZone) : null,
        ...(bill || !onCalendar ? {} : { onCalendar: true }),
        name: name.trim(),
        amount: Number(amount) || 0,
        dueDate: dueDate ? noonIn(dueDate, timeZone) : null,
        category: category.trim() || null,
        autoPay,
        notes: notes.trim() || null,
        assignedUserId: assignedUserId || null,
        recurrence,
      };
      return bill
        ? apiFetch('/api/bills/update', {
            method: 'POST',
            body: JSON.stringify({ id: bill.id, ...payload }),
          })
        : apiFetch('/api/bills', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
    },
    onSuccess: onSaved,
    onError: (err) => {
      setError(err instanceof ApiError ? err.message : 'Failed to save bill');
      fe.mark(err);
    },
  });

  const canSubmit = name.trim() && Number(amount) >= 0 && amount !== '';

  return (
    <Dialog
      open
      onClose={onClose}
      // A stray tap outside must not throw away the bill being typed.
      preventOutsideClose
      title={bill ? (sub ? 'Edit subscription' : 'Edit bill') : sub ? 'New subscription' : 'New bill'}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          {/* Lives outside the <form> element (Dialog footer), hence form="…". */}
          <Button
            type="submit"
            form="bill-form"
            disabled={save.isPending || !canSubmit}
          >
            {save.isPending ? <Loader2 className="animate-spin" /> : null}
            Save
          </Button>
        </>
      }
    >
      <form
        id="bill-form"
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit && !save.isPending) save.mutate();
        }}
        {...fe.formProps}
      >
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        {typePicker ? typePicker(kind, setKind) : (
          <div className="space-y-1.5" data-field="kind">
            <div role="radiogroup" aria-label="What it is" className="flex rounded-md border border-border p-0.5">
              {(['bill', 'subscription'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  role="radio"
                  aria-checked={kind === k}
                  onClick={() => setKind(k)}
                  className={`flex flex-1 items-center justify-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                    kind === k
                      ? 'bg-primary text-primary-foreground'
                      : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {k === 'bill' ? <Receipt className="size-3.5" /> : <CreditCard className="size-3.5" />}
                  {k === 'bill' ? 'Bill' : 'Subscription'}
                </button>
              ))}
            </div>
            <FieldNote
              id={fe.noteId('kind')}
              error={fe.get('kind')}
              hint={
                sub
                  ? 'Something extra: streaming, software, a membership.'
                  : 'A service to the home: power, gas, water, internet.'
              }
            />
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5" data-field="name">
            <Label htmlFor="bill-name">{sub ? 'Service' : 'Provider'}</Label>
            <Input
              id="bill-name"
              data-autofocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={sub ? 'e.g. Netflix' : 'e.g. Prairie Power & Light'}
              {...fe.invalid('name')}
            />
            <FieldNote id={fe.noteId('name')} error={fe.get('name')} />
          </div>
          <div className="space-y-1.5" data-field="amount">
            <Label htmlFor="bill-amount">{sub ? 'Price' : 'Amount due'}</Label>
            <Input
              id="bill-amount"
              type="number"
              min={0}
              step="0.01"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.00"
              {...fe.invalid('amount')}
            />
            <FieldNote
              id={fe.noteId('amount')}
              error={fe.get('amount')}
              hint={sub ? undefined : 'Changes each time? Put the usual amount and update it when the bill comes.'}
            />
          </div>
          <div className="space-y-1.5" data-field="dueDate">
            <Label htmlFor="bill-due">{sub ? 'Next charge' : 'Due date'}</Label>
            <Input
              id="bill-due"
              type="date"
              value={dueDate}
              onChange={(e) => setDueDate(e.target.value)}
              {...fe.invalid('dueDate')}
            />
            <FieldNote id={fe.noteId('dueDate')} error={fe.get('dueDate')} />
          </div>
          <div className="space-y-1.5" data-field="category">
            <Label htmlFor="bill-category">Type</Label>
            <Input
              id="bill-category"
              list="bill-category-options"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder={sub ? 'e.g. Streaming' : 'e.g. Electric'}
              {...fe.invalid('category')}
            />
            <datalist id="bill-category-options">
              {CATEGORY_SUGGESTIONS[kind].map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
            <FieldNote id={fe.noteId('category')} error={fe.get('category')} />
          </div>
          {sub ? (
            <div className="space-y-1.5" data-field="trialEndsAt">
              <Label htmlFor="bill-trial">Free trial ends (optional)</Label>
              <Input
                id="bill-trial"
                type="date"
                value={trialEndsAt}
                onChange={(e) => setTrialEndsAt(e.target.value)}
                {...fe.invalid('trialEndsAt')}
              />
              <FieldNote
                id={fe.noteId('trialEndsAt')}
                error={fe.get('trialEndsAt')}
                hint="The last day to cancel before it charges. You get a reminder 3 days before."
              />
            </div>
          ) : (
            <div className="space-y-1.5" data-field="accountNo">
              <Label htmlFor="bill-account">Account number (optional)</Label>
              <Input
                id="bill-account"
                value={accountNo}
                onChange={(e) => setAccountNo(e.target.value)}
                {...fe.invalid('accountNo')}
              />
              <FieldNote id={fe.noteId('accountNo')} error={fe.get('accountNo')} />
            </div>
          )}
          <div className="space-y-1.5" data-field="website">
            <Label htmlFor="bill-website">
              {sub ? 'Manage or cancel (link, optional)' : 'Pay online (link, optional)'}
            </Label>
            <Input
              id="bill-website"
              type="url"
              inputMode="url"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
              placeholder="https://"
              {...fe.invalid('website')}
            />
            <FieldNote id={fe.noteId('website')} error={fe.get('website')} />
          </div>
          <div className="space-y-1.5" data-field="assignedUserId">
            <Label htmlFor="bill-assignee">Responsible</Label>
            <Select
              id="bill-assignee"
              value={assignedUserId}
              onChange={(e) => setAssignedUserId(e.target.value)}
              {...fe.invalid('assignedUserId')}
            >
              <option value="">Unassigned</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </Select>
            <FieldNote id={fe.noteId('assignedUserId')} error={fe.get('assignedUserId')} />
          </div>
          {/* Every repeat field comes back as "recurrence"; editing any of them clears it. */}
          <div className="space-y-1.5" data-field="recurrence">
            <Label htmlFor="bill-repeat" className="flex items-center gap-1.5">
              <Repeat className="size-3.5" /> {sub ? 'Billing cycle' : 'Repeats'}
            </Label>
            <Select
              id="bill-repeat"
              value={repeat}
              onChange={(e) => setRepeat(e.target.value as Repeat)}
              {...fe.invalid('recurrence')}
            >
              <option value="none">Does not repeat</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="monthly">Monthly</option>
              <option value="yearly">Yearly</option>
              <option value="interval">Every few days</option>
            </Select>
            <FieldNote id={fe.noteId('recurrence')} error={fe.get('recurrence')} />
          </div>
          {/* Reads as a sentence, "Every [2] weeks", so the unit sits by the
              box instead of an "Every N weeks" label. */}
          {repeat !== 'none' ? (
            <div className="space-y-1.5" data-field="recurrence">
              <Label htmlFor="bill-interval">How often</Label>
              <div className="flex items-center gap-2 text-sm">
                <span>Every</span>
                <Input
                  id="bill-interval"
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
                  {repeat === 'weekly'
                    ? interval === 1 ? 'week' : 'weeks'
                    : repeat === 'monthly'
                      ? interval === 1 ? 'month' : 'months'
                      : repeat === 'yearly'
                        ? interval === 1 ? 'year' : 'years'
                        : interval === 1 ? 'day' : 'days'}
                </span>
              </div>
            </div>
          ) : null}
          {/* A subscription charges on its date; the day pickers are for bills. */}
          {repeat === 'weekly' && !sub ? (
            <div className="space-y-1.5 sm:col-span-2" data-field="recurrence">
              <Label>On days (optional)</Label>
              <div className="flex flex-wrap items-center gap-1.5">
                {WEEKDAY_LABELS.map((label, day) => (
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
          {repeat === 'monthly' && !sub ? (
            <div className="space-y-1.5 sm:col-span-2" data-field="recurrence">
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
            <div className="space-y-1.5" data-field="recurrence">
              <Label htmlFor="bill-until">Ends on (optional)</Label>
              <Input
                id="bill-until"
                type="date"
                value={until}
                onChange={(e) => setUntil(e.target.value)}
                {...fe.invalid('recurrence')}
              />
            </div>
          ) : null}
        </div>

        <label className="flex items-center gap-2 text-sm" data-field="autoPay">
          <input
            type="checkbox"
            className="size-4 rounded border-input"
            checked={autoPay}
            onChange={(e) => setAutoPay(e.target.checked)}
          />
          {sub ? 'Renews automatically' : 'Auto-pay enabled'}
        </label>
        <FieldNote id={fe.noteId('autoPay')} error={fe.get('autoPay')} />

        <div className="space-y-1.5" data-field="notes">
          <Label htmlFor="bill-notes">Notes</Label>
          <Textarea
            id="bill-notes"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="optional"
            {...fe.invalid('notes')}
          />
          <FieldNote id={fe.noteId('notes')} error={fe.get('notes')} />
        </div>
      </form>
    </Dialog>
  );
}
