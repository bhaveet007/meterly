/** Plan components and the arithmetic that turns quantities into money. Pure functions only. */
import { ZERO, addDec, dec, decText, formatQty, mulInt, shiftDec } from './money.ts';
import type { Dec } from './money.ts';
import type { Step } from './types.ts';

export interface Tier {
  /** Inclusive upper bound; null on the last tier. */
  upTo: string | null;
  unit: string;
}
interface UsageBase {
  id: string;
  name: string;
  meterId: string;
  /** Prices are quoted per 1, 10, 100 … units. Powers of ten keep every product exact. */
  per: string;
}
export type Component =
  | { id: string; kind: 'flat'; name: string; amount: string }
  | { id: string; kind: 'seat'; name: string; unit: string; included: number }
  | (UsageBase & { kind: 'tiered'; tiers: Tier[] })
  | (UsageBase & { kind: 'volume'; tiers: Tier[] })
  | (UsageBase & { kind: 'overage'; included: string; unit: string })
  | { id: string; kind: 'credits'; name: string; price: string; bonus: string; periods: number }
  | { id: string; kind: 'minimum'; name: string; amount: string };
export type UsageComponent = Extract<Component, { meterId: string }>;

export const isUsage = (c: Component): c is UsageComponent => 'meterId' in c;

export class PlanError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.field = field;
  }
}

const PRICE = /^\d{1,9}(\.\d{1,8})?$/;
const QTY = /^\d{1,15}$/;
export const PER = ['1', '10', '100', '1000', '10000', '100000', '1000000'];

/** Reject anything the rating code could not price exactly. Input may be untrusted. */
export function checkComponents(input: unknown): Component[] {
  if (!Array.isArray(input) || input.length === 0) throw new PlanError('', 'A plan needs at least one charge.');
  if (input.length > 12) throw new PlanError('', 'A plan can have up to 12 charges.');
  const ids = new Set<string>();
  const meters = new Set<string>();
  const once = new Set<string>();
  const price = (v: unknown, f: string): string => {
    if (typeof v !== 'string' || !PRICE.test(v)) throw new PlanError(f, 'Enter a price such as 12 or 0.0025.');
    return v;
  };
  const qty = (v: unknown, f: string): string => {
    if (typeof v !== 'string' || !QTY.test(v)) throw new PlanError(f, 'Enter a whole number.');
    return BigInt(v).toString();
  };
  return input.map((raw: Record<string, unknown>, i): Component => {
    if (typeof raw !== 'object' || raw === null) throw new PlanError('', 'Unreadable charge.');
    const id = typeof raw['id'] === 'string' && /^[\w-]{1,24}$/.test(raw['id']) ? raw['id'] : `c${i + 1}`;
    if (ids.has(id)) throw new PlanError(id, 'Two charges share an id.');
    ids.add(id);
    const name = typeof raw['name'] === 'string' ? raw['name'].trim().slice(0, 60) : '';
    if (!name) throw new PlanError(`${id}.name`, 'Give the charge a name.');
    const kind = raw['kind'];
    if (kind === 'flat' || kind === 'credits' || kind === 'minimum') {
      if (kind !== 'flat' && once.has(kind)) throw new PlanError(id, `A plan can have one ${kind} charge.`);
      once.add(kind);
    }
    switch (kind) {
      case 'flat':
      case 'minimum':
        return { id, kind, name, amount: price(raw['amount'], `${id}.amount`) };
      case 'seat': {
        if (once.has('seat')) throw new PlanError(id, 'A plan can have one per-seat charge.');
        once.add('seat');
        const included = Number(raw['included']);
        if (!Number.isInteger(included) || included < 0 || included > 100000)
          throw new PlanError(`${id}.included`, 'Included seats must be a whole number.');
        return { id, kind, name, unit: price(raw['unit'], `${id}.unit`), included };
      }
      case 'credits': {
        const periods = Number(raw['periods']);
        if (!Number.isInteger(periods) || periods < 1 || periods > 24)
          throw new PlanError(`${id}.periods`, 'Credits can last 1 to 24 months.');
        return {
          id,
          kind,
          name,
          price: price(raw['price'], `${id}.price`),
          bonus: price(raw['bonus'], `${id}.bonus`),
          periods,
        };
      }
      case 'tiered':
      case 'volume':
      case 'overage': {
        const meterId = String(raw['meterId'] ?? '');
        if (meters.has(meterId)) throw new PlanError(`${id}.meterId`, 'Each meter can be priced once per plan.');
        meters.add(meterId);
        const per = String(raw['per'] ?? '1');
        if (!PER.includes(per)) throw new PlanError(`${id}.per`, 'Price per 1, 10, 100 … 1,000,000 units.');
        const base = { id, name, meterId, per };
        if (kind === 'overage')
          return { ...base, kind, included: qty(raw['included'], `${id}.included`), unit: price(raw['unit'], `${id}.unit`) };
        const tiers = raw['tiers'];
        if (!Array.isArray(tiers) || tiers.length < 1 || tiers.length > 8)
          throw new PlanError(`${id}.tiers`, 'Use 1 to 8 tiers.');
        let last = 0n;
        const checked = tiers.map((t: Tier, n): Tier => {
          const unit = price(t?.unit, `${id}.tiers.${n}.unit`);
          if (n === tiers.length - 1) return { upTo: null, unit };
          const upTo = qty(t?.upTo, `${id}.tiers.${n}.upTo`);
          if (BigInt(upTo) <= last) throw new PlanError(`${id}.tiers.${n}.upTo`, 'Each tier must end above the one before.');
          last = BigInt(upTo);
          return { upTo, unit };
        });
        return { ...base, kind, tiers: checked };
      }
      default:
        throw new PlanError(id, 'Unknown kind of charge.');
    }
  });
}

const zeros = (per: string): number => per.length - 1;
const charge = (qty: bigint, unit: string, per: string): Dec => shiftDec(mulInt(dec(unit), qty), zeros(per));

export interface Rated {
  amount: Dec;
  steps: Step[];
}

/** Price a quantity. The result is exact; rounding happens once, on the invoice line. */
export function rateUsage(c: UsageComponent, qty: bigint): Rated {
  const step = (label: string, n: bigint, unit: string): Step => ({
    label,
    quantity: n.toString(),
    unit,
    per: c.per,
    amount: decText(charge(n, unit, c.per)),
  });
  if (c.kind === 'overage') {
    const included = BigInt(c.included);
    const over = qty > included ? qty - included : 0n;
    const steps = [];
    if (included > 0n) steps.push(step(`First ${formatQty(included)} included`, qty < included ? qty : included, '0'));
    if (over > 0n || included === 0n) steps.push(step(included > 0n ? `Above ${formatQty(included)}` : 'All units', over, c.unit));
    return { amount: charge(over, c.unit, c.per), steps };
  }
  if (c.kind === 'volume') {
    let from = 0n;
    for (const t of c.tiers) {
      if (t.upTo === null || qty <= BigInt(t.upTo)) {
        const label = t.upTo === null ? `Volume above ${formatQty(from)}` : `Volume up to ${formatQty(t.upTo)}`;
        return { amount: charge(qty, t.unit, c.per), steps: [step(`${label}: one price for every unit`, qty, t.unit)] };
      }
      from = BigInt(t.upTo);
    }
    throw new Error('volume tiers have no open end');
  }
  let amount = ZERO;
  let from = 0n;
  const steps: Step[] = [];
  for (const t of c.tiers) {
    const top = t.upTo === null ? qty : BigInt(t.upTo) < qty ? BigInt(t.upTo) : qty;
    const n = top - from;
    if (n <= 0n && steps.length) break;
    amount = addDec(amount, charge(n, t.unit, c.per));
    steps.push(
      step(t.upTo === null ? `Above ${formatQty(from)}` : `${formatQty(from + 1n)} to ${formatQty(t.upTo)}`, n, t.unit),
    );
    if (t.upTo === null || qty <= BigInt(t.upTo)) break;
    from = BigInt(t.upTo);
  }
  return { amount, steps };
}
