import test from 'node:test';
import assert from 'node:assert/strict';
import { createToken, demoSession, handle, readToken, toJson } from '../core/api.ts';
import type { ApiRequest, Role, Session } from '../core/api.ts';
import { seed } from '../core/seed.ts';
import { assertReconciled } from './helpers.ts';

const e = seed('halden', { processor: 'p', webhook: 'w' });
const other = seed('orrery', { processor: 'p', webhook: 'w' });
const as = (role: Role): Session => demoSession({ role, tenantId: 'halden' });
const call = (s: Session, method: ApiRequest['method'], path: string, body?: unknown) => {
  const r = handle(e, s, { method, path, body });
  r.unit?.commit();
  return { status: r.status, body: JSON.parse(toJson(r.body)) };
};

test('sample books reconcile and hold every state the demo needs', () => {
  assertReconciled(e);
  assertReconciled(other);
  assert.deepEqual(new Set(e.dunning.all().map((d) => d.status)), new Set(['active', 'recovered', 'exhausted']));
  assert.ok(e.creditNotes.size > 0);
  assert.ok(e.lines.all().some((l) => l.kind === 'correction'));
});

test('every read works for staff and gives plain JSON', () => {
  for (const p of ['me', 'clock', 'plans', 'usage?limit=5', 'customers', 'customers/osprey', 'invoices', 'recovery', 'finance', 'finance/journal', 'webhooks', 'audit']) {
    const r = call(as('admin'), 'GET', p);
    assert.equal(r.status, 200, p);
  }
  for (const i of e.invoices.all())
    for (const l of e.lines.by('invoice', i.id)) {
      const r = call(as('admin'), 'GET', `invoices/${i.id}/lines/${l.position}`);
      if (l.kind === 'usage' || l.kind === 'correction') assert.equal(r.body.matches, true, l.id);
    }
});

test('roles are enforced in the core', () => {
  const forbidden: [Role, ApiRequest['method'], string][] = [
    ['support', 'GET', 'finance'], ['support', 'POST', 'plans/x/publish'], ['support', 'POST', 'customers/osprey/credits'], ['support', 'POST', 'invoices/x/void'],
    ['customer', 'GET', 'customers'], ['customer', 'GET', 'plans'], ['customer', 'GET', 'usage'], ['customer', 'GET', 'recovery'], ['customer', 'POST', 'events'],
    ['customer', 'POST', 'lab/storm'], ['customer', 'POST', 'invoices/x/credit-notes'], ['customer', 'GET', 'webhooks'],
  ];
  for (const [role, method, path] of forbidden) assert.equal(call(as(role), method, path).status, 403, `${role} ${path}`);
});

test('support credit limit covers the whole invoice, not each note', () => {
  const id = e.invoices.by('customer', 'quillon').at(-1)!.id;
  const post = (amount: string) => call(as('support'), 'POST', `invoices/${id}/credit-notes`, { amount, reason: 'Slow response' });
  assert.equal(post('100.01').status, 403);
  assert.equal(post('60').status, 200);
  assert.equal(post('40.01').status, 403);
  assert.equal(post('40.00').status, 200);
  assert.equal(post('1e3').status, 422);
  assertReconciled(e);
});

test('a customer sees only its own records, and others look absent', () => {
  const s = as('customer');
  const theirs = e.invoices.by('customer', 'osprey')[0]!.id;
  for (const path of [`invoices/${theirs}`, `invoices/${theirs}/lines/1`, 'customers/osprey']) assert.equal(call(s, 'GET', path).status, 404, path);
  for (const path of [`invoices/${theirs}/pay`, 'customers/osprey/seats', 'customers/osprey/cancel', 'customers/osprey/method']) assert.equal(call(s, 'POST', path, {}).status, 404, path);
  const list = call(s, 'GET', 'invoices').body as { customerId: string }[];
  assert.ok(list.length > 0 && list.every((i) => i.customerId === s.customerId));
});

test('a session for one tenant cannot read another', () => {
  assert.equal(handle(other, as('admin'), { method: 'GET', path: 'invoices' }).status, 404);
});

test('session tokens cannot be edited or outlive their time', () => {
  const t = createToken('k', as('support'), 1000);
  assert.deepEqual(readToken('k', t, 500), as('support'));
  assert.equal(readToken('k', t.replace('support', 'admin'), 500), null);
  assert.equal(readToken('k2', t, 500), null);
  assert.equal(readToken('k', t, 1000), null);
  assert.equal(readToken('k', '', 0), null);
});

test('bad input gets a clear refusal, never a crash', () => {
  const s = as('admin');
  const bodies = [undefined, null, 5, 'x', [], {}, { components: 7 }, { amount: {}, reason: 1 }, { days: 'NaN' }, { days: 1e9 }, { to: -5 }, { events: [null] }, { events: [{}] }, { seats: 1.5 }];
  const inv = e.invoices.all()[0]!.id;
  const plan = e.plans.all()[0]!.id;
  for (const path of ['clock/advance', 'plans', `plans/${plan}/preview`, `plans/${plan}/publish`, 'events', 'lab/late', 'customers/osprey/seats', 'customers/osprey/plan', 'customers/osprey/method', 'customers/osprey/credits', `invoices/${inv}/credit-notes`, 'webhooks/endpoint', 'webhooks/x/redeliver', 'events/x/void'])
    for (const body of bodies) {
      const r = call(s, 'POST', path, body);
      assert.ok([200, 409, 413, 422, 404].includes(r.status), `${path} ${JSON.stringify(body)} ${r.status}`);
    }
  assert.equal(call(s, 'GET', 'invoices/%E0%A4%A').status, 404);
  assertReconciled(e);
});

test('every lab scenario keeps the bill equal to the sender’s tally', () => {
  for (const sc of ['normal', 'duplicates', 'shuffled', 'late', 'conflict', 'everything']) {
    const r = call(as('support'), 'POST', `lab/${sc}`, { customerId: 'osprey', count: 25 });
    assert.equal(r.status, 200, sc);
    assert.equal(r.body.meter.after, r.body.meter.expected, sc);
    assert.equal(r.body.bill.after, r.body.bill.reference, sc);
  }
  call(as('admin'), 'POST', 'clock/advance', { months: 3 });
  assertReconciled(e);
});
