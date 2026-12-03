// The new or edit bill/subscription dialog, used by the Bills list, a bill's
// own page and the calendar. No 'use client' here: it is only ever imported by
// code that is already in the browser, and as an entry file its function
// props (onClose, onSaved, typePicker) would not be allowed.

import type * as React from 'react';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { CreditCard, Loader2, Receipt, Repeat } from 'lucide-react';
import type { BillDTO, MemberDTO } from '@/lib/types';
import type { BillKind } from '@/lib/enums';
import { dateKey, zonedInstant } from '@/lib/format';
import { apiFetch, ApiError } from '@/lib/api';
import { useFieldErrors } from '@/lib/use-field-errors';
import { FieldNote } from '@/components/ui/field-note';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Dialog } from '@/components/ui/dialog';
import { useHouseholdZone } from '@/components/household-zone';

// 'interval' = every N days (the API allows it; imported bills can use it).
type Repeat = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly' | 'interval';

// Suggestions for a bill's or subscription's type (the category; anything
// else can still be typed).
const CATEGORY_SUGGESTIONS: Record<BillKind, string[]> = {
  bill: ['Electric', 'Gas', 'Water', 'Sewer and trash', 'Internet and cable', 'Phone', 'Rent or mortgage', 'Insurance', 'Other'],
  subscription: ['Streaming', 'Music', 'Software', 'AI', 'Gaming', 'Membership', 'News', 'Cloud storage', 'Other'],
};

// A date input's day as a stored instant: 12:00 in the household's zone, how
// a date with no time is marked (isDateOnly), whatever zone the device is in.
const noonIn = (date: string, timeZone?: string) => zonedInstant(date, '12:00', timeZone).toISOString();

const WEEKDAY_LABELS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];

// RecurrenceDTO carries byWeekday/byMonthday as comma-delimited strings.
// Also used by duplicateBillPayload in bills-view.tsx.
export function parseList(value: string | null | undefined): number[] {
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
