/** Misbehaving senders, for visitors and tests. Everything here goes through the public ingest path. */
import { amountDue, fail, hash32, sum } from './engine.ts';
import type { Engine, EventInput, IngestResult } from './engine.ts';
import { referenceUsageNet } from './explain.ts';
import { signPayload } from './hash.ts';
import { DAY, HOUR } from './time.ts';
import type { Period } from './types.ts';

export type Scenario = 'normal' | 'duplicates' | 'shuffled' | 'late' | 'conflict' | 'everything';
export const SCENARIOS: Scenario[] = ['normal', 'duplicates', 'shuffled', 'late', 'conflict', 'everything'];

export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
export function shuffle<X>(xs: X[], rand: () => number): X[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const k = Math.floor(rand() * (i + 1));
    [out[i], out[k]] = [out[k]!, out[i]!];
  }
  return out;
}

export interface LabReport {
  scenario: Scenario;
  sent: number;
  unique: number;
  outcomes: { accepted: number; duplicate: number; conflict: number; rejected: number; late: number; outOfOrder: number };
  /** Primary meter for the open period. `expected` is the sender's own tally. */
  meter: { name: string; unit: string; before: bigint; after: bigint; expected: bigint };
  bill: { before: bigint; after: bigint; reference: bigint };
  closed: { start: number; end: number; billed: bigint; corrected: bigint } | null;
  results: IngestResult[];
}

const net = (e: Engine, p: Period): bigint => sum(e.rate(e.subscriptionOf(p.customerId)!, p.start, p.end).map((l) => l.amount));
const usageNet = (e: Engine, p: Period): bigint =>
  sum(e.rate(e.subscriptionOf(p.customerId)!, p.start, p.end).filter((l) => l.kind === 'usage').map((l) => l.amount));

export function runScenario(e: Engine, customerId: string, scenario: Scenario, count: number): LabReport {
  const cust = e.customers.must(customerId);
  const sub = e.subscriptionOf(customerId);
  const periods = e.periods.by('customer', customerId);
  const open = periods.find((p) => p.status === 'open');
  const shape = cust.traffic[0];
  if (!sub || !open || !shape || !e.versionAt(sub, e.now)) return fail(409, 'not_active', 'This customer has no active plan to meter.');
  const closed = periods.filter((p) => p.status === 'closed' && e.now - p.end < 40 * DAY).at(-1);
  const meter = e.meters.all().find((m) => m.key === shape.meter)!;
  const rand = rng(hash32(`${customerId}/${e.tenant.seq}/${e.tenant.nextId}`));
  const n = Math.min(Math.max(count, 1), 200);

  const make = (i: number, ts: number): EventInput => ({
    id: `lab_${e.tenant.nextId.toString(36)}_${e.tenant.seq.toString(36)}_${i}`,
    customerId,
    ts,
    ...e.sampleQuantity({ meter: shape.meter, daily: shape.daily }, Math.floor(rand() * 2 ** 32), e.now),
  });
  const between = (from: number, to: number): number => Math.floor(from + rand() * (to - from));
  const recent = (i: number): EventInput => make(i, between(Math.max(open.start, e.now - 3 * DAY), e.now));
  const previous = (k: number): EventInput[] =>
    e.events
      .by('stream', `${customerId}|${meter.id}`)
      .slice(-k)
      .map((x) => ({ id: x.id, customerId, meter: meter.key, ts: x.ts, quantity: x.quantity.toString(), ...(x.subject ? { subject: x.subject } : {}) }));
  const late = (k: number): EventInput[] => {
    if (!closed) return fail(409, 'no_closed_period', 'This customer has not been billed yet, so nothing can be late.');
    return Array.from({ length: k }, (_, i) => make(i + 5000, between(closed.end - 5 * DAY, closed.end - HOUR)));
  };
  const altered = (xs: EventInput[]): EventInput[] => xs.map((x) => ({ ...x, quantity: (BigInt(x.quantity) * 7n + 1n).toString() }));

  let batch: EventInput[];
  switch (scenario) {
    case 'normal':
      batch = Array.from({ length: n }, (_, i) => make(i, e.now - (n - 1 - i) * 1000)).filter((x) => x.ts >= open.start);
      break;
    case 'duplicates':
      batch = Array.from({ length: 4 }, () => previous(n)).flat();
      break;
    case 'shuffled':
      batch = shuffle(Array.from({ length: n }, (_, i) => recent(i)), rand);
      break;
    case 'late':
      batch = late(Math.min(n, 12));
      break;
    case 'conflict':
      batch = altered(previous(Math.min(n, 8)));
      break;
    case 'everything': {
      const fresh = Array.from({ length: n }, (_, i) => recent(i));
      const repeats = Array.from({ length: n * 2 }, () => fresh[Math.floor(rand() * fresh.length)]!);
      batch = shuffle([...fresh, ...repeats, ...(closed ? late(6) : []), ...previous(10)], rand);
      batch.push(...altered(previous(4)));
    }
  }

  const before = e.usage(customerId, meter, open.start, open.end);
  const billBefore = net(e, open);
  const billed = closed ? net(e, closed) : 0n;
  const known = new Set<string>();
  const subjects = new Set(e.windows.by('stream', `${customerId}|${meter.id}`).filter((w) => w.hour >= open.start).flatMap((w) => w.subjects));
  // The sender's own tally of what it meant to send, kept apart from the engine.
  let expected = before;
  for (const x of batch) {
    if (known.has(x.id) || e.events.get(x.id) || x.ts < open.start) continue;
    known.add(x.id);
    const q = BigInt(x.quantity);
    if (meter.aggregation === 'sum') expected += q;
    else if (meter.aggregation === 'max') expected = q > expected ? q : expected;
    else if (!subjects.has(x.subject!)) {
      subjects.add(x.subject!);
      expected += 1n;
    }
  }
  const results = e.ingest(batch);
  const tally = (f: (r: IngestResult) => boolean): number => results.filter(f).length;
  const billAfter = net(e, open);
  return {
    scenario,
    sent: batch.length,
    unique: new Set(batch.map((x) => x.id)).size,
    outcomes: {
      accepted: tally((r) => r.outcome === 'accepted'),
      duplicate: tally((r) => r.outcome === 'duplicate'),
      conflict: tally((r) => r.outcome === 'conflict'),
      rejected: tally((r) => r.outcome === 'rejected'),
      late: tally((r) => r.timing === 'late'),
      outOfOrder: tally((r) => r.timing === 'out_of_order'),
    },
    meter: { name: meter.name, unit: meter.unit, before, after: e.usage(customerId, meter, open.start, open.end), expected },
    // The reference replaces the metered part of the bill with a fresh count from raw events.
    bill: { before: billBefore, after: billAfter, reference: billAfter - usageNet(e, open) + referenceUsageNet(e, open) },
    closed: closed ? { start: closed.start, end: closed.end, billed, corrected: net(e, closed) } : null,
    results: results.slice(-40),
  };
}

export interface StormReport {
  sent: number;
  applied: number;
  duplicate: number;
  badSignature: number;
  stale: number;
  ignored: number;
  cashBefore: bigint;
  cashAfter: bigint;
  dueBefore: bigint;
  dueAfter: bigint;
}

/** Replay real processor webhooks many times, shuffled, with forgeries and old signatures mixed in. */
export function webhookStorm(e: Engine, size: number): StormReport {
  const source = e.processorEvents.all().slice(-6);
  if (source.length === 0) return fail(409, 'no_webhooks', 'No payment webhooks have arrived yet.');
  const rand = rng(hash32(`storm/${e.tenant.nextId}/${e.tenant.duplicateWebhooks}`));
  const secret = e.tenant.processorSecret;
  const cash = (): bigint => sum(e.postings.all().filter((p) => p.account === 'cash').map((p) => p.amount));
  const due = (): bigint => sum(e.invoices.all().map(amountDue));
  const report: StormReport = {
    sent: size, applied: 0, duplicate: 0, badSignature: 0, stale: 0, ignored: 0,
    cashBefore: cash(), cashAfter: 0n, dueBefore: due(), dueAfter: 0n,
  };
  for (let i = 0; i < size; i++) {
    const { body } = source[Math.floor(rand() * source.length)]!;
    const roll = rand();
    const result =
      roll < 0.06
        ? e.receiveProcessorEvent(body.replace(/"amount":"(\d+)"/, '"amount":"9$1"'), signPayload(secret, body, e.now))
        : roll < 0.12
          ? e.receiveProcessorEvent(body, signPayload(secret, body, e.now - HOUR))
          : e.receiveProcessorEvent(body, signPayload(secret, body, e.now));
    if (result === 'bad_signature') report.badSignature++;
    else report[result]++;
  }
  report.cashAfter = cash();
  report.dueAfter = due();
  return report;
}
