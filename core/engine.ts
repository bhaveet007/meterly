/**
 * The billing engine for one tenant. It owns every rule: a host gives it rows,
 * runs a command, and persists the rows the command changed. It never reads a
 * real clock, network or random source, so the same inputs give the same books.
 */
import { region } from './region.ts';
import { sha256Hex, signPayload, checkSignature } from './hash.ts';
import { ONE, decText, dec, formatMinor, formatQty, minorToDec, mulInt, percentOf, toMinor } from './money.ts';
import type { Currency, Ratio } from './money.ts';
import { isUsage, rateUsage } from './pricing.ts';
import type { Component } from './pricing.ts';
import { Journal, Table } from './store.ts';
import type { Change, Row } from './store.ts';
import { DAY, HOUR, anchorAfter, floorHour, fmtDate, fmtRange, nextHour, nominalPeriod } from './time.ts';
import type * as T from './types.ts';

export class BillingError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const fail = (status: number, code: string, message: string): never => {
  throw new BillingError(status, code, message);
};

/** How long after a period ends its invoice waits for stragglers. */
export const GRACE = DAY;
/** Oldest event accepted, and how far ahead of the clock a sender may be. */
export const BACKFILL = 62 * DAY;
export const SKEW = 5 * 60_000;
/** Payment retries, in days after the first failure. */
export const RETRY_DAYS = [3, 7, 14, 21] as const;
/** Waits between webhook attempts, in minutes. */
export const BACKOFF_MIN = [1, 5, 30, 120, 480, 1440] as const;
const TRAFFIC_STEP = 8 * HOUR;

export interface EventInput {
  id: string;
  customerId: string;
  meter: string;
  ts: number;
  quantity: string;
  subject?: string;
}
export type IngestOutcome = 'accepted' | 'duplicate' | 'conflict' | 'rejected';
export interface IngestResult {
  id: string;
  outcome: IngestOutcome;
  timing?: T.EventTiming;
  reason?: string;
}

export type DraftLine = Omit<T.InvoiceLine, 'id' | 'invoiceId' | 'position'>;
export interface Segment {
  from: number;
  to: number;
  version: T.PlanVersion;
}
type Override = (v: T.PlanVersion) => { components: Component[]; rounding: T.PlanVersion['rounding'] } | undefined;

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);
export const sum = (xs: bigint[]): bigint => xs.reduce((a, b) => a + b, 0n);
export const amountDue = (i: T.Invoice): bigint =>
  i.status === 'void' ? 0n : i.total - i.balanceApplied - i.amountPaid - i.amountCredited;
export const counts = (e: T.UsageEvent, afterSeq: number, cutoffSeq: number): boolean =>
  e.seq > afterSeq && e.seq <= cutoffSeq && (e.voidedSeq === null || e.voidedSeq > cutoffSeq);

/** Deterministic 32-bit hash used for sample traffic and the lab. */
export function hash32(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519);
  h ^= h >>> 13;
  return h >>> 0;
}

const stream = (r: { customerId: string; meterId: string }): string => `${r.customerId}|${r.meterId}`;
const customer = (r: { customerId: string }): string => r.customerId;
const invoice = (r: { invoiceId: string | null }): string => r.invoiceId ?? '';
const status = (r: { status: string }): string => r.status;

export class Engine {
  readonly journal = new Journal();
  private readonly j = this.journal.entries;
  readonly tenants = new Table<T.Tenant>('tenants', this.j);
  readonly meters = new Table<T.Meter>('meters', this.j);
  readonly plans = new Table<T.Plan>('plans', this.j);
  readonly planVersions = new Table<T.PlanVersion>('plan_versions', this.j, { plan: (v) => v.planId });
  readonly customers = new Table<T.Customer>('customers', this.j);
  readonly subscriptions = new Table<T.Subscription>('subscriptions', this.j, { customer });
  readonly periods = new Table<T.Period>('periods', this.j, { customer, status, dirty: (p) => String(p.dirty) });
  readonly events = new Table<T.UsageEvent>('usage_events', this.j, { stream });
  readonly windows = new Table<T.UsageWindow>('usage_windows', this.j, { stream });
  readonly rejections = new Table<T.Rejection>('rejections', this.j);
  readonly invoices = new Table<T.Invoice>('invoices', this.j, { customer, status });
  readonly lines = new Table<T.InvoiceLine>('invoice_lines', this.j, { invoice });
  readonly corrections = new Table<T.Correction>('corrections', this.j, { period: (c) => c.periodId, invoice });
  readonly creditNotes = new Table<T.CreditNote>('credit_notes', this.j, { invoice, customer });
  readonly grants = new Table<T.CreditGrant>('credit_grants', this.j, { customer });
  readonly burns = new Table<T.CreditBurn>('credit_burns', this.j, { invoice, grant: (b) => b.grantId });
  readonly attempts = new Table<T.PaymentAttempt>('payment_attempts', this.j, { invoice });
  readonly charges = new Table<T.ProcessorCharge>('processor_charges', this.j);
  readonly processorEvents = new Table<T.ProcessorEvent>('processor_events', this.j);
  readonly dunning = new Table<T.Dunning>('dunning', this.j, { invoice, status, customer });
  readonly messages = new Table<T.Message>('messages', this.j, { customer });
  readonly entries = new Table<T.JournalEntry>('journal_entries', this.j, { ref: (e) => e.ref });
  readonly postings = new Table<T.Posting>('postings', this.j, { entry: (p) => p.entryId });
  readonly deliveries = new Table<T.Delivery>('deliveries', this.j, { status });
  readonly audits = new Table<T.Audit>('audits', this.j);

  readonly tenantId: string;
  private latest = new Map<string, number>();
  private actor = 'system';

  constructor(tenantId: string) {
    this.tenantId = tenantId;
  }

  tables(): Table<Row>[] {
    return [
      this.tenants, this.meters, this.plans, this.planVersions, this.customers, this.subscriptions, this.periods,
      this.events, this.windows, this.rejections, this.invoices, this.lines, this.corrections, this.creditNotes,
      this.grants, this.burns, this.attempts, this.charges, this.processorEvents, this.dunning, this.messages,
      this.entries, this.postings, this.deliveries, this.audits,
    ] as unknown as Table<Row>[];
  }
  load(rows: Iterable<Change>): void {
    const byName = new Map(this.tables().map((t) => [t.name, t]));
    for (const c of rows) byName.get(c.table)?.set(c.id, c.row);
  }

  get tenant(): T.Tenant {
    return this.tenants.must(this.tenantId);
  }
  get now(): number {
    return this.tenant.now;
  }
  private patch(p: Partial<T.Tenant>): void {
    this.tenants.update(this.tenantId, p);
  }
  private id(prefix: string): string {
    const n = this.tenant.nextId;
    this.patch({ nextId: n + 1 });
    return `${prefix}_${n.toString().padStart(6, '0')}`;
  }

  /**
   * Run a command: all of it or none of it. Work that is due by the current
   * clock (webhooks, retries) happens inside the same unit. The host writes the
   * changes, then commits, or rolls memory back if the write failed.
   */
  prepare<R>(actor: string, fn: () => R): { result: R; changes: Change[]; commit(): void; rollback(): void } {
    if (this.j.length) throw new Error('a command is already running');
    const rollback = (): void => {
      this.journal.rollback();
      this.latest.clear();
    };
    try {
      this.actor = actor;
      const result = fn();
      this.advanceTo(this.now);
      return { result, changes: this.journal.changes(), commit: () => this.journal.commit(), rollback };
    } catch (e) {
      rollback();
      throw e;
    }
  }
  run<R>(fn: () => R, actor = 'system'): R {
    const p = this.prepare(actor, fn);
    p.commit();
    return p.result;
  }
  private audit(action: string, ref: string): void {
    this.audits.insert({ id: this.id('aud'), at: this.now, actor: this.actor, action, ref });
  }

  // ───────────────────────────── subscriptions ─────────────────────────────

  subscriptionOf(customerId: string): T.Subscription | undefined {
    return this.subscriptions.by('customer', customerId)[0];
  }
  versionAt(sub: T.Subscription, t: number): T.PlanVersion | null {
    let id: string | null = null;
    for (const p of sub.planPhases) if (p.from <= t) id = p.planVersionId;
    return id ? this.planVersions.must(id) : null;
  }
  seatsAt(sub: T.Subscription, t: number): number {
    let n = 0;
    for (const p of sub.seatPhases) if (p.from <= t) n = p.seats;
    return n;
  }
  /** The plan the customer is on, or was last on if paused. */
  lastVersion(sub: T.Subscription): T.PlanVersion {
    const p = sub.planPhases.findLast((x) => x.planVersionId !== null)!;
    return this.planVersions.must(p.planVersionId!);
  }
  segments(sub: T.Subscription, start: number, end: number): Segment[] {
    const out: Segment[] = [];
    sub.planPhases.forEach((p, i) => {
      const from = Math.max(p.from, start);
      const to = Math.min(sub.planPhases[i + 1]?.from ?? Infinity, end);
      if (p.planVersionId && from < to) out.push({ from, to, version: this.planVersions.must(p.planVersionId) });
    });
    return out;
  }
  private setPlanPhase(sub: T.Subscription, from: number, planVersionId: string | null, st: T.Subscription['status']): void {
    const planPhases = [...sub.planPhases.filter((p) => p.from <= from), { from, planVersionId }];
    this.subscriptions.update(sub.id, { planPhases, status: st });
  }

  subscribe(customerId: string, planId: string, seats: number): void {
    const c = this.customers.must(customerId);
    const plan = this.planFor(c, planId);
    if (this.subscriptionOf(customerId)) fail(409, 'already_subscribed', 'This customer already has a subscription.');
    const start = nextHour(this.now);
    const sub = this.subscriptions.insert({
      id: this.id('sub'),
      customerId,
      status: 'active',
      anchorDay: new Date(start).getUTCDate(),
      startedAt: start,
      planPhases: [{ from: start, planVersionId: plan.currentVersionId }],
      seatPhases: [{ from: start, seats }],
    });
    this.openPeriod(sub, start);
    this.sellCreditsNow(sub, start);
    this.emit('subscription.started', { customerId, plan: plan.name });
  }
  private planFor(c: T.Customer, planId: string): T.Plan {
    const plan = this.plans.get(planId) ?? fail(404, 'not_found', 'That plan does not exist.');
    if (plan.currency !== c.currency)
      fail(422, 'currency_mismatch', `${c.name} is billed in ${c.currency}; ${plan.name} is priced in ${plan.currency}.`);
    return plan;
  }
  private openPeriod(sub: T.Subscription, start: number): T.Period {
    return this.periods.insert({
      id: this.id('per'),
      customerId: sub.customerId,
      start,
      end: anchorAfter(start, sub.anchorDay),
      status: 'open',
      billedNet: 0n,
      cutoffSeq: 0,
      dirty: false,
      invoiceId: null,
    });
  }
  private activeSub(customerId: string): T.Subscription {
    const sub = this.subscriptionOf(customerId);
    if (!sub || sub.status !== 'active') return fail(409, 'not_active', 'The subscription is not active.');
    return sub;
  }
  changePlan(customerId: string, planId: string): number {
    const sub = this.activeSub(customerId);
    const plan = this.planFor(this.customers.must(customerId), planId);
    if (this.versionAt(sub, Infinity)?.planId === planId) fail(409, 'same_plan', 'The customer is already on that plan.');
    const at = nextHour(this.now);
    this.setPlanPhase(sub, at, plan.currentVersionId, 'active');
    this.audit(`Moved to ${plan.name} from ${fmtDate(at)}`, customerId);
    this.emit('subscription.changed', { customerId, plan: plan.name, effectiveAt: at });
    return at;
  }
  changeSeats(customerId: string, seats: number): number {
    if (!Number.isInteger(seats) || seats < 1 || seats > 10_000)
      fail(422, 'bad_seats', 'Seats must be a whole number from 1 to 10,000.');
    const sub = this.activeSub(customerId);
    const at = nextHour(this.now);
    this.subscriptions.update(sub.id, { seatPhases: [...sub.seatPhases.filter((p) => p.from < at), { from: at, seats }] });
    this.audit(`Seats set to ${seats}`, customerId);
    return at;
  }
  cancel(customerId: string): void {
    const sub = this.activeSub(customerId);
    this.setPlanPhase(sub, nextHour(this.now), null, 'cancelled');
    this.audit('Subscription cancelled', customerId);
    this.emit('subscription.cancelled', { customerId });
  }
  private suspend(customerId: string): void {
    const sub = this.subscriptionOf(customerId);
    if (sub?.status !== 'active') return;
    this.setPlanPhase(sub, nextHour(this.now), null, 'suspended');
    this.emit('subscription.suspended', { customerId });
  }
  reactivate(customerId: string): void {
    const sub = this.subscriptionOf(customerId);
    if (!sub || sub.status === 'active') return fail(409, 'already_active', 'The subscription is already active.');
    const at = nextHour(this.now);
    const plan = this.plans.must(this.lastVersion(sub).planId);
    this.setPlanPhase(sub, at, plan.currentVersionId, 'active');
    const live = this.periods.by('customer', customerId).some((p) => p.status === 'open' && p.start <= at && at < p.end);
    if (!live) {
      this.openPeriod(this.subscriptions.must(sub.id), at);
      this.sellCreditsNow(this.subscriptions.must(sub.id), at);
    }
    this.audit('Subscription reactivated', customerId);
    this.emit('subscription.reactivated', { customerId });
  }

  // ───────────────────────────── metering ─────────────────────────────

  periodAt(customerId: string, ts: number): T.Period | undefined {
    return this.periods.by('customer', customerId).find((p) => p.start <= ts && ts < p.end);
  }
  private latestTs(key: string): number {
    let t = this.latest.get(key);
    if (t === undefined) {
      t = this.events.by('stream', key).reduce((m, e) => Math.max(m, e.ts), 0);
      this.latest.set(key, t);
    }
    return t;
  }

  /** Idempotent by event id. Order and repetition do not change the outcome. */
  ingest(batch: EventInput[]): IngestResult[] {
    if (batch.length > 1000) fail(413, 'too_many', 'Send up to 1,000 events at a time.');
    const meters = new Map(this.meters.all().map((m) => [m.key, m]));
    return batch.map((e) => this.ingestOne(e ?? ({} as EventInput), meters));
  }
  private ingestOne(e: EventInput, meters: Map<string, T.Meter>): IngestResult {
    const reject = (reason: string, outcome: IngestOutcome = 'rejected'): IngestResult => {
      this.rejections.insert({ id: this.id('rej'), eventId: String(e.id).slice(0, 80), reason, at: this.now });
      return { id: e.id, outcome, reason };
    };
    if (typeof e.id !== 'string' || !/^[\w.:-]{1,80}$/.test(e.id)) return reject('Event id is missing or unreadable');
    const meter = meters.get(e.meter);
    if (!meter) return reject('Unknown meter');
    if (typeof e.quantity !== 'string' || !/^\d{1,15}$/.test(e.quantity) || BigInt(e.quantity) === 0n)
      return reject('Quantity must be a positive whole number');
    if (!Number.isSafeInteger(e.ts)) return reject('Timestamp is unreadable');
    const quantity = BigInt(e.quantity);
    const subject = String(e.subject ?? '').slice(0, 80);
    if (meter.aggregation === 'unique' && !subject) return reject('This meter counts distinct subjects; none was given');

    const seen = this.events.get(e.id);
    if (seen) {
      const same =
        seen.customerId === e.customerId && seen.meterId === meter.id && seen.ts === e.ts &&
        seen.quantity === quantity && seen.subject === subject;
      if (!same) return reject('Same event id, different contents: first version kept', 'conflict');
      this.patch({ duplicateEvents: this.tenant.duplicateEvents + 1 });
      return { id: e.id, outcome: 'duplicate' };
    }
    const sub = this.customers.get(e.customerId) && this.subscriptionOf(e.customerId);
    if (!sub) return reject('Unknown customer');
    if (e.ts > this.now + SKEW) return reject('Timestamp is in the future');
    if (e.ts < this.now - BACKFILL) return reject('Older than the 62-day backfill limit');
    const period = this.periodAt(e.customerId, e.ts);
    if (!period || !this.versionAt(sub, e.ts)) return reject('No active plan at that time');

    const key = `${e.customerId}|${meter.id}`;
    const latest = this.latestTs(key);
    const closed = period.status === 'closed' || period.status === 'waived';
    const timing: T.EventTiming = closed ? 'late' : e.ts < latest ? 'out_of_order' : 'in_order';
    const seq = this.tenant.seq + 1;
    this.patch({ seq });
    this.events.insert({
      id: e.id, customerId: e.customerId, meterId: meter.id, ts: e.ts, receivedAt: this.now,
      seq, quantity, subject, timing, voidedSeq: null,
    });
    this.latest.set(key, Math.max(latest, e.ts));
    this.addToWindow(meter, e.customerId, e.ts, quantity, subject);
    if (period.status === 'closed' && !period.dirty) this.periods.update(period.id, { dirty: true });
    return { id: e.id, outcome: 'accepted', timing };
  }
  private addToWindow(meter: T.Meter, customerId: string, ts: number, q: bigint, subject: string): void {
    const hour = floorHour(ts);
    const id = `${customerId}:${meter.id}:${hour}`;
    const w = this.windows.get(id);
    if (!w) {
      const subjects = meter.aggregation === 'unique' ? [subject] : [];
      const value = meter.aggregation === 'unique' ? 1n : q;
      this.windows.insert({ id, customerId, meterId: meter.id, hour, value, events: 1, subjects });
      return;
    }
    const subjects = meter.aggregation === 'unique' && !w.subjects.includes(subject) ? [...w.subjects, subject] : w.subjects;
    const value =
      meter.aggregation === 'sum' ? w.value + q : meter.aggregation === 'max' ? (q > w.value ? q : w.value) : BigInt(subjects.length);
    this.windows.update(id, { value, subjects, events: w.events + 1 });
  }
  /** Take back an event sent by mistake. A billed period is corrected with a credit note. */
  voidEvent(eventId: string): void {
    const e = this.events.get(eventId) ?? fail(404, 'not_found', 'No such event.');
    if (e.voidedSeq !== null) fail(409, 'already_void', 'That event is already void.');
    const seq = this.tenant.seq + 1;
    this.patch({ seq });
    this.events.update(e.id, { voidedSeq: seq });
    const hour = floorHour(e.ts);
    const id = `${e.customerId}:${e.meterId}:${hour}`;
    const left = this.eventsIn(e.customerId, e.meterId, hour, hour + HOUR, 0, seq);
    const meter = this.meters.must(e.meterId);
    this.windows.update(id, {
      value: aggregate(meter, left),
      events: left.length,
      subjects: meter.aggregation === 'unique' ? [...new Set(left.map((x) => x.subject))] : [],
    });
    const p = this.periodAt(e.customerId, e.ts);
    if (p?.status === 'closed') this.periods.update(p.id, { dirty: true });
    this.audit(`Voided usage event ${e.id}`, e.customerId);
  }

  eventsIn(customerId: string, meterId: string, from: number, to: number, afterSeq: number, cutoffSeq: number): T.UsageEvent[] {
    return this.events
      .by('stream', `${customerId}|${meterId}`)
      .filter((e) => e.ts >= from && e.ts < to && counts(e, afterSeq, cutoffSeq));
  }
  /** Live usage from the hourly windows. Every range the engine asks for falls on the hour. */
  usage(customerId: string, meter: T.Meter, from: number, to: number): bigint {
    let total = 0n;
    const subjects = new Set<string>();
    for (const w of this.windows.by('stream', `${customerId}|${meter.id}`)) {
      if (w.hour < from || w.hour >= to) continue;
      if (meter.aggregation === 'sum') total += w.value;
      else if (meter.aggregation === 'max') total = w.value > total ? w.value : total;
      else for (const s of w.subjects) subjects.add(s);
    }
    return meter.aggregation === 'unique' ? BigInt(subjects.size) : total;
  }

  // ───────────────────────────── rating ─────────────────────────────

  /** Rate a span of a subscription. Mid-period changes split it into segments. */
  rate(sub: T.Subscription, start: number, end: number, override?: Override): DraftLine[] {
    const cust = this.customers.must(sub.customerId);
    const nominal = nominalPeriod(start, sub.anchorDay);
    const hours = BigInt((nominal.end - nominal.start) / HOUR);
    const share = (from: number, to: number): Ratio => {
      const n = BigInt((to - from) / HOUR);
      return n === hours ? ONE : { num: n, den: hours };
    };
    const shareText = (from: number, to: number): string => {
      const n = (to - from) / HOUR;
      if (BigInt(n) === hours) return '';
      return n % 24 === 0 && hours % 24n === 0n ? `${n / 24} of ${hours / 24n} days` : `${n} of ${hours} hours`;
    };
    const out: DraftLine[] = [];
    for (const seg of this.segments(sub, start, end)) {
      const { components, rounding } = override?.(seg.version) ?? seg.version;
      const lines: DraftLine[] = [];
      const base = (c: Component, from: number, to: number) => ({
        title: c.name, periodStart: from, periodEnd: to, planVersionId: seg.version.id, componentId: c.id,
        meterId: null, steps: [] as T.Step[], afterSeq: 0, cutoffSeq: this.tenant.seq, correctionId: null,
      });
      let floor: Extract<Component, { kind: 'minimum' }> | undefined;
      for (const c of components) {
        if (c.kind === 'flat') {
          const text = shareText(seg.from, seg.to);
          lines.push({
            ...base(c, seg.from, seg.to), kind: 'flat', detail: text, quantity: 1n,
            amount: toMinor(dec(c.amount), cust.currency, rounding, share(seg.from, seg.to)),
            steps: [{ label: text ? `Monthly price × ${text}` : 'Monthly price', quantity: '1', unit: c.amount, per: '1', amount: '' }],
          });
        } else if (c.kind === 'seat') {
          sub.seatPhases.forEach((p, i) => {
            const from = Math.max(p.from, seg.from);
            const to = Math.min(sub.seatPhases[i + 1]?.from ?? Infinity, seg.to);
            if (from >= to) return;
            const billable = BigInt(Math.max(0, p.seats - c.included));
            const text = shareText(from, to);
            const seats = `${p.seats} seats${c.included ? `, ${c.included} included` : ''}`;
            lines.push({
              ...base(c, from, to), kind: 'seat', detail: text ? `${seats}, ${text}` : seats, quantity: billable,
              amount: toMinor(mulInt(dec(c.unit), billable), cust.currency, rounding, share(from, to)),
              steps: [{ label: text ? `Billable seats × ${text}` : 'Billable seats', quantity: billable.toString(), unit: c.unit, per: '1', amount: '' }],
            });
          });
        } else if (isUsage(c)) {
          const meter = this.meters.must(c.meterId);
          const quantity = this.usage(sub.customerId, meter, seg.from, seg.to);
          const rated = rateUsage(c, quantity);
          lines.push({
            ...base(c, seg.from, seg.to), kind: 'usage', meterId: meter.id, detail: `${formatQty(quantity)} ${meter.unit}`,
            quantity, amount: toMinor(rated.amount, cust.currency, rounding), steps: rated.steps,
          });
        } else if (c.kind === 'minimum') floor = c;
      }
      if (floor) {
        const committed = toMinor(dec(floor.amount), cust.currency, rounding, share(seg.from, seg.to));
        const reached = sum(lines.map((l) => l.amount));
        if (reached < committed)
          lines.push({
            ...base(floor, seg.from, seg.to), kind: 'minimum', quantity: 1n, amount: committed - reached,
            detail: `Charges of ${formatMinor(reached, cust.currency)} against a commitment of ${formatMinor(committed, cust.currency)}`,
            steps: [
              { label: 'Commitment for this period', quantity: '1', unit: decText(minorToDec(committed, cust.currency)), per: '1', amount: decText(minorToDec(committed, cust.currency)) },
              { label: 'Less charges above', quantity: '1', unit: decText(minorToDec(reached, cust.currency)), per: '1', amount: decText(minorToDec(-reached, cust.currency)) },
            ],
          });
      }
      out.push(...lines);
    }
    return out;
  }

  // ───────────────────────────── credits ─────────────────────────────

  /** Burn order: soonest to expire, then promotional before paid, then oldest. */
  burnOrder(customerId: string, periodEnd: number): T.CreditGrant[] {
    return this.grants
      .by('customer', customerId)
      .filter((g) => g.remaining > 0n && g.effectiveAt < periodEnd && g.expiresAt >= periodEnd)
      .sort(
        (a, b) =>
          a.expiresAt - b.expiresAt ||
          (a.kind === b.kind ? 0 : a.kind === 'promotional' ? -1 : 1) ||
          a.effectiveAt - b.effectiveAt ||
          (a.id < b.id ? -1 : 1),
      );
  }
  private creditPack(sub: T.Subscription, at: number): { line: DraftLine; grant: () => void } | null {
    const version = this.versionAt(sub, at);
    const c = version?.components.find((x) => x.kind === 'credits');
    if (!version || !c) return null;
    const { currency } = this.customers.must(sub.customerId);
    const { end } = nominalPeriod(at, sub.anchorDay);
    let expiresAt = end;
    for (let i = 1; i < c.periods; i++) expiresAt = anchorAfter(expiresAt, sub.anchorDay);
    const paid = toMinor(dec(c.price), currency, version.rounding);
    const bonus = toMinor(dec(c.bonus), currency, version.rounding);
    const line: DraftLine = {
      kind: 'credits', title: c.name, periodStart: at, periodEnd: end, meterId: null, planVersionId: version.id,
      componentId: c.id, quantity: 1n, amount: paid, afterSeq: 0, cutoffSeq: 0, correctionId: null,
      detail: `${formatMinor(paid + bonus, currency)} of usage credit, valid to ${fmtDate(expiresAt - 1)}`,
      steps: [{ label: 'Paid in advance', quantity: '1', unit: c.price, per: '1', amount: c.price }],
    };
    const grant = (): void => {
      if (paid > 0n) this.addGrant(sub.customerId, 'paid', c.name, paid, at, expiresAt);
      if (bonus > 0n) this.addGrant(sub.customerId, 'promotional', `${c.name}: bonus`, bonus, at, expiresAt);
    };
    return { line, grant };
  }
  private addGrant(customerId: string, kind: T.CreditGrant['kind'], source: string, amount: bigint, effectiveAt: number, expiresAt: number): void {
    this.grants.insert({ id: this.id('crd'), customerId, kind, source, amount, remaining: amount, effectiveAt, expiresAt, expired: 0n });
  }
  private sellCreditsNow(sub: T.Subscription, at: number): void {
    const pack = this.creditPack(sub, at);
    if (!pack) return;
    pack.grant();
    this.issue(sub, [pack.line], at, pack.line.periodEnd, null);
  }
  grantPromo(customerId: string, amount: bigint, months: number): void {
    const cust = this.customers.must(customerId);
    if (amount <= 0n) fail(422, 'bad_amount', 'Enter an amount above zero.');
    // The cap is the same size of gift in every currency.
    const cap = 10_000_000n * (cust.currency === region.currency ? BigInt(region.scale) : 1n);
    if (amount > cap) fail(422, 'bad_amount', `Goodwill credit can be up to ${formatMinor(cap, cust.currency)}.`);
    if (!Number.isInteger(months) || months < 1 || months > 12) fail(422, 'bad_months', 'Credits can last 1 to 12 months.');
    const sub = this.activeSub(customerId);
    let expiresAt = this.now;
    for (let i = 0; i < months; i++) expiresAt = anchorAfter(expiresAt, sub.anchorDay);
    this.addGrant(customerId, 'promotional', 'Goodwill credit', amount, floorHour(this.now), expiresAt);
    this.audit(`Granted ${formatMinor(amount, cust.currency)} of credit`, customerId);
  }
  private expireCredits(customerId: string, periodEnd: number): void {
    const { currency } = this.customers.must(customerId);
    for (const g of this.grants.by('customer', customerId)) {
      if (g.remaining === 0n || g.expiresAt > periodEnd) continue;
      this.grants.update(g.id, { remaining: 0n, expired: g.expired + g.remaining });
      if (g.kind === 'paid')
        this.post('credits.expired', g.id, `${g.source} expired unused`, customerId, currency, {
          deferred_credits: g.remaining,
          revenue_breakage: -g.remaining,
        });
    }
  }

  // ───────────────────────────── ledger ─────────────────────────────

  private post(kind: string, ref: string, memo: string, customerId: string, currency: Currency, amounts: Partial<Record<T.Account, bigint>>): void {
    const parts = Object.entries(amounts).filter(([, v]) => v !== 0n) as [T.Account, bigint][];
    if (parts.length === 0) return;
    if (sum(parts.map(([, v]) => v)) !== 0n) throw new Error(`unbalanced entry: ${kind} ${ref}`);
    const entryId = this.id('je');
    this.entries.insert({ id: entryId, at: this.now, kind, ref, memo, customerId, currency });
    for (const [account, amount] of parts) this.postings.insert({ id: `${entryId}:${account}`, entryId, account, currency, amount });
  }

  // ───────────────────────────── invoicing ─────────────────────────────

  private closePeriod(p: T.Period): void {
    const sub = this.subscriptionOf(p.customerId)!;
    const lines = this.rate(sub, p.start, p.end);
    this.periods.update(p.id, {
      status: 'closed', billedNet: sum(lines.map((l) => l.amount)), cutoffSeq: this.tenant.seq,
    });
    const corrections = this.correctPeriods(p.customerId);
    const pack = this.creditPack(sub, p.end);
    pack?.grant();
    const all = [...lines, ...corrections, ...(pack ? [pack.line] : [])];
    const invoiceId = this.issue(sub, all, p.start, p.end, p.end);
    if (invoiceId) this.periods.update(p.id, { invoiceId });
    this.expireCredits(p.customerId, p.end);
  }

  /**
   * Re-rate billed periods that changed. The whole period is priced again, so
   * tiers, volume breaks and commitments all come out as if the event had been
   * on time; only the difference is billed or credited.
   */
  private correctPeriods(customerId: string): DraftLine[] {
    const out: DraftLine[] = [];
    const { currency } = this.customers.must(customerId);
    for (const p of this.periods.by('customer', customerId)) {
      if (p.status !== 'closed' || !p.dirty) continue;
      const sub = this.subscriptionOf(customerId)!;
      const afterNet = sum(this.rate(sub, p.start, p.end).map((l) => l.amount));
      const delta = afterNet - p.billedNet;
      const events = this.changedEvents(p).length;
      const c = this.corrections.insert({
        id: this.id('cor'), customerId, periodId: p.id, at: this.now, beforeNet: p.billedNet, afterNet, events,
        invoiceId: null, creditNoteId: null,
      });
      if (delta > 0n) {
        const money = (v: bigint): string => decText(minorToDec(v, currency));
        out.push({
          kind: 'correction', title: `Late usage for ${fmtRange(p.start, p.end)}`, periodStart: p.start, periodEnd: p.end,
          detail: `${events} ${events === 1 ? 'event' : 'events'} arrived after that invoice was issued`,
          meterId: null, planVersionId: null, componentId: null, quantity: BigInt(events), amount: delta,
          afterSeq: p.cutoffSeq, cutoffSeq: this.tenant.seq, correctionId: c.id,
          steps: [
            { label: 'Period priced again with every event', quantity: '1', unit: money(afterNet), per: '1', amount: money(afterNet) },
            { label: 'Less already billed', quantity: '1', unit: money(p.billedNet), per: '1', amount: money(-p.billedNet) },
          ],
        });
      } else if (delta < 0n) this.creditBack(p, c, -delta);
      this.periods.update(p.id, { billedNet: afterNet, cutoffSeq: this.tenant.seq, dirty: false });
    }
    return out;
  }
  /** Events that changed a period's usage after it was last billed. */
  changedEvents(p: T.Period): T.UsageEvent[] {
    return this.meters.all().flatMap((m) =>
      this.events
        .by('stream', `${p.customerId}|${m.id}`)
        .filter((e) => e.ts >= p.start && e.ts < p.end && (e.seq > p.cutoffSeq) !== (e.voidedSeq !== null && e.voidedSeq > p.cutoffSeq)),
    );
  }
  private creditBack(p: T.Period, c: T.Correction, amount: bigint): void {
    const billedOn = [p.invoiceId, ...this.corrections.by('period', p.id).map((x) => x.invoiceId)];
    let left = amount;
    for (const id of new Set(billedOn)) {
      if (!id || left === 0n) continue;
      const take = min(left, this.creditable(this.invoices.must(id)));
      if (take <= 0n) continue;
      const note = this.createCreditNote(id, take, `Usage for ${fmtRange(p.start, p.end)} priced again after a change`);
      this.corrections.update(c.id, { creditNoteId: note.id });
      left -= take;
    }
  }

  /** Freeze lines into an invoice, spend credits and balance, post it, and collect. */
  private issue(sub: T.Subscription, drafts: DraftLine[], start: number, end: number, burnAt: number | null): string | null {
    const subtotal = sum(drafts.map((l) => l.amount));
    if (subtotal === 0n) return null;
    const cust = this.customers.must(sub.customerId);
    const t = this.tenant;
    const id = this.id('inv');
    const seqNo = t.nextInvoice;
    this.patch({ nextInvoice: seqNo + 1 });

    const lines = drafts.map((l, i): T.InvoiceLine => ({ ...l, id: `${id}:${i + 1}`, invoiceId: id, position: i + 1 }));
    const of = (...kinds: T.LineKind[]): bigint => sum(lines.filter((l) => kinds.includes(l.kind)).map((l) => l.amount));

    let toBurn = of('usage', 'correction');
    let paidBurn = 0n;
    let promoBurn = 0n;
    if (burnAt !== null)
      this.burnOrder(cust.id, burnAt).forEach((g) => {
        const amount = min(toBurn, g.remaining);
        if (amount === 0n) return;
        toBurn -= amount;
        if (g.kind === 'paid') paidBurn += amount;
        else promoBurn += amount;
        this.grants.update(g.id, { remaining: g.remaining - amount });
        const position = this.burns.by('invoice', id).length + 1;
        this.burns.insert({ id: `${id}:b${position}`, grantId: g.id, customerId: cust.id, invoiceId: id, amount, position, at: t.now });
      });
    const creditsApplied = paidBurn + promoBurn;
    const tax = percentOf(subtotal - creditsApplied, cust.taxRate);
    const total = subtotal - creditsApplied + tax;
    const balanceApplied = min(cust.balance, total);
    const version = this.lastVersion(sub);
    const frozen = {
      id, number: `${t.invoicePrefix}-${String(seqNo).padStart(5, '0')}`, customerId: cust.id, currency: cust.currency,
      periodStart: start, periodEnd: end, planName: this.plans.must(version.planId).name,
      billTo: [cust.name, cust.contact, ...cust.address], issuedAt: t.now, dueAt: t.now, subtotal, creditsApplied,
      taxName: cust.taxName, taxRate: cust.taxRate, tax, total, balanceApplied,
    };
    this.invoices.insert({
      ...frozen, status: 'open', seal: sealOf(frozen, lines), amountPaid: 0n, amountCredited: 0n, creditsRestored: 0n, paidAt: null,
    });
    for (const l of lines) {
      this.lines.insert(l);
      if (l.correctionId) this.corrections.update(l.correctionId, { invoiceId: id });
    }
    if (balanceApplied > 0n) this.customers.update(cust.id, { balance: cust.balance - balanceApplied });
    this.post('invoice.issued', id, `Invoice ${frozen.number}`, cust.id, cust.currency, {
      receivable: total - balanceApplied,
      customer_balance: balanceApplied,
      deferred_credits: paidBurn - of('credits'),
      promo_expense: promoBurn,
      revenue_subscription: -of('flat', 'seat', 'minimum'),
      revenue_usage: -of('usage', 'correction'),
      tax_payable: -tax,
    });
    this.emit('invoice.issued', { invoice: frozen.number, customerId: cust.id, total: total.toString(), currency: cust.currency });
    this.message(cust.id, id, `Invoice ${frozen.number}`, `Your invoice for ${fmtRange(start, end)} is ready: ${formatMinor(total, cust.currency)}.`);
    if (total === balanceApplied) this.markPaid(id);
    else this.collect(id, 'automatic');
    return id;
  }
  private markPaid(id: string): void {
    this.invoices.update(id, { status: 'paid', paidAt: this.now });
    const inv = this.invoices.must(id);
    this.emit('invoice.paid', { invoice: inv.number, customerId: inv.customerId });
  }

  // ───────────────────────────── credit notes, voids ─────────────────────────────

  creditedNet(invoiceId: string): bigint {
    return sum(this.creditNotes.by('invoice', invoiceId).map((n) => n.net));
  }
  creditable(inv: T.Invoice): bigint {
    return inv.status === 'void' ? 0n : inv.subtotal - this.creditedNet(inv.id);
  }
  createCreditNote(invoiceId: string, net: bigint, reason: string): T.CreditNote {
    const inv = this.invoices.must(invoiceId);
    if (net <= 0n) fail(422, 'bad_amount', 'Enter an amount above zero.');
    if (net > this.creditable(inv))
      fail(422, 'too_much', `Only ${formatMinor(this.creditable(inv), inv.currency)} of this invoice can still be credited.`);
    const notes = this.creditNotes.by('invoice', invoiceId);
    // Money comes back before credits do: first the cash part of the invoice, then the credits it used.
    const cashBefore = sum(notes.map((n) => n.net - n.creditsRestored));
    const cashNet = min(net, inv.subtotal - inv.creditsApplied - cashBefore);
    const creditsRestored = net - cashNet;
    // Tax follows the running total, so crediting an invoice in pieces returns exactly the tax charged.
    const tax = percentOf(cashBefore + cashNet, inv.taxRate) - sum(notes.map((n) => n.tax));
    const total = cashNet + tax;
    const toInvoice = min(total, amountDue(inv));
    const toBalance = total - toInvoice;
    const n = this.tenant.nextCreditNote;
    this.patch({ nextCreditNote: n + 1 });
    const { promo, paid } = this.restoreCredits(inv, creditsRestored);
    const note = this.creditNotes.insert({
      id: this.id('cn'), number: `${this.tenant.invoicePrefix}-CN-${String(n).padStart(4, '0')}`, invoiceId,
      customerId: inv.customerId, currency: inv.currency, issuedAt: this.now, issuedBy: this.actor, reason, net,
      creditsRestored, tax, total, toInvoice, toBalance,
    });
    this.invoices.update(inv.id, {
      amountCredited: inv.amountCredited + toInvoice, creditsRestored: inv.creditsRestored + creditsRestored,
    });
    if (toBalance > 0n) {
      const cust = this.customers.must(inv.customerId);
      this.customers.update(cust.id, { balance: cust.balance + toBalance });
    }
    this.post('credit_note.issued', note.id, `Credit note ${note.number} for ${inv.number}`, inv.customerId, inv.currency, {
      credit_notes: net, tax_payable: tax,
      [inv.status === 'uncollectible' ? 'bad_debt' : 'receivable']: -toInvoice,
      customer_balance: -toBalance, promo_expense: -promo, deferred_credits: -paid,
    });
    this.emit('credit_note.issued', { creditNote: note.number, invoice: inv.number, total: total.toString() });
    if (inv.status === 'open' && amountDue(this.invoices.must(inv.id)) === 0n) {
      this.markPaid(inv.id);
      this.endDunning(inv.id, 'recovered');
    }
    return note;
  }
  /** Undo burns newest first, giving an expired grant one more period to be used. */
  private restoreCredits(inv: T.Invoice, amount: bigint): { promo: bigint; paid: bigint } {
    let left = amount;
    let skip = inv.creditsRestored;
    const out = { promo: 0n, paid: 0n };
    for (const b of this.burns.by('invoice', inv.id).sort((a, z) => z.position - a.position)) {
      const already = min(skip, b.amount);
      skip -= already;
      const take = min(left, b.amount - already);
      if (take === 0n) continue;
      left -= take;
      const g = this.grants.must(b.grantId);
      const anchor = this.subscriptionOf(inv.customerId)!.anchorDay;
      const expiresAt = Math.max(g.expiresAt, anchorAfter(anchorAfter(this.now, anchor), anchor));
      this.grants.update(g.id, { remaining: g.remaining + take, expiresAt });
      out[g.kind === 'paid' ? 'paid' : 'promo'] += take;
    }
    return out;
  }
  voidInvoice(invoiceId: string): void {
    const inv = this.invoices.must(invoiceId);
    if (inv.status !== 'open' || inv.amountPaid > 0n || inv.amountCredited > 0n)
      fail(409, 'cannot_void', 'Only an unpaid invoice with no credit notes can be voided. Issue a credit note instead.');
    if (this.lines.by('invoice', invoiceId).some((l) => l.kind === 'credits'))
      fail(409, 'cannot_void', 'This invoice sold prepaid credits. Issue a credit note instead.');
    const { promo, paid } = this.restoreCredits(inv, inv.creditsApplied);
    this.invoices.update(inv.id, { status: 'void', creditsRestored: inv.creditsApplied });
    if (inv.balanceApplied > 0n) {
      const c = this.customers.must(inv.customerId);
      this.customers.update(c.id, { balance: c.balance + inv.balanceApplied });
    }
    this.post('invoice.voided', inv.id, `Invoice ${inv.number} voided`, inv.customerId, inv.currency, {
      credit_notes: inv.subtotal, tax_payable: inv.tax, receivable: -(inv.total - inv.balanceApplied),
      customer_balance: -inv.balanceApplied, promo_expense: -promo, deferred_credits: -paid,
    });
    for (const p of this.periods.by('customer', inv.customerId))
      if (p.invoiceId === inv.id) this.periods.update(p.id, { status: 'waived', dirty: false });
    this.endDunning(inv.id, 'stopped');
    this.audit(`Voided invoice ${inv.number}`, inv.id);
    this.emit('invoice.voided', { invoice: inv.number });
  }

  // ───────────────────────────── payments ─────────────────────────────

  collect(invoiceId: string, trigger: T.PaymentAttempt['trigger']): T.PaymentAttempt {
    const inv = this.invoices.must(invoiceId);
    const amount = amountDue(inv);
    if ((inv.status !== 'open' && inv.status !== 'uncollectible') || amount <= 0n)
      fail(409, 'nothing_due', 'Nothing is due on this invoice.');
    const number = this.attempts.by('invoice', invoiceId).length + 1;
    const a = this.attempts.insert({
      id: this.id('pay'), invoiceId, customerId: inv.customerId, number, amount, currency: inv.currency,
      status: 'pending', code: '', trigger, createdAt: this.now, settledAt: null,
    });
    const ev = this.simulateProcessor(a);
    this.receiveProcessorEvent(ev.body, ev.signature);
    return this.attempts.must(a.id);
  }
  /**
   * SIMULATOR. Stands in for a payment processor: it decides by the customer's
   * test method, keeps its own record of charges, and answers by signed webhook.
   */
  private simulateProcessor(a: T.PaymentAttempt): { body: string; signature: string } {
    let ch = this.charges.get(a.id);
    if (!ch) {
      const method = this.customers.must(a.customerId).testMethod;
      const failed = this.attempts.by('invoice', a.invoiceId).filter((x) => x.status === 'failed').length;
      const ok = method === 'always_succeeds' || (method === 'fails_twice' && failed >= 2);
      const code = ok ? '' : method === 'expired' ? 'method_expired' : 'insufficient_funds';
      ch = this.charges.insert({ id: a.id, amount: a.amount, currency: a.currency, outcome: ok ? 'succeeded' : 'failed', code, at: this.now });
    }
    const body = JSON.stringify({
      id: `evt_${ch.id}`, type: `payment.${ch.outcome}`, created: ch.at,
      data: { attempt: ch.id, amount: ch.amount.toString(), currency: ch.currency, code: ch.code },
    });
    return { body, signature: signPayload(this.tenant.processorSecret, body, this.now) };
  }
  /** Inbound webhook. Verified, deduplicated by event id, and safe in any order. */
  receiveProcessorEvent(body: string, signature: string): 'applied' | 'ignored' | 'duplicate' | 'bad_signature' | 'stale' {
    const check = checkSignature(this.tenant.processorSecret, body, signature, this.now);
    if (check !== 'ok') {
      this.patch({ refusedWebhooks: this.tenant.refusedWebhooks + 1 });
      return check;
    }
    const ev = JSON.parse(body) as { id: string; type: string; data: { attempt: string; amount: string; code: string } };
    const seen = this.processorEvents.get(ev.id);
    if (seen) {
      this.processorEvents.update(ev.id, { copies: seen.copies + 1 });
      this.patch({ duplicateWebhooks: this.tenant.duplicateWebhooks + 1 });
      return 'duplicate';
    }
    const a = this.attempts.get(ev.data.attempt);
    let outcome: 'applied' | 'ignored' = 'ignored';
    if (a && ev.data.amount === a.amount.toString()) {
      // Success is final. A failure that turns up after it is old news.
      if (ev.type === 'payment.succeeded' && a.status !== 'succeeded') {
        this.attempts.update(a.id, { status: 'succeeded', code: '', settledAt: this.now });
        this.applyPayment(a);
        outcome = 'applied';
      } else if (ev.type === 'payment.failed' && a.status === 'pending') {
        this.attempts.update(a.id, { status: 'failed', code: ev.data.code, settledAt: this.now });
        this.paymentFailed(a);
        outcome = 'applied';
      }
    }
    this.processorEvents.insert({
      id: ev.id, type: ev.type, attemptId: ev.data.attempt, body, signature, receivedAt: this.now, outcome, copies: 1,
    });
    return outcome;
  }
  private applyPayment(a: T.PaymentAttempt): void {
    const inv = this.invoices.must(a.invoiceId);
    const applied = min(a.amount, amountDue(inv));
    const excess = a.amount - applied;
    const wasWrittenOff = inv.status === 'uncollectible';
    this.invoices.update(inv.id, { amountPaid: inv.amountPaid + applied });
    if (excess > 0n) {
      const c = this.customers.must(inv.customerId);
      this.customers.update(c.id, { balance: c.balance + excess });
    }
    this.post('payment.received', a.id, `Payment for ${inv.number}`, inv.customerId, inv.currency, {
      cash: a.amount, [wasWrittenOff ? 'bad_debt' : 'receivable']: -applied, customer_balance: -excess,
    });
    if (inv.status !== 'void' && amountDue(this.invoices.must(inv.id)) === 0n) this.markPaid(inv.id);
    const recovered = this.endDunning(inv.id, 'recovered') || wasWrittenOff;
    if (recovered) this.message(inv.customerId, inv.id, `Payment received for ${inv.number}`, 'Thank you. Your account is up to date.');
    const sub = this.subscriptionOf(inv.customerId);
    const owing = this.invoices.by('status', 'uncollectible').some((i) => i.customerId === inv.customerId);
    if (sub?.status === 'suspended' && !owing) this.reactivate(inv.customerId);
  }
  setTestMethod(customerId: string, method: T.TestMethod): void {
    this.customers.update(customerId, { testMethod: method });
    this.audit(`Test payment method set to ${method.replaceAll('_', ' ')}`, customerId);
  }

  // ───────────────────────────── recovery ─────────────────────────────

  activeDunning(invoiceId: string): T.Dunning | undefined {
    return this.dunning.by('invoice', invoiceId).find((d) => d.status === 'active');
  }
  private endDunning(invoiceId: string, st: 'recovered' | 'exhausted' | 'stopped'): boolean {
    const d = this.activeDunning(invoiceId);
    if (!d) return false;
    this.dunning.update(d.id, { status: st, nextAt: null, endedAt: this.now });
    return true;
  }
  private paymentFailed(a: T.PaymentAttempt): void {
    const inv = this.invoices.must(a.invoiceId);
    this.emit('payment.failed', { invoice: inv.number, customerId: inv.customerId, attempt: a.number });
    if (inv.status !== 'open') return;
    const d = this.activeDunning(inv.id);
    const amount = formatMinor(a.amount, inv.currency);
    if (!d) {
      const nextAt = this.now + RETRY_DAYS[0] * DAY;
      this.dunning.insert({
        id: this.id('dun'), invoiceId: inv.id, customerId: inv.customerId, status: 'active', retries: 0,
        startedAt: this.now, nextAt, endedAt: null,
      });
      this.message(inv.customerId, inv.id, `Payment for ${inv.number} did not go through`, `We could not collect ${amount}. We will try again on ${fmtDate(nextAt)}.`);
      return;
    }
    if (a.trigger !== 'retry') return;
    const retries = d.retries + 1;
    const wait = RETRY_DAYS[retries];
    if (wait !== undefined) {
      const nextAt = d.startedAt + wait * DAY;
      this.dunning.update(d.id, { retries, nextAt });
      const last = retries === RETRY_DAYS.length - 1;
      this.message(
        inv.customerId, inv.id, last ? `Last notice for ${inv.number}` : `Reminder: ${inv.number} is unpaid`,
        `${amount} is still due. We will try again on ${fmtDate(nextAt)}${last ? ', then pause your account' : ''}.`,
      );
      return;
    }
    this.dunning.update(d.id, { retries });
    this.endDunning(inv.id, 'exhausted');
    this.invoices.update(inv.id, { status: 'uncollectible' });
    this.post('invoice.written_off', inv.id, `Invoice ${inv.number} written off`, inv.customerId, inv.currency, {
      bad_debt: amountDue(inv), receivable: -amountDue(inv),
    });
    this.suspend(inv.customerId);
    this.message(inv.customerId, inv.id, 'Your account is paused', `We could not collect ${amount} for ${inv.number}. Pay the invoice to start again.`);
    this.emit('invoice.uncollectible', { invoice: inv.number, customerId: inv.customerId });
  }
  private message(customerId: string, invoiceId: string | null, subject: string, body: string): void {
    this.messages.insert({ id: this.id('msg'), customerId, invoiceId, at: this.now, subject, body });
  }

  // ───────────────────────────── outbound webhooks ─────────────────────────────

  private emit(type: string, data: Record<string, unknown>): void {
    const id = this.id('whe');
    this.deliveries.insert({
      id, type, body: JSON.stringify({ id, type, created: this.now, data }), createdAt: this.now, status: 'pending', attempts: [], nextAt: this.now,
    });
  }
  recordDelivery(id: string, httpStatus: number, signature: string): void {
    const d = this.deliveries.must(id);
    if (d.status === 'delivered') return;
    const attempts = [...d.attempts, { at: this.now, status: httpStatus, signature }];
    if (httpStatus >= 200 && httpStatus < 300) {
      this.deliveries.update(id, { attempts, status: 'delivered', nextAt: null });
      return;
    }
    const wait = BACKOFF_MIN[attempts.length - 1];
    this.deliveries.update(id, {
      attempts, status: wait === undefined ? 'failed' : 'pending', nextAt: wait === undefined ? null : this.now + wait * 60_000,
    });
  }
  redeliver(id: string): void {
    const d = this.deliveries.get(id) ?? fail(404, 'not_found', 'No such delivery.');
    this.deliveries.update(d.id, { status: 'pending', nextAt: this.now });
  }
  setWebhookMode(mode: T.Tenant['webhookMode'], url = ''): void {
    this.patch({ webhookMode: mode, webhookUrl: url });
  }
  /** SIMULATOR. The sample customer's endpoint: checks the signature like a real one would. */
  private deliver(d: T.Delivery): void {
    const t = this.tenant;
    const signature = signPayload(t.webhookSecret, d.body, t.now);
    const ok = t.webhookMode === 'healthy' && checkSignature(t.webhookSecret, d.body, signature, t.now) === 'ok';
    this.recordDelivery(d.id, ok ? 200 : 503, signature);
  }

  // ───────────────────────────── the clock ─────────────────────────────

  /** Everything scheduled, soonest first; ties run in this order. */
  agenda(): { at: number; order: number; label: string; customerId: string; run: () => void }[] {
    const out: { at: number; order: number; label: string; customerId: string; run: () => void }[] = [];
    const t = this.tenant;
    if (t.autopilot) out.push({ at: t.trafficAt, order: 0, label: 'Sample usage', customerId: '', run: () => this.sampleTraffic() });
    for (const p of this.periods.by('status', 'open'))
      out.push({ at: p.end, order: 1, label: 'Billing period ends', customerId: p.customerId, run: () => this.endPeriod(p) });
    for (const p of this.periods.by('status', 'draft'))
      out.push({ at: p.end + GRACE, order: 2, label: 'Invoice issued', customerId: p.customerId, run: () => this.closePeriod(p) });
    for (const p of this.periods.by('dirty', 'true')) {
      const next = this.periods.by('customer', p.customerId).some((x) => x.status === 'open' || x.status === 'draft');
      if (!next && p.status === 'closed')
        out.push({
          at: t.now, order: 3, label: 'Late usage billed', customerId: p.customerId,
          run: () => {
            const lines = this.correctPeriods(p.customerId);
            this.issue(this.subscriptionOf(p.customerId)!, lines, p.start, p.end, p.end);
          },
        });
    }
    for (const d of this.dunning.by('status', 'active'))
      out.push({ at: d.nextAt!, order: 4, label: `Payment retry ${d.retries + 1} of ${RETRY_DAYS.length}`, customerId: d.customerId, run: () => void this.collect(d.invoiceId, 'retry') });
    if (t.webhookMode !== 'http')
      for (const d of this.deliveries.by('status', 'pending'))
        out.push({ at: d.nextAt!, order: 5, label: 'Webhook retry', customerId: '', run: () => this.deliver(d) });
    return out.sort((a, b) => a.at - b.at || a.order - b.order);
  }
  /** Move the test clock, doing each scheduled thing at its own moment. */
  advanceTo(target: number): void {
    if (target < this.now) fail(422, 'clock', 'The clock only moves forward.');
    for (;;) {
      const job = this.agenda()[0];
      if (!job || job.at > target) break;
      if (job.at > this.now) this.patch({ now: job.at });
      job.run();
    }
    if (target > this.now) this.patch({ now: target });
  }
  private endPeriod(p: T.Period): void {
    this.periods.update(p.id, { status: 'draft' });
    const sub = this.subscriptionOf(p.customerId)!;
    const version = this.versionAt(sub, p.end);
    if (!version) return;
    // A published price change reaches existing customers here, at renewal.
    const current = this.plans.must(version.planId).currentVersionId;
    if (current !== version.id) this.setPlanPhase(sub, p.end, current, sub.status);
    this.openPeriod(sub, p.end);
  }
  setAutopilot(on: boolean): void {
    this.patch({ autopilot: on, trafficAt: Math.floor(this.now / TRAFFIC_STEP) * TRAFFIC_STEP + TRAFFIC_STEP });
  }
  /** Sample customers using the product: three readings a day per meter, repeatable from the clock alone. */
  private sampleTraffic(): void {
    const at = this.tenant.trafficAt;
    const batch: EventInput[] = [];
    for (const c of this.customers.all()) {
      const sub = this.subscriptionOf(c.id);
      if (!sub) continue;
      for (const shape of c.traffic) {
        const h = hash32(`${c.id}/${shape.meter}/${at}`);
        const ts = at - 1 - (h % (TRAFFIC_STEP - 1));
        if (!this.versionAt(sub, ts) || !this.periodAt(c.id, ts)) continue;
        batch.push({ id: `evt_${h.toString(16).padStart(8, '0')}${(at / TRAFFIC_STEP).toString(36)}`, customerId: c.id, ts, ...this.sampleQuantity(shape, h, at) });
      }
    }
    this.ingest(batch);
    this.patch({ trafficAt: at + TRAFFIC_STEP });
  }
  sampleQuantity(shape: { meter: string; daily: string }, h: number, at: number): { meter: string; quantity: string; subject?: string } {
    const meter = this.meters.all().find((m) => m.key === shape.meter)!;
    const daily = BigInt(shape.daily);
    if (meter.aggregation === 'unique') return { meter: shape.meter, quantity: '1', subject: `user-${h % Number(daily)}` };
    const weekend = [0, 6].includes(new Date(at - 1).getUTCDay());
    const permille = BigInt(600 + ((h >>> 8) % 800)) * (weekend ? 5n : 10n);
    const q = (daily * permille) / (meter.aggregation === 'sum' ? 30_000n : 10_000n);
    return { meter: shape.meter, quantity: (q > 0n ? q : 1n).toString() };
  }

  // ───────────────────────────── plans ─────────────────────────────

  createPlan(name: string, tagline: string, currency: Currency, components: Component[]): T.Plan {
    const id = this.id('plan');
    const plan = this.plans.insert({ id, name, tagline, currency, currentVersionId: '', createdAt: this.now });
    this.publish(plan.id, components, 'half-even', 'First version');
    return this.plans.must(id);
  }
  publish(planId: string, components: Component[], rounding: T.PlanVersion['rounding'], note: string): T.PlanVersion {
    const plan = this.plans.must(planId);
    for (const c of components) if (isUsage(c) && !this.meters.get(c.meterId)) fail(422, 'unknown_meter', 'That meter does not exist.');
    const version = this.planVersions.by('plan', planId).length + 1;
    const v = this.planVersions.insert({ id: this.id('pv'), planId, version, rounding, components, publishedAt: this.now, note });
    this.plans.update(planId, { currentVersionId: v.id });
    if (version > 1) {
      this.audit(`Published ${plan.name} version ${version}`, planId);
      this.emit('plan.published', { plan: plan.name, version });
    }
    return v;
  }
}

export function aggregate(meter: T.Meter, events: T.UsageEvent[]): bigint {
  if (meter.aggregation === 'sum') return sum(events.map((e) => e.quantity));
  if (meter.aggregation === 'max') return events.reduce((m, e) => (e.quantity > m ? e.quantity : m), 0n);
  return BigInt(new Set(events.map((e) => e.subject)).size);
}

type Frozen = Pick<
  T.Invoice,
  | 'id' | 'number' | 'customerId' | 'currency' | 'periodStart' | 'periodEnd' | 'planName' | 'billTo' | 'issuedAt' | 'dueAt'
  | 'subtotal' | 'creditsApplied' | 'taxName' | 'taxRate' | 'tax' | 'total' | 'balanceApplied'
>;
/** Fingerprint of everything on an invoice that must never change. */
export function sealOf(i: Frozen, lines: T.InvoiceLine[]): string {
  const head = [
    i.id, i.number, i.customerId, i.currency, i.periodStart, i.periodEnd, i.planName, i.billTo, i.issuedAt, i.dueAt,
    i.subtotal, i.creditsApplied, i.taxName, i.taxRate, i.tax, i.total, i.balanceApplied,
  ];
  const body = [...lines]
    .sort((a, b) => a.position - b.position)
    .map((l) => [
      l.position, l.kind, l.title, l.detail, l.periodStart, l.periodEnd, l.meterId, l.planVersionId, l.componentId,
      l.quantity, l.amount, l.steps.map((s) => [s.label, s.quantity, s.unit, s.per, s.amount]), l.afterSeq, l.cutoffSeq, l.correctionId,
    ]);
  return sha256Hex(JSON.stringify([head, body], (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)));
}

