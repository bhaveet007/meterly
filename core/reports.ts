/** Read models. Nothing here writes. */
import { RETRY_DAYS, amountDue, sealOf, sum } from './engine.ts';
import type { DraftLine, Engine } from './engine.ts';
import { explainEvents } from './explain.ts';
import { convert, dec, decText, formatMinor, mulInt, percentOf, toMinor } from './money.ts';
import type { Currency, RoundingMode } from './money.ts';
import { region } from './region.ts';
import { checkComponents, isUsage } from './pricing.ts';
import type { Component } from './pricing.ts';
import { DAY, addMonths, utc } from './time.ts';
import { ACCOUNTS } from './types.ts';
import type { Account, Customer, Invoice, Period, Subscription } from './types.ts';

/** Fixed sample rates, one unit of the currency in US dollars. Used for reporting only, never for billing. */
const RATES: Partial<Record<Currency, string>> = { USD: '1', EUR: '1.08', GBP: '1.27', JPY: '0.0067', INR: '0.0119', KWD: '3.26' };
/** Any other currency only appears as the visitor's own, at the size its sample prices were written in. */
const usdRate = (c: Currency): string => RATES[c] ?? decText(dec((1 / region.scale).toFixed(9)));
/** Units of a currency for one dollar, to nine significant figures. */
const fromUsd = (c: Currency): string => (c === 'INR' ? '84.0336' : decText(dec((1 / Number(usdRate(c))).toFixed(6))));
export function toReporting(e: Engine, minor: bigint, currency: Currency): bigint {
  const to = e.tenant.reportingCurrency;
  if (to === currency) return minor;
  // Go through a fine-grained dollar amount so small currencies keep their value.
  const usd = convert(minor * 1_000_000n, currency, 'USD', usdRate(currency));
  return (convert(usd, 'USD', to, fromUsd(to)) + 500_000n) / 1_000_000n;
}

const net = (lines: { amount: bigint }[]): bigint => sum(lines.map((l) => l.amount));

export const clockView = (e: Engine) => ({
  now: e.now,
  next: e
    .agenda()
    .filter((a) => a.label !== 'Sample usage' && a.label !== 'Webhook retry')
    .slice(0, 6)
    .map((a) => ({ at: a.at, label: a.label, customer: e.customers.get(a.customerId)?.name ?? '' })),
});

/** Debits first, as a journal is written. */
const postingsOf = (e: Engine, entryId: string) =>
  e.postings.by('entry', entryId).map((p) => ({ account: ACCOUNTS[p.account], amount: p.amount })).sort((a, b) => Number(b.amount > 0n) - Number(a.amount > 0n));

// ───────────────────────────── plans ─────────────────────────────

export function plansView(e: Engine) {
  return {
    meters: e.meters.all(),
    plans: e.plans.all().map((p) => ({
      ...p,
      current: e.planVersions.must(p.currentVersionId),
      versions: e.planVersions.by('plan', p.id).map((v) => ({ id: v.id, version: v.version, publishedAt: v.publishedAt, note: v.note })),
      customers: e.subscriptions
        .all()
        .filter((s) => s.status === 'active' && e.versionAt(s, Infinity)?.planId === p.id)
        .map((s) => e.customers.must(s.customerId).name),
    })),
  };
}
/** The most recent full, billed period, or the open one for a new customer. */
function samplePeriod(e: Engine, customerId: string): Period | undefined {
  const ps = e.periods.by('customer', customerId);
  return ps.filter((p) => p.status === 'closed').at(-1) ?? ps.find((p) => p.status === 'open' || p.status === 'draft');
}

/** Re-rate real sample usage with draft prices. The bill is worked out by the same code that invoices. */
export function previewPlan(e: Engine, planId: string, input: unknown, rounding: RoundingMode) {
  const components = checkComponents(input);
  const plan = e.plans.must(planId);
  const rows = e.subscriptions
    .all()
    .filter((s) => s.status === 'active' && e.versionAt(s, Infinity)?.planId === planId)
    .flatMap((s) => {
      const p = samplePeriod(e, s.customerId);
      if (!p) return [];
      const current = e.planVersions.must(plan.currentVersionId);
      const start = p.start;
      // Price the period as if the customer had spent all of it on this plan.
      const whole: Subscription = { ...s, planPhases: [{ from: 0, planVersionId: current.id }], seatPhases: [{ from: 0, seats: e.seatsAt(s, p.end) }] };
      const price = (cs: Component[], r: RoundingMode) => {
        const lines = e.rate(whole, start, p.end, () => ({ components: cs, rounding: r }));
        const pack = cs.find((c) => c.kind === 'credits');
        const usage = net(lines.filter((l) => l.kind === 'usage'));
        const paid = pack ? toMinor(dec(pack.price), plan.currency, r) : 0n;
        const credit = pack ? paid + toMinor(dec(pack.bonus), plan.currency, r) : 0n;
        return net(lines) + paid - (usage < credit ? usage : credit);
      };
      const before = price(current.components, current.rounding);
      const after = price(components, rounding);
      const usage = components.filter(isUsage).map((c) => ({ componentId: c.id, quantity: e.usage(s.customerId, e.meters.must(c.meterId), start, p.end) }));
      return [{ customerId: s.customerId, name: e.customers.must(s.customerId).name, seats: e.seatsAt(s, p.end), periodStart: p.start, periodEnd: p.end, before, after, usage }];
    });
  return { currency: plan.currency, rows, before: sum(rows.map((r) => r.before)), after: sum(rows.map((r) => r.after)) };
}

// ───────────────────────────── customers ─────────────────────────────

const daysLate = (e: Engine, i: Invoice): number => (i.status === 'open' ? Math.floor((e.now - i.dueAt) / DAY) : 0);

export const invoiceRow = (e: Engine, i: Invoice) => ({
  id: i.id, number: i.number, customerId: i.customerId, customer: i.billTo[0]!, currency: i.currency, status: i.status, issuedAt: i.issuedAt,
  periodStart: i.periodStart, periodEnd: i.periodEnd, total: i.total, due: amountDue(i), daysLate: daysLate(e, i),
  credited: sum(e.creditNotes.by('invoice', i.id).map((n) => n.total)), retrying: !!e.activeDunning(i.id),
});

function estimate(e: Engine, sub: Subscription, c: Customer) {
  const p = e.periods.by('customer', c.id).find((x) => x.status === 'open' && x.start <= e.now);
  if (!p) return null;
  const lines = e.rate(sub, p.start, p.end);
  const usage = net(lines.filter((l) => l.kind === 'usage'));
  let left = usage;
  const burn = e.burnOrder(c.id, p.end).map((g) => {
    const use = left < g.remaining ? left : g.remaining;
    left -= use;
    return { grantId: g.id, use };
  });
  const credits = usage - left;
  const subtotal = net(lines);
  const tax = percentOf(subtotal - credits, c.taxRate);
  return { periodStart: p.start, periodEnd: p.end, lines: lines.map(lineBrief), subtotal, credits, tax, total: subtotal - credits + tax, burn };
}
const lineBrief = (l: DraftLine) => ({
  kind: l.kind, title: l.title, detail: l.detail, amount: l.amount, quantity: l.quantity, steps: l.steps, periodStart: l.periodStart, periodEnd: l.periodEnd,
});

export function pendingCorrections(e: Engine, customerId?: string) {
  return e.periods
    .by('dirty', 'true')
    .filter((p) => p.status === 'closed' && (!customerId || p.customerId === customerId))
    .map((p) => {
      const c = e.customers.must(p.customerId);
      const after = net(e.rate(e.subscriptionOf(p.customerId)!, p.start, p.end));
      return {
        periodId: p.id, customerId: c.id, customer: c.name, currency: c.currency, periodStart: p.start, periodEnd: p.end, billed: p.billedNet,
        corrected: after, difference: after - p.billedNet, events: e.changedEvents(p).length,
      };
    });
}

export function customersView(e: Engine) {
  return e.customers.all().map((c) => {
    const sub = e.subscriptionOf(c.id)!;
    const invoices = e.invoices.by('customer', c.id);
    const est = estimate(e, sub, c);
    return {
      id: c.id, name: c.name, currency: c.currency, plan: e.plans.must(e.lastVersion(sub).planId).name, status: sub.status, since: sub.startedAt,
      seats: e.seatsAt(sub, e.now), soFar: est?.subtotal ?? 0n, due: sum(invoices.filter((i) => i.status === 'open').map(amountDue)),
      retrying: invoices.some((i) => e.activeDunning(i.id)), mrr: toReporting(e, mrrAt(e, sub, e.now), c.currency),
    };
  });
}

export function customerView(e: Engine, id: string) {
  const c = e.customers.must(id);
  const sub = e.subscriptionOf(id)!;
  const version = e.lastVersion(sub);
  const plan = e.plans.must(version.planId);
  const hasSeats = version.components.some((x) => x.kind === 'seat');
  return {
    customer: { id: c.id, name: c.name, contact: c.contact, email: c.email, address: c.address, currency: c.currency, taxName: c.taxName, taxRate: c.taxRate, testMethod: c.testMethod, balance: c.balance },
    subscription: { status: sub.status, startedAt: sub.startedAt, anchorDay: sub.anchorDay, seats: e.seatsAt(sub, Infinity), hasSeats },
    plan: { id: plan.id, name: plan.name, tagline: plan.tagline, components: version.components, version: version.version },
    plans: e.plans.all().filter((p) => p.currency === c.currency).map((p) => ({ id: p.id, name: p.name, tagline: p.tagline })),
    history: [
      ...sub.planPhases.map((p) => ({ at: p.from, text: p.planVersionId ? `${e.plans.must(e.planVersions.must(p.planVersionId).planId).name}, version ${e.planVersions.must(p.planVersionId).version}` : 'Paused' })),
      ...(hasSeats ? sub.seatPhases.map((p) => ({ at: p.from, text: `${p.seats} seats` })) : []),
    ].sort((a, b) => b.at - a.at),
    estimate: estimate(e, sub, c),
    usage: c.traffic.map((t) => {
      const m = e.meters.all().find((x) => x.key === t.meter)!;
      return { meterId: m.id, name: m.name, unit: m.unit, aggregation: m.aggregation, days: dailyUsage(e, id, m.id, 30) };
    }),
    grants: e.grants.by('customer', id).map((g) => ({ ...g })).sort((a, b) => a.expiresAt - b.expiresAt || (a.kind === 'promotional' ? -1 : 1)),
    corrections: pendingCorrections(e, id),
    invoices: e.invoices.by('customer', id).map((i) => invoiceRow(e, i)).reverse(),
    messages: e.messages.by('customer', id).slice(-20).reverse(),
  };
}

export function dailyUsage(e: Engine, customerId: string, meterId: string, days: number) {
  const m = e.meters.must(meterId);
  const today = Math.floor(e.now / DAY) * DAY;
  return Array.from({ length: days }, (_, i) => {
    const day = today - (days - 1 - i) * DAY;
    return { day, value: e.usage(customerId, m, day, day + DAY) };
  });
}

// ───────────────────────────── usage ─────────────────────────────

export function usageView(e: Engine, customerId: string | null, limit: number) {
  const name = (id: string): string => e.customers.get(id)?.name ?? id;
  const all = e.events.all();
  const tape = [];
  for (let i = all.length - 1; i >= 0 && tape.length < limit; i--) {
    const x = all[i]!;
    if (customerId && x.customerId !== customerId) continue;
    const m = e.meters.must(x.meterId);
    tape.push({ id: x.id, seq: x.seq, customerId: x.customerId, customer: name(x.customerId), meter: m.name, unit: m.unit, ts: x.ts, quantity: x.quantity, timing: x.timing, voided: x.voidedSeq !== null });
  }
  return {
    tape,
    totals: { events: all.length, duplicates: e.tenant.duplicateEvents, rejected: e.rejections.size, windows: e.windows.size },
    rejections: e.rejections.all().slice(-8).reverse(),
    corrections: pendingCorrections(e),
    customers: e.customers
      .all()
      .filter((c) => e.subscriptionOf(c.id)?.status === 'active')
      .map((c) => ({ id: c.id, name: c.name, currency: c.currency, meters: c.traffic.map((t) => e.meters.all().find((m) => m.key === t.meter)!) })),
  };
}

// ───────────────────────────── invoices ─────────────────────────────

export function invoiceView(e: Engine, id: string) {
  const i = e.invoices.must(id);
  const lines = e.lines.by('invoice', id).sort((a, b) => a.position - b.position);
  const entries = [
    ...e.entries.by('ref', id),
    ...e.attempts.by('invoice', id).flatMap((a) => e.entries.by('ref', a.id)),
    ...e.creditNotes.by('invoice', id).flatMap((n) => e.entries.by('ref', n.id)),
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    seller: { name: e.tenant.name, lines: ['1 Example Way', 'Sample City'] },
    invoice: { ...i, due: amountDue(i), daysLate: daysLate(e, i), creditable: e.creditable(i), sealed: sealOf(i, lines) === i.seal },
    lines,
    burns: e.burns.by('invoice', id).sort((a, b) => a.position - b.position).map((b) => {
      const g = e.grants.must(b.grantId);
      return { position: b.position, amount: b.amount, source: g.source, kind: g.kind, expiresAt: g.expiresAt };
    }),
    creditNotes: e.creditNotes.by('invoice', id),
    attempts: e.attempts.by('invoice', id),
    dunning: e.dunning.by('invoice', id).at(-1) ?? null,
    entries: entries.map((x) => ({ ...x, postings: postingsOf(e, x.id) })),
  };
}

/** The events behind one line, and proof that they add up to it. */
export function explainLine(e: Engine, invoiceId: string, lineId: string, offset: number, limit: number) {
  const inv = e.invoices.must(invoiceId);
  const line = e.lines.must(lineId);
  const sub = e.subscriptionOf(inv.customerId)!;
  if (line.kind === 'correction') {
    const events = e.meters.all().flatMap((m) =>
      e.events.by('stream', `${inv.customerId}|${m.id}`).filter(
        (x) => x.ts >= line.periodStart && x.ts < line.periodEnd && x.seq <= line.cutoffSeq &&
          (x.seq > line.afterSeq) !== (x.voidedSeq !== null && x.voidedSeq > line.afterSeq && x.voidedSeq <= line.cutoffSeq),
      ),
    );
    return {
      total: events.length, unit: '', aggregation: 'sum' as const, days: [], matches: BigInt(events.length) === line.quantity,
      rows: events.slice(offset, offset + limit).map((x) => ({ id: x.id, ts: x.ts, receivedAt: x.receivedAt, quantity: x.quantity, added: x.quantity, running: 0n, cost: '', timing: x.timing, subject: x.subject })),
    };
  }
  const component = line.planVersionId ? e.planVersions.must(line.planVersionId).components.find((c) => c.id === line.componentId) : undefined;
  if (!component || !isUsage(component) || !line.meterId || !sub) return null;
  const meter = e.meters.must(line.meterId);
  const events = e.eventsIn(inv.customerId, line.meterId, line.periodStart, line.periodEnd, line.afterSeq, line.cutoffSeq);
  const { rows, total } = explainEvents(component, meter, events);
  const running = rows.at(-1)?.running ?? 0n;
  const rounding = e.planVersions.must(line.planVersionId!).rounding;
  const days = new Map<number, bigint>();
  for (const r of rows) {
    const d = Math.floor(r.event.ts / DAY) * DAY;
    days.set(d, (days.get(d) ?? 0n) + r.added);
  }
  return {
    total: rows.length, unit: meter.unit, aggregation: meter.aggregation,
    matches: running === line.quantity && toMinor(total, inv.currency, rounding) === line.amount,
    days: [...days].map(([day, value]) => ({ day, value })),
    rows: rows.slice(offset, offset + limit).map((r) => ({
      id: r.event.id, ts: r.event.ts, receivedAt: r.event.receivedAt, quantity: r.event.quantity, added: r.added, running: r.running, cost: r.cost, timing: r.event.timing, subject: r.event.subject,
    })),
  };
}

// ───────────────────────────── recovery ─────────────────────────────

export function recoveryView(e: Engine) {
  const rows = e.dunning.all().map((d) => {
    const i = e.invoices.must(d.invoiceId);
    return {
      ...d, number: i.number, customer: i.billTo[0]!, currency: i.currency, due: amountDue(i), total: i.total, invoiceStatus: i.status,
      testMethod: e.customers.must(d.customerId).testMethod,
      schedule: RETRY_DAYS.map((n) => d.startedAt + n * DAY),
      attempts: e.attempts.by('invoice', i.id).map((a) => ({ at: a.createdAt, status: a.status, code: a.code, trigger: a.trigger })),
      messages: e.messages.by('customer', d.customerId).filter((m) => m.invoiceId === i.id && m.at >= d.startedAt).map((m) => ({ at: m.at, subject: m.subject, body: m.body })),
      reporting: toReporting(e, i.total, i.currency),
    };
  });
  const total = (st: string): bigint => sum(rows.filter((r) => r.status === st).map((r) => r.reporting));
  return {
    currency: e.tenant.reportingCurrency, retryDays: [...RETRY_DAYS],
    active: rows.filter((r) => r.status === 'active').sort((a, b) => a.nextAt! - b.nextAt!),
    ended: rows.filter((r) => r.status !== 'active').sort((a, b) => b.endedAt! - a.endedAt!),
    totals: { atRisk: total('active'), recovered: total('recovered'), lost: total('exhausted') },
  };
}

// ───────────────────────────── finance ─────────────────────────────

/** Contracted monthly revenue: platform, seats and credit packs, or the commitment if that is higher. Usage is excluded. */
export function mrrAt(e: Engine, sub: Subscription, t: number): bigint {
  const v = e.versionAt(sub, t);
  if (!v) return 0n;
  const { currency } = e.customers.must(sub.customerId);
  let fixed = 0n;
  let commit = 0n;
  for (const c of v.components) {
    if (c.kind === 'flat') fixed += toMinor(dec(c.amount), currency, v.rounding);
    if (c.kind === 'credits') fixed += toMinor(dec(c.price), currency, v.rounding);
    if (c.kind === 'seat') fixed += toMinor(mulInt(dec(c.unit), BigInt(Math.max(0, e.seatsAt(sub, t) - c.included))), currency, v.rounding);
    if (c.kind === 'minimum') commit = toMinor(dec(c.amount), currency, v.rounding);
  }
  return fixed > commit ? fixed : commit;
}

export function mrrMovement(e: Engine) {
  const subs = e.subscriptions.all();
  if (!subs.length) return [];
  const first = new Date(Math.min(...subs.map((s) => s.startedAt)));
  const out = [];
  let from = utc(first.getUTCFullYear(), first.getUTCMonth() + 1, 1);
  while (from <= e.now) {
    const next = addMonths(from, 1);
    const to = Math.min(next, e.now + 1);
    const m = { month: from, partial: next > e.now, opening: 0n, fresh: 0n, expansion: 0n, contraction: 0n, churn: 0n, closing: 0n, notes: [] as string[] };
    for (const s of subs) {
      const c = e.customers.must(s.customerId);
      const a = toReporting(e, mrrAt(e, s, from - 1), c.currency);
      const b = toReporting(e, mrrAt(e, s, to - 1), c.currency);
      m.opening += a;
      m.closing += b;
      if (a === b) continue;
      const kind = a === 0n ? 'fresh' : b === 0n ? 'churn' : b > a ? 'expansion' : 'contraction';
      m[kind] += b - a;
      m.notes.push(`${c.name}: ${{ fresh: 'started', churn: 'left', expansion: 'grew', contraction: 'shrank' }[kind]}`);
    }
    out.push(m);
    from = next;
  }
  return out;
}

export interface Check {
  name: string;
  detail: string;
  ok: boolean;
  sides: { label: string; left: string; right: string }[];
}

/** Compare every balance with a second, separate source. Differences are shown, not hidden. */
export function reconcile(e: Engine): Check[] {
  const currencies = [...new Set(e.customers.all().map((c) => c.currency))];
  const balance = new Map<string, bigint>();
  const perEntry = new Map<string, bigint>();
  for (const p of e.postings.all()) {
    const k = `${p.account}/${p.currency}`;
    balance.set(k, (balance.get(k) ?? 0n) + p.amount);
    perEntry.set(p.entryId, (perEntry.get(p.entryId) ?? 0n) + p.amount);
  }
  const compare = (name: string, detail: string, account: Account, sign: 1n | -1n, source: (c: Currency) => bigint): Check => {
    const sides = currencies.map((c) => ({ c, left: sign * (balance.get(`${account}/${c}`) ?? 0n), right: source(c) }));
    return {
      name, detail, ok: sides.every((s) => s.left === s.right),
      sides: sides.map((s) => ({ label: s.c, left: formatMinor(s.left, s.c), right: formatMinor(s.right, s.c) })),
    };
  };
  const invoices = e.invoices.all();
  const count = (name: string, detail: string, good: number, all: number): Check => ({
    name, detail, ok: good === all, sides: [{ label: 'Checked', left: String(good), right: String(all) }],
  });
  const unbalanced = [...perEntry.values()].filter((v) => v !== 0n).length;
  const usageLines = e.lines.all().filter((l) => l.kind === 'usage');
  const derived = usageLines.filter((l) => explainLine(e, l.invoiceId, l.id, 0, 0)?.matches).length;
  return [
    count('Every journal entry balances', 'Debits equal credits, entry by entry', perEntry.size - unbalanced, e.entries.size),
    compare('Receivables match unpaid invoices', 'Ledger balance against the sum still due on open invoices', 'receivable', 1n, (c) => sum(invoices.filter((i) => i.currency === c && i.status === 'open').map(amountDue))),
    compare('Cash matches the processor', 'Ledger cash against the processor’s own record of charges', 'cash', 1n, (c) => sum(e.charges.all().filter((x) => x.currency === c && x.outcome === 'succeeded').map((x) => x.amount))),
    compare('Prepaid credits match what customers hold', 'Liability against unspent paid credits', 'deferred_credits', -1n, (c) => sum(e.grants.all().filter((g) => g.kind === 'paid' && e.customers.must(g.customerId).currency === c).map((g) => g.remaining))),
    compare('Customer balances match', 'Liability against balances on customer accounts', 'customer_balance', -1n, (c) => sum(e.customers.all().filter((x) => x.currency === c).map((x) => x.balance))),
    compare('Tax matches invoices and credit notes', 'Tax payable against tax charged less tax credited', 'tax_payable', -1n, (c) => sum(invoices.filter((i) => i.currency === c && i.status !== 'void').map((i) => i.tax)) - sum(e.creditNotes.all().filter((n) => n.currency === c).map((n) => n.tax))),
    count('Usage lines come out the same from raw events', 'Each metered line priced again, event by event', derived, usageLines.length),
    count('Issued invoices are unchanged', 'Fingerprint of every invoice worked out again', invoices.filter((i) => sealOf(i, e.lines.by('invoice', i.id)) === i.seal).length, invoices.length),
  ];
}

export function financeView(e: Engine) {
  const trial = new Map<Currency, Map<Account, bigint>>();
  for (const p of e.postings.all()) {
    const t = trial.get(p.currency) ?? new Map<Account, bigint>();
    t.set(p.account, (t.get(p.account) ?? 0n) + p.amount);
    trial.set(p.currency, t);
  }
  const months = mrrMovement(e);
  const billed = months.map((m) => {
    const end = addMonths(m.month, 1);
    const inMonth = e.invoices.all().filter((i) => i.status !== 'void' && i.issuedAt >= m.month && i.issuedAt < end);
    return { month: m.month, amount: sum(inMonth.map((i) => toReporting(e, i.total, i.currency))) };
  });
  return {
    currency: e.tenant.reportingCurrency, months, billed, checks: reconcile(e),
    rates: Object.fromEntries([...trial.keys()].map((c) => [c, usdRate(c)])),
    trial: [...trial].map(([currency, t]) => ({
      currency,
      rows: (Object.keys(ACCOUNTS) as Account[]).filter((a) => t.has(a)).map((a) => ({ account: ACCOUNTS[a], amount: t.get(a)! })),
    })),
  };
}

export const journalView = (e: Engine, limit: number) =>
  e.entries.all().slice(-limit).reverse().map((x) => ({
    ...x, customer: e.customers.get(x.customerId)?.name ?? '',
    postings: postingsOf(e, x.id),
  }));

export function webhooksView(e: Engine) {
  const t = e.tenant;
  return {
    mode: t.webhookMode, url: t.webhookUrl,
    outbound: e.deliveries.all().slice(-40).reverse(),
    counts: { delivered: e.deliveries.by('status', 'delivered').length, pending: e.deliveries.by('status', 'pending').length, failed: e.deliveries.by('status', 'failed').length },
    inbound: e.processorEvents.all().slice(-14).reverse().map((x) => ({ id: x.id, type: x.type, receivedAt: x.receivedAt, outcome: x.outcome, copies: x.copies, signature: x.signature, body: x.body })),
    duplicates: t.duplicateWebhooks, refused: t.refusedWebhooks,
  };
}
