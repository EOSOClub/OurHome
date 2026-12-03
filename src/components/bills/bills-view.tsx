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
  formatDueDate,
  formatMoney,
  sharedCurrency,
  isDueWithinDays,
  isOverdue,
} from '@/lib/format';
import { apiFetch, ApiError } from '@/lib/api';
import { toast } from '@/components/ui/toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Badge } from '@/components/ui/badge';
import { Dialog } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { StatCard } from '@/components/dashboard/stat-card';
import { EmptyState } from '@/components/empty-state';
import { BillDialog, parseList } from '@/components/bills/bill-dialog';
import { PaymentDialog } from '@/components/bills/payment-dialog';
import { balanceLeft } from '@/components/bills/payment-amounts';
import { useHouseholdZone } from '@/components/household-zone';

// The Bills page's entry into the browser ('use client' above). Only what the
// page renders is exported as a component here; the bill dialog lives in
// bill-dialog.tsx, which the calendar and the bill page use too.

const KEY = ['bills'];
// How many paid bills the disclosure shows before "Show all (N)".
const PAID_PREVIEW = 12;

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
