/**
 * A second, independent way to price usage: walk the raw events one at a time
 * and give each the exact cost it added. It explains invoice lines, and because
 * it shares no code with the hourly windows it also checks them.
 */
import { ZERO, addDec, dec, decText, mulInt, shiftDec, toMinor } from './money.ts';
import type { Dec } from './money.ts';
import type { Tier, UsageComponent } from './pricing.ts';
import { isUsage } from './pricing.ts';
import type { Engine } from './engine.ts';
import type { Meter, Period, UsageEvent } from './types.ts';

export interface EventCost {
  event: UsageEvent;
  /** What this event added to the billed quantity. A repeat user or a lower peak adds nothing. */
  added: bigint;
  running: bigint;
  cost: string;
}

export function explainEvents(c: UsageComponent, meter: Meter, events: UsageEvent[]): { rows: EventCost[]; total: Dec } {
  const ordered = [...events].sort((a, b) => a.ts - b.ts || a.seq - b.seq);
  const seen = new Set<string>();
  let running = 0n;
  const steps = ordered.map((event) => {
    let added = event.quantity;
    if (meter.aggregation === 'max') added = event.quantity > running ? event.quantity - running : 0n;
    if (meter.aggregation === 'unique') {
      added = seen.has(event.subject) ? 0n : 1n;
      seen.add(event.subject);
    }
    running += added;
    return { event, added, running };
  });
  const tiers: Tier[] = c.kind === 'overage' ? [{ upTo: c.included, unit: '0' }, { upTo: null, unit: c.unit }] : c.tiers;
  const flatRate = c.kind === 'volume' ? tiers.find((t) => t.upTo === null || running <= BigInt(t.upTo))!.unit : null;
  let total = ZERO;
  const rows = steps.map(({ event, added, running: end }) => {
    let cost = ZERO;
    if (flatRate !== null) cost = mulInt(dec(flatRate), added);
    else {
      let from = end - added;
      for (const t of tiers) {
        const cap = t.upTo === null ? end : BigInt(t.upTo);
        const n = (end < cap ? end : cap) - from;
        if (n <= 0n) continue;
        cost = addDec(cost, mulInt(dec(t.unit), n));
        from += n;
      }
    }
    cost = shiftDec(cost, c.per.length - 1);
    total = addDec(total, cost);
    return { event, added, running: end, cost: decText(cost) };
  });
  return { rows, total };
}

/** The usage part of a period's bill, recomputed from raw events only. */
export function referenceUsageNet(e: Engine, p: Period): bigint {
  const sub = e.subscriptionOf(p.customerId)!;
  const { currency } = e.customers.must(p.customerId);
  let net = 0n;
  for (const seg of e.segments(sub, p.start, p.end))
    for (const c of seg.version.components) {
      if (!isUsage(c)) continue;
      const events = e.events
        .all()
        .filter((x) => x.customerId === p.customerId && x.meterId === c.meterId && x.voidedSeq === null && x.ts >= seg.from && x.ts < seg.to);
      net += toMinor(explainEvents(c, e.meters.must(c.meterId), events).total, currency, seg.version.rounding);
    }
  return net;
}
