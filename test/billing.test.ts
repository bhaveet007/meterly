import test from 'node:test';
import assert from 'node:assert/strict';
import { amountDue, sum } from '../core/engine.ts';
import type { Engine, EventInput } from '../core/engine.ts';
import { referenceUsageNet } from '../core/explain.ts';
import { signPayload } from '../core/hash.ts';
import { rng, shuffle, webhookStorm, runScenario } from '../core/lab.ts';
import type { Component } from '../core/pricing.ts';
import { DAY, HOUR, utc } from '../core/time.ts';
import { T0, TIERED, VOLUME, assertReconciled, ev, go, send, world } from './helpers.ts';

const flat = (amount: string): Component => ({ id: 'f', kind: 'flat', name: 'Platform', amount });
const seat = (unit: string, included = 0): Component => ({ id: 's', kind: 'seat', name: 'Seats', unit, included });
const commit = (amount: string): Component => ({ id: 'min', kind: 'minimum', name: 'Commit', amount });
const pack = (price: string, bonus: string, periods: number): Component => ({ id: 'p', kind: 'credits', name: 'Pack', price, bonus, periods });
const inv = (e: Engine, n = -1) => e.invoices.all().at(n)!;
const FEB = utc(2026, 2, 1);

test('a repeated event is billed once; a changed one is refused', () => {
  const e = world({ components: [TIERED] });
  go(e, T0 + 2 * DAY);
  const a = ev('a', T0 + DAY, 100);
  assert.deepEqual(send(e, [a, a, { ...a, quantity: '900' }]).map((r) => r.outcome), ['accepted', 'duplicate', 'conflict']);
  assert.equal(send(e, [a])[0]!.outcome, 'duplicate');
  assert.equal(e.usage('acme', e.meters.must('m_calls'), T0, FEB), 100n);
});

test('unusable events are refused with a reason', () => {
  const e = world({ components: [TIERED] });
  go(e, T0 + 2 * DAY);
  const t = T0 + DAY;
  const bad: EventInput[] = [
    ev('', t, 1), ev('b', t, 0), ev('c', t, '1.5'), ev('d', t, '-4'), ev('e', t, 1, 'nope'), ev('f', T0 + 9 * DAY, 1), ev('g', T0 - DAY, 1),
    { ...ev('h', t, 1), customerId: 'who' }, ev('i', NaN, 1), ev('j', t, 1, 'users'), ev('k', T0 - 90 * DAY, 1),
  ];
  for (const r of send(e, bad)) assert.equal(r.outcome, 'rejected', r.id);
  assert.equal(e.events.size, 0);
});

/** Random usage, delivered cleanly to one world and chaotically to another. */
function chaos(seed: number, components: Component[]): void {
  const rand = rng(seed);
  const truth: EventInput[] = Array.from({ length: 150 }, (_, i) => {
    const ts = Math.floor(T0 + rand() * 60 * DAY);
    const meter = ['calls', 'calls', 'peak', 'users'][Math.floor(rand() * 4)]!;
    return ev(`e${i}`, ts, meter === 'users' ? 1 : 1 + Math.floor(rand() * 400), meter, meter === 'users' ? `u${Math.floor(rand() * 12)}` : undefined);
  }).sort((a, b) => a.ts - b.ts);

  const clean = world({ components, tax: '17.5' });
  for (const x of truth) {
    go(clean, Math.max(clean.now, x.ts));
    send(clean, [x]);
  }
  const messy = world({ components, tax: '17.5' });
  // Each event is delivered one to three times, each copy up to 20 days late.
  const deliveries = truth.flatMap((x) => Array.from({ length: 1 + Math.floor(rand() * 3) }, () => ({ x, at: Math.floor(x.ts + rand() ** 3 * 20 * DAY) })));
  for (const d of shuffle(deliveries, rand).sort((a, b) => a.at - b.at)) {
    go(messy, Math.max(messy.now, d.at));
    send(messy, [d.x]);
  }
  for (const w of [clean, messy]) go(w, utc(2026, 5, 3));
  assertReconciled(clean, `seed ${seed} clean`);
  assertReconciled(messy, `seed ${seed} messy`);
  assert.equal(messy.events.size, clean.events.size);
  const bills = (w: Engine) => w.periods.all().filter((p) => p.status === 'closed').map((p) => [p.start, p.billedNet]);
  assert.deepEqual(bills(messy), bills(clean), `seed ${seed}`);
  for (const p of messy.periods.all().filter((x) => x.status === 'closed')) {
    const usage = messy.rate(messy.subscriptionOf('acme')!, p.start, p.end).filter((l) => l.kind === 'usage');
    assert.equal(sum(usage.map((l) => l.amount)), referenceUsageNet(messy, p));
  }
  // What was charged, less what was credited, is the same money either way.
  const charged = (w: Engine): bigint => sum(w.invoices.all().map((i) => i.subtotal)) - sum(w.creditNotes.all().map((n) => n.net));
  assert.equal(charged(messy), charged(clean), `seed ${seed} charged`);
}
const peak: Component = { id: 'peak', kind: 'tiered', name: 'Peak', meterId: 'm_peak', per: '1', tiers: [{ upTo: '200', unit: '0.13' }, { upTo: null, unit: '0.07' }] };
const users: Component = { id: 'users', kind: 'overage', name: 'Users', meterId: 'm_users', per: '1', included: '5', unit: '2.999' };
test('60 seeds: duplicate, shuffled and late delivery bills the same as clean delivery (tiered)', () => {
  for (let s = 1; s <= 60; s++) chaos(s, [flat('10'), TIERED, peak, users]);
});
test('60 seeds: the same with volume prices, where more usage can cost less', () => {
  for (let s = 100; s < 160; s++) chaos(s, [VOLUME, peak, users]);
});
test('30 seeds: the same with a minimum commitment and credits', () => {
  for (let s = 200; s < 230; s++) chaos(s, [seat('3'), TIERED, peak, users, commit('45'), pack('20', '5', 2)]);
});

test('a late event is billed on the next invoice at the original period’s tier', () => {
  const e = world({ components: [TIERED] });
  go(e, T0 + 5 * DAY);
  send(e, [ev('a', T0 + DAY, 900)]);
  go(e, FEB + 3 * DAY);
  const first = inv(e);
  assert.equal(first.subtotal, 450n);
  const before = structuredClone(first);
  assert.equal(send(e, [ev('late', T0 + 2 * DAY, 300)])[0]!.timing, 'late');
  assert.deepEqual(e.invoices.must(first.id), before, 'the issued invoice did not move');
  go(e, utc(2026, 3, 3));
  const line = e.lines.by('invoice', inv(e).id).find((l) => l.kind === 'correction')!;
  // 1,200 calls: 1,000 at 5 and 200 at 3.333 per thousand = 5.67; less 4.50 billed.
  assert.equal(line.amount, 117n);
  assertReconciled(e);
});

test('late usage that crosses a volume break produces a credit note', () => {
  const e = world({ components: [VOLUME], tax: '20' });
  go(e, T0 + 5 * DAY);
  send(e, [ev('a', T0 + DAY, 1000)]);
  go(e, FEB + 3 * DAY);
  assert.equal(inv(e).total, 6000n);
  send(e, [ev('late', T0 + 2 * DAY, 1)]);
  go(e, utc(2026, 3, 3));
  const n = e.creditNotes.all()[0]!;
  assert.equal(n.net, 5000n - 2027n);
  assert.equal(n.tax, 595n);
  assert.equal(n.toBalance, n.total, 'already paid, so it goes to the balance');
  assertReconciled(e);
});

test('voiding an event in a billed period credits it back', () => {
  const e = world({ components: [TIERED] });
  go(e, T0 + 5 * DAY);
  send(e, [ev('a', T0 + DAY, 500), ev('oops', T0 + DAY, 400)]);
  go(e, FEB + 3 * DAY);
  e.run(() => e.voidEvent('oops'));
  assert.throws(() => e.run(() => e.voidEvent('oops')), /already void/);
  go(e, utc(2026, 3, 3));
  assert.equal(e.creditNotes.all()[0]!.net, 200n);
  assertReconciled(e);
});

test('seat and plan changes are prorated to the hour', () => {
  const e = world({ components: [flat('31'), seat('31', 1)], seats: 3 });
  go(e, T0 + 10 * DAY);
  e.run(() => e.changeSeats('acme', 5));
  go(e, FEB + 2 * DAY);
  const l = e.lines.by('invoice', inv(e).id);
  assert.deepEqual(l.map((x) => x.amount), [3100n, 2000n, 8400n]); // flat; 2 seats × 10/31; 4 seats × 21/31
  const other = e.run(() => e.createPlan('Other', '', 'USD', [flat('56')]));
  go(e, FEB + 14 * DAY);
  e.run(() => e.changePlan('acme', other.id));
  go(e, utc(2026, 3, 3));
  assert.deepEqual(e.lines.by('invoice', inv(e).id).map((x) => x.amount), [1550n, 6200n, 2800n]);
  assertReconciled(e);
});

test('a price change reaches existing customers at renewal, not before', () => {
  const e = world({ components: [flat('10')] });
  go(e, T0 + 10 * DAY);
  e.run(() => e.publish(e.plans.all()[0]!.id, [flat('20')], 'half-even', ''));
  go(e, utc(2026, 3, 3));
  assert.deepEqual(e.invoices.all().map((i) => i.total), [1000n, 2000n]);
});

test('minimum commitment tops up, is prorated on cancel, and absorbs late usage', () => {
  const e = world({ components: [TIERED, commit('100')] });
  go(e, FEB + 2 * DAY);
  assert.equal(inv(e).total, 10000n);
  send(e, [ev('late', T0 + DAY, 1000)]);
  go(e, FEB + 14 * DAY);
  e.run(() => e.cancel('acme'));
  go(e, utc(2026, 4, 1));
  assert.equal(e.invoices.size, 2);
  assert.equal(inv(e).total, 5000n);
  assert.equal(e.corrections.all()[0]!.afterNet, 10000n);
  assert.equal(e.corrections.all()[0]!.invoiceId, null);
  assertReconciled(e);
});

test('credits burn soonest-to-expire first, promotional before paid, and expire', () => {
  const e = world({ components: [TIERED, pack('10', '4', 1)] });
  assert.equal(inv(e).total, 1000n, 'the pack is paid for up front');
  go(e, T0 + 5 * DAY);
  e.run(() => e.grantPromo('acme', 300n, 3));
  send(e, [ev('a', T0 + DAY, 1900)]); // 5 + 0.9 × 3.333 = 8.00
  go(e, FEB + 2 * DAY);
  const burns = e.burns.by('invoice', inv(e).id).map((b) => [e.grants.must(b.grantId).source, b.amount]);
  assert.deepEqual(burns, [['Pack: bonus', 400n], ['Pack', 400n]]);
  const first = e.grants.all().find((g) => g.source === 'Pack')!;
  assert.equal(first.expired, 600n);
  assert.equal(e.grants.all().find((g) => g.source === 'Goodwill credit')!.remaining, 300n);
  assertReconciled(e);
});

test('crediting an invoice in pieces returns exactly the tax charged, then the credits used', () => {
  const e = world({ components: [flat('33.33'), TIERED, pack('1', '1', 6)], tax: '7.7' });
  go(e, T0 + DAY);
  send(e, [ev('a', T0 + HOUR, 1000)]);
  go(e, FEB + 2 * DAY);
  const i = inv(e);
  assert.equal(i.creditsApplied, 200n);
  const rand = rng(3);
  while (e.creditable(e.invoices.must(i.id)) > 0n) {
    const left = e.creditable(e.invoices.must(i.id));
    const x = BigInt(1 + Math.floor(rand() * 900));
    e.run(() => e.createCreditNote(i.id, x < left ? x : left, 'test'));
  }
  const notes = e.creditNotes.all();
  assert.equal(sum(notes.map((n) => n.tax)), i.tax);
  assert.equal(sum(notes.map((n) => n.creditsRestored)), 200n);
  assert.equal(e.customers.must('acme').balance, i.total);
  assert.throws(() => e.run(() => e.createCreditNote(i.id, 1n, 'more')), /can still be credited/);
  assertReconciled(e);
  go(e, utc(2026, 3, 3));
  assert.ok(inv(e).balanceApplied > 0n, 'the balance pays the next invoice');
  assertReconciled(e);
});

test('failed payment: four retries on schedule, write-off, pause, then recovery on payment', () => {
  const e = world({ components: [flat('10')], method: 'insufficient_funds', tax: '20' });
  go(e, FEB + DAY);
  const id = inv(e).id;
  const at = e.now;
  assert.equal(e.activeDunning(id)!.nextAt, at + 3 * DAY);
  go(e, at + 21 * DAY - 1);
  assert.equal(e.invoices.must(id).status, 'open');
  go(e, at + 21 * DAY);
  assert.deepEqual(e.attempts.by('invoice', id).map((a) => (a.createdAt - at) / DAY), [0, 3, 7, 14, 21]);
  assert.equal(e.invoices.must(id).status, 'uncollectible');
  assert.equal(e.subscriptionOf('acme')!.status, 'suspended');
  assertReconciled(e);
  assert.equal(send(e, [ev('x', e.now, 5)])[0]!.outcome, 'rejected', 'a paused account cannot run up usage');
  e.run(() => e.setTestMethod('acme', 'always_succeeds'));
  e.run(() => e.collect(id, 'manual'));
  assert.equal(e.invoices.must(id).status, 'paid');
  assert.equal(e.subscriptionOf('acme')!.status, 'active');
  assertReconciled(e);
  go(e, utc(2026, 5, 5));
  assertReconciled(e);
});

test('a retry that works ends recovery', () => {
  const e = world({ components: [flat('10')], method: 'fails_twice' });
  go(e, FEB + 12 * DAY);
  assert.equal(inv(e).status, 'paid');
  assert.equal(e.dunning.all()[0]!.status, 'recovered');
  assert.equal(e.attempts.size, 3);
});

test('payment webhooks: repeats, forgeries, old signatures and wrong order change nothing', () => {
  const e = world({ components: [flat('10')], method: 'fails_twice' });
  go(e, FEB + 12 * DAY);
  const before = [e.postings.size, amountDue(inv(e)), e.messages.size];
  const r = e.run(() => webhookStorm(e, 400));
  assert.equal(r.applied, 0);
  assert.ok(r.duplicate > 200 && r.badSignature > 5 && r.stale > 5);
  assert.equal(r.duplicate + r.badSignature + r.stale, 400);
  // A failure notice for an attempt that already succeeded, under a new event id.
  const a = e.attempts.all().at(-1)!;
  const body = JSON.stringify({ id: 'evt_old', type: 'payment.failed', data: { attempt: a.id, amount: a.amount.toString(), code: 'x' } });
  assert.equal(e.run(() => e.receiveProcessorEvent(body, signPayload('ps', body, e.now))), 'ignored');
  assert.deepEqual([e.postings.size, amountDue(inv(e)), e.messages.size], before);
  assertReconciled(e);
});

test('outbound webhooks back off, give up, and can be sent again', () => {
  const e = world({ components: [flat('10')] });
  e.run(() => e.setWebhookMode('failing'));
  go(e, FEB + 2 * DAY);
  const d = e.deliveries.all().find((x) => x.type === 'invoice.issued')!;
  go(e, FEB + 5 * DAY);
  const done = e.deliveries.must(d.id);
  assert.equal(done.status, 'failed');
  assert.deepEqual(done.attempts.map((x) => (x.at - done.createdAt) / 60_000), [0, 1, 6, 36, 156, 636, 2076]);
  e.run(() => e.setWebhookMode('healthy'));
  e.run(() => e.redeliver(d.id));
  assert.equal(e.deliveries.must(d.id).status, 'delivered');
});

test('voiding reverses an unpaid invoice and only an unpaid one', () => {
  const e = world({ components: [flat('10'), TIERED], method: 'expired', tax: '20' });
  go(e, FEB + 2 * DAY);
  const id = inv(e).id;
  e.run(() => e.voidInvoice(id));
  assert.equal(e.dunning.all()[0]!.status, 'stopped');
  assert.throws(() => e.run(() => e.voidInvoice(id)), /unpaid/);
  assert.throws(() => e.run(() => e.collect(id, 'manual')), /Nothing is due/);
  assertReconciled(e);
});

test('a command that fails part way leaves no trace', () => {
  const e = world({ components: [TIERED, flat('5')] });
  go(e, T0 + 3 * DAY);
  send(e, [ev('a', T0 + DAY, 10)]);
  const snap = (): string => JSON.stringify(e.tables().map((t) => t.all()), (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
  const before = snap();
  assert.throws(() =>
    e.run(() => {
      e.ingest([ev('b', T0 + DAY, 10), ev('c', T0 + 2 * DAY, 99)]);
      e.advanceTo(FEB + 5 * DAY);
      throw new Error('power cut');
    }),
  );
  assert.equal(snap(), before);
  assert.equal(send(e, [ev('b', T0 + DAY, 10)])[0]!.outcome, 'accepted');
});

test('80 seeds of random commands: books always reconcile, numbers have no gaps', () => {
  for (let seed = 1; seed <= 80; seed++) {
    const rand = rng(seed * 7919);
    const pick = <X>(xs: X[]): X => xs[Math.floor(rand() * xs.length)]!;
    const e = world({ components: [flat('19.99'), seat('7.5', 1), TIERED, peak, commit('60'), pack('15', '3', 2)], tax: pick(['0', '20', '8.875']), seats: 4 });
    const alt = e.run(() => e.createPlan('Alt', '', 'USD', [seat('11'), VOLUME, users]));
    const main = e.plans.all()[0]!;
    let n = 0;
    for (let i = 0; i < 90; i++) {
      const act = pick<() => unknown>([
        () => e.advanceTo(e.now + Math.floor(rand() * 9 * DAY)),
        () => e.advanceTo(e.now + Math.floor(rand() * 9 * DAY)),
        () => e.ingest(Array.from({ length: 8 }, () => ev(`x${rand() < 0.2 ? Math.floor(rand() * (n + 1)) : n++}`, Math.floor(e.now - rand() ** 2 * 50 * DAY), 1 + Math.floor(rand() * 900), pick(['calls', 'peak'])))),
        () => e.changeSeats('acme', 1 + Math.floor(rand() * 9)),
        () => e.changePlan('acme', pick([alt.id, main.id])),
        () => e.setTestMethod('acme', pick(['always_succeeds', 'fails_twice', 'insufficient_funds', 'always_succeeds'])),
        () => e.collect(pick(e.invoices.all()).id, 'manual'),
        () => e.createCreditNote(pick(e.invoices.all()).id, BigInt(1 + Math.floor(rand() * 3000)), 'x'),
        () => e.voidInvoice(pick(e.invoices.all()).id),
        () => e.voidEvent(pick(e.events.all()).id),
        () => e.grantPromo('acme', BigInt(1 + Math.floor(rand() * 2000)), 2),
        () => e.cancel('acme'),
        () => e.reactivate('acme'),
        () => webhookStorm(e, 30),
        () => runScenario(e, 'acme', 'everything', 10),
      ]);
      try {
        e.run(act);
      } catch (err) {
        // Refusals are part of normal life; anything else is a bug.
        if (!(err instanceof Error && 'code' in err) && !(err instanceof TypeError && e.events.size === 0)) throw err;
      }
    }
    assertReconciled(e, `seed ${seed}`);
    assert.deepEqual(e.invoices.all().map((x) => x.number), e.invoices.all().map((_, k) => `T-${String(k + 1).padStart(5, '0')}`));
    for (const x of e.invoices.all()) assert.ok(amountDue(x) >= 0n);
    for (const g of e.grants.all()) assert.ok(g.remaining >= 0n);
    assert.ok(e.customers.must('acme').balance >= 0n);
  }
});
