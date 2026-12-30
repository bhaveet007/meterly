/**
 * The HTTP contract, without HTTP. The Node server and the browser worker both
 * call `handle`, so permissions and validation are the same in either place.
 */
import { BillingError, fail } from './engine.ts';
import type { Engine, EventInput } from './engine.ts';
import { hmacHex, sameText } from './hash.ts';
import { SCENARIOS, runScenario, webhookStorm } from './lab.ts';
import type { Scenario } from './lab.ts';
import { CURRENCIES, ROUNDING_MODES, dec, formatMinor, toMinor } from './money.ts';
import type { Currency, RoundingMode } from './money.ts';
import { PlanError, checkComponents } from './pricing.ts';
import * as R from './reports.ts';
import { region } from './region.ts';
import { PORTAL_CUSTOMER, TENANTS } from './seed.ts';
import type { TenantId } from './seed.ts';
import type { Change } from './store.ts';
import { DAY, addMonths } from './time.ts';
import type { TestMethod } from './types.ts';

export type Role = 'admin' | 'support' | 'customer';
export interface Session {
  tenantId: TenantId;
  role: Role;
  customerId: string | null;
}
/** Support agents can credit up to this much of an invoice, in its own currency's major units. */
export const SUPPORT_CREDIT_LIMIT: Partial<Record<Currency, string>> = { [region.currency]: String(100 * region.scale), USD: '100', EUR: '100', GBP: '80', JPY: '15000', INR: '8000', KWD: '30' };
const METHODS: TestMethod[] = ['always_succeeds', 'insufficient_funds', 'fails_twice', 'expired'];

export function createToken(secret: string, s: Session, expiresAt: number): string {
  const body = [s.tenantId, s.role, s.customerId ?? '', expiresAt].join('~');
  return `${body}~${hmacHex(secret, body)}`;
}
export function readToken(secret: string, token: string, now: number): Session | null {
  const cut = token.lastIndexOf('~');
  if (cut < 0 || !sameText(hmacHex(secret, token.slice(0, cut)), token.slice(cut + 1))) return null;
  const [tenantId, role, customerId, exp] = token.slice(0, cut).split('~');
  return Number(exp) > now ? { tenantId: tenantId as TenantId, role: role as Role, customerId: customerId || null } : null;
}
/** Demo sign-in: choose a role, no password and no account. */
export function demoSession(body: unknown): Session {
  const b = (body ?? {}) as { role?: string; tenantId?: string };
  const tenant = TENANTS.find((t) => t.id === b.tenantId) ?? fail(422, 'bad_tenant', 'Choose a workspace.');
  if (b.role !== 'admin' && b.role !== 'support' && b.role !== 'customer') return fail(422, 'bad_role', 'Choose a role.');
  return { tenantId: tenant.id, role: b.role, customerId: b.role === 'customer' ? PORTAL_CUSTOMER[tenant.id] : null };
}

export interface ApiRequest {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
}
export interface ApiResponse {
  status: number;
  body: unknown;
  /** Present on commands: persist these, then commit; roll back if that fails. */
  unit?: { changes: Change[]; commit(): void; rollback(): void };
}
interface Ctx {
  e: Engine;
  s: Session;
  p: Record<string, string>;
  q: Record<string, string>;
  b: Record<string, unknown>;
}
type Handler = (c: Ctx) => unknown;
interface Route {
  method: 'GET' | 'POST';
  parts: string[];
  roles: Role[];
  run: Handler;
}

const STAFF: Role[] = ['admin', 'support'];
const ALL: Role[] = ['admin', 'support', 'customer'];
const ADMIN: Role[] = ['admin'];
const routes: Route[] = [];
const get = (path: string, roles: Role[], run: Handler): void => void routes.push({ method: 'GET', parts: path.split('/'), roles, run });
const post = (path: string, roles: Role[], run: Handler): void => void routes.push({ method: 'POST', parts: path.split('/'), roles, run });

const missing = (): never => fail(404, 'not_found', 'Not found.');
/** A customer session can only ever reach its own records; anything else looks like it does not exist. */
const ownCustomer = ({ e, s }: Ctx, id: string): string => {
  if (!e.customers.get(id) || (s.role === 'customer' && s.customerId !== id)) missing();
  return id;
};
const ownInvoice = ({ e, s }: Ctx, id: string): string => {
  const inv = e.invoices.get(id);
  if (!inv || (s.role === 'customer' && s.customerId !== inv.customerId)) missing();
  return id;
};
const int = (v: unknown, lo: number, hi: number, otherwise: number): number => {
  const n = Number(v);
  return Number.isInteger(n) ? Math.min(Math.max(n, lo), hi) : otherwise;
};
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const money = (v: unknown, currency: Currency): bigint => {
  const t = text(v, 20);
  const digits = CURRENCIES[currency].digits;
  if (!new RegExp(`^\\d{1,9}(\\.\\d{1,${Math.max(digits, 1)}})?$`).test(t) || (digits === 0 && t.includes('.')))
    return fail(422, 'bad_amount', `Enter an amount in ${currency}, such as ${digits ? `25.${'0'.repeat(digits)}` : '2500'}.`);
  return toMinor(dec(t), currency, 'down');
};
const rounding = (v: unknown): RoundingMode => (ROUNDING_MODES.includes(v as RoundingMode) ? (v as RoundingMode) : 'half-even');

get('me', ALL, ({ e, s }) => ({
  role: s.role, customerId: s.customerId, tenant: { id: e.tenant.id, name: e.tenant.name, currency: e.tenant.reportingCurrency, autopilot: e.tenant.autopilot },
}));
get('clock', ALL, ({ e, s }) => (s.role === 'customer' ? { now: e.now, next: [] } : R.clockView(e)));
post('clock/advance', ALL, ({ e, b }) => {
  const days = int(b['days'], 0, 92, 0);
  const months = int(b['months'], 0, 3, 0);
  const to = typeof b['to'] === 'number' && Number.isSafeInteger(b['to']) ? b['to'] : addMonths(e.now, months) + days * DAY;
  if (to <= e.now || to > e.now + 93 * DAY) fail(422, 'clock', 'Move the clock forward by up to three months at a time.');
  const before = { invoices: e.invoices.size, attempts: e.attempts.size, events: e.events.size };
  e.advanceTo(to);
  return { now: e.now, invoices: e.invoices.size - before.invoices, attempts: e.attempts.size - before.attempts, events: e.events.size - before.events };
});
post('clock/autopilot', STAFF, ({ e, b }) => e.setAutopilot(b['on'] === true));

get('plans', STAFF, ({ e }) => R.plansView(e));
post('plans', ADMIN, ({ e, b }) => {
  const currency = text(b['currency'], 3) as Currency;
  if (!(currency in CURRENCIES)) fail(422, 'bad_currency', 'Choose a currency.');
  const name = text(b['name'], 40) || fail(422, 'bad_name', 'Give the plan a name.');
  if (e.plans.size >= 12) fail(409, 'too_many', 'This demo keeps up to 12 plans.');
  return { id: e.createPlan(name, text(b['tagline'], 80), currency, checkComponents(b['components'])).id };
});
post('plans/:id/preview', ADMIN, ({ e, p, b }) => R.previewPlan(e, e.plans.get(p['id']!)?.id ?? missing(), b['components'], rounding(b['rounding'])));
post('plans/:id/publish', ADMIN, ({ e, p, b }) => {
  const plan = e.plans.get(p['id']!) ?? missing();
  return { version: e.publish(plan.id, checkComponents(b['components']), rounding(b['rounding']), text(b['note'], 120)).version };
});

get('usage', STAFF, ({ e, q }) => R.usageView(e, q['customer'] || null, int(q['limit'], 1, 200, 40)));
post('events', STAFF, ({ e, b }) => ({ results: e.ingest(Array.isArray(b['events']) ? (b['events'] as EventInput[]) : fail(422, 'bad_batch', 'Send { "events": [ … ] }.')) }));
post('events/:id/void', ADMIN, ({ e, p }) => e.voidEvent(p['id']!));
post('lab/storm', STAFF, ({ e, b }) => webhookStorm(e, int(b['size'], 1, 500, 200)));
post('lab/:scenario', STAFF, (c) => {
  const scenario = c.p['scenario'] as Scenario;
  if (!SCENARIOS.includes(scenario)) missing();
  return runScenario(c.e, ownCustomer(c, text(c.b['customerId'], 40)), scenario, int(c.b['count'], 1, 200, 25));
});

get('customers', STAFF, ({ e }) => R.customersView(e));
get('customers/:id', ALL, (c) => R.customerView(c.e, ownCustomer(c, c.p['id']!)));
post('customers/:id/plan', ['admin', 'customer'], (c) => ({ effectiveAt: c.e.changePlan(ownCustomer(c, c.p['id']!), text(c.b['planId'], 40)) }));
post('customers/:id/seats', ALL, (c) => ({ effectiveAt: c.e.changeSeats(ownCustomer(c, c.p['id']!), Number(c.b['seats'])) }));
post('customers/:id/method', ALL, (c) => {
  const id = ownCustomer(c, c.p['id']!);
  const method = c.b['method'] as TestMethod;
  if (!METHODS.includes(method)) fail(422, 'bad_method', 'Choose one of the test payment methods.');
  c.e.setTestMethod(id, method);
});
post('customers/:id/credits', ADMIN, (c) => {
  const id = ownCustomer(c, c.p['id']!);
  c.e.grantPromo(id, money(c.b['amount'], c.e.customers.must(id).currency), Number(c.b['months'] ?? 3));
});
post('customers/:id/cancel', ['admin', 'customer'], (c) => c.e.cancel(ownCustomer(c, c.p['id']!)));
post('customers/:id/reactivate', ['admin'], (c) => c.e.reactivate(ownCustomer(c, c.p['id']!)));

get('invoices', ALL, ({ e, s }) =>
  (s.role === 'customer' ? e.invoices.by('customer', s.customerId!) : e.invoices.all()).map((i) => R.invoiceRow(e, i)).reverse());
get('invoices/:id', ALL, (c) => {
  const v = R.invoiceView(c.e, ownInvoice(c, c.p['id']!));
  return c.s.role === 'customer' ? { ...v, entries: [] } : v;
});
get('invoices/:id/lines/:n', ALL, (c) => {
  const id = ownInvoice(c, c.p['id']!);
  const line = c.e.lines.get(`${id}:${c.p['n']}`) ?? missing();
  return R.explainLine(c.e, id, line.id, int(c.q['offset'], 0, 1e6, 0), int(c.q['limit'], 1, 200, 50));
});
post('invoices/:id/pay', ALL, (c) => {
  const a = c.e.collect(ownInvoice(c, c.p['id']!), 'manual');
  return { status: a.status, code: a.code };
});
post('invoices/:id/credit-notes', STAFF, (c) => {
  const id = ownInvoice(c, c.p['id']!);
  const { currency } = c.e.invoices.must(id);
  const amount = money(c.b['amount'], currency);
  if (c.s.role === 'support') {
    const limit = toMinor(dec(SUPPORT_CREDIT_LIMIT[currency] ?? '0'), currency, 'down');
    // The limit covers the invoice, not the note, so it cannot be passed in small steps.
    if (amount + c.e.creditedNet(id) > limit)
      fail(403, 'over_limit', `Support can credit up to ${formatMinor(limit, currency)} per invoice. Ask a finance admin for more.`);
  }
  const reason = text(c.b['reason'], 160) || fail(422, 'no_reason', 'Say why, so the customer can read it on the credit note.');
  return { number: c.e.createCreditNote(id, amount, reason).number };
});
post('invoices/:id/void', ADMIN, (c) => c.e.voidInvoice(ownInvoice(c, c.p['id']!)));

get('recovery', STAFF, ({ e }) => R.recoveryView(e));
get('finance', ADMIN, ({ e }) => R.financeView(e));
get('finance/journal', ADMIN, ({ e, q }) => R.journalView(e, int(q['limit'], 1, 5000, 60)));
get('webhooks', STAFF, ({ e }) => R.webhooksView(e));
post('webhooks/endpoint', ADMIN, ({ e, b }) => {
  const mode = b['mode'];
  if (mode !== 'healthy' && mode !== 'failing') return fail(422, 'bad_mode', 'Choose healthy or failing.');
  e.setWebhookMode(mode);
});
post('webhooks/:id/redeliver', ADMIN, ({ e, p }) => e.redeliver(p['id']!));
get('audit', ADMIN, ({ e }) => e.audits.all().slice(-100).reverse());

const match = (parts: string[], path: string[]): Record<string, string> | null => {
  if (parts.length !== path.length) return null;
  const out: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i]!;
    const b = path[i]!;
    if (a.startsWith(':')) out[a.slice(1)] = b;
    else if (a !== b) return null;
  }
  return out;
};

const safeDecode = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return missing();
  }
};

export function handle(e: Engine, s: Session, req: ApiRequest): ApiResponse {
  try {
    if (e.tenantId !== s.tenantId) missing();
    const [path = '', query = ''] = req.path.replace(/^\//, '').split('?');
    const parts = path.split('/').map(safeDecode);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const p = match(r.parts, parts);
      if (!p) continue;
      if (!r.roles.includes(s.role)) fail(403, 'forbidden', 'Your role cannot do that.');
      const q = Object.fromEntries(query.split('&').filter(Boolean).map((kv) => kv.split('=').map(safeDecode) as [string, string]));
      const b = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
      const ctx: Ctx = { e, s, p, q, b };
      if (r.method === 'GET') return { status: 200, body: r.run(ctx) };
      const unit = e.prepare(s.role, () => r.run(ctx));
      return { status: 200, body: unit.result ?? { ok: true }, unit };
    }
    return missing();
  } catch (err) {
    if (err instanceof BillingError) return { status: err.status, body: { error: { code: err.code, message: err.message } } };
    if (err instanceof PlanError) return { status: 422, body: { error: { code: 'plan', field: err.field, message: err.message } } };
    throw err;
  }
}

/** JSON with bigint amounts as strings, the form every client sees. */
export const toJson = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? x.toString() : x));
