import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { demoSession, toJson } from '../core/api.ts';
import type { Engine } from '../core/engine.ts';
import { checkSignature, signPayload } from '../core/hash.ts';
import { seed } from '../core/seed.ts';
import { DAY } from '../core/time.ts';
import { createApp } from '../server/app.ts';
import { Database } from '../server/db.ts';
import { TenantHost } from '../core/host.ts';
import { assertReconciled } from './helpers.ts';

const secrets = { processor: 'proc', webhook: 'hook' };
const dump = (e: Engine): Record<string, unknown> =>
  Object.fromEntries(e.tables().map((t) => [t.name, JSON.parse(toJson(t.all().map((r) => (t.name === 'tenants' ? { ...r, version: 0 } : r)).sort((a, b) => (a.id < b.id ? -1 : 1))))]));
const admin = demoSession({ role: 'admin', tenantId: 'halden' });

test('PostgreSQL (PGlite): the books survive a round trip unchanged', async () => {
  const db = await Database.open();
  const e = seed('halden', secrets);
  await db.create(e);
  const back = (await db.load('halden'))!;
  assert.deepEqual(dump(back), dump(e));
  assertReconciled(back);
  await db.close();
});

test('PostgreSQL (PGlite): the database itself refuses bad books', async () => {
  const db = await Database.open();
  await db.create(seed('halden', secrets));
  await db.create(seed('orrery', secrets));
  const run = (sql: string) => db.asTenant('halden', async (tx) => (await tx.query<Record<string, unknown>>(sql)).rows);

  assert.equal((await run("SELECT 1 FROM invoices WHERE number LIKE 'ORR%'")).length, 0, 'another tenant is invisible');
  assert.equal((await run("UPDATE customers SET name = 'x' WHERE tenant_id = 'orrery' RETURNING id")).length, 0);
  await assert.rejects(run("INSERT INTO meters VALUES ('orrery', 'x', 'x', 'x', 'x', 'sum')"), /row-level security/);
  await assert.rejects(run('DELETE FROM usage_events'), /permission denied/);
  await assert.rejects(run('UPDATE postings SET amount = amount + 1'), /permission denied/);
  await assert.rejects(run('UPDATE invoices SET total = total + 1, subtotal = subtotal + 1'), /cannot be edited/);
  await assert.rejects(run("UPDATE invoices SET status = 'open' WHERE status = 'paid'"), /cannot go from paid to open/);
  await assert.rejects(run('UPDATE usage_events SET quantity = 1'), /cannot be edited/);
  await assert.rejects(db.pg.query('UPDATE postings SET amount = 1'), /cannot be changed/, 'even for the owner');
  await assert.rejects(
    run("INSERT INTO journal_entries SELECT tenant_id, 'je_bad', at, kind, ref, memo, customer_id, currency FROM journal_entries LIMIT 1; ").then(() =>
      run("INSERT INTO postings VALUES ('halden', 'bad', 'je_bad', 'cash', 'USD', 5)")),
    /does not balance/,
  );
  await assert.rejects(run("INSERT INTO usage_events SELECT tenant_id, 'dup', customer_id, meter_id, ts, received_at, seq, quantity, subject, timing, voided_seq FROM usage_events LIMIT 1"), /unique|duplicate key/);
  await db.close();
});

test('PostgreSQL (PGlite): two servers on one database never lose or double an event', async () => {
  const db = await Database.open();
  const a = new TenantHost(db, 'halden', secrets);
  const b = new TenantHost(db, 'halden', secrets);
  const t = await a.command((e) => e.now);
  const send = (h: TenantHost, i: number) =>
    h.request(admin, { method: 'POST', path: 'events', body: { events: [{ id: `race-${i}`, customerId: 'osprey', meter: 'tokens', ts: t - 1000 - i, quantity: '1000' }] } });
  // Every event goes to both servers at the same time.
  const rs = await Promise.all(Array.from({ length: 15 }, (_, i) => [send(a, i), send(b, i)]).flat());
  const outcomes = rs.map((r) => (r.body as { results: { outcome: string }[] }).results[0]!.outcome);
  assert.equal(outcomes.filter((o) => o === 'accepted').length, 15);
  assert.equal(outcomes.filter((o) => o === 'duplicate').length, 15);
  const stored = (await db.load('halden'))!;
  assert.equal(stored.events.all().filter((e) => e.id.startsWith('race-')).length, 15);
  assertReconciled(stored);
  await db.close();
});

test('PostgreSQL (PGlite): a failed write leaves memory and disk as they were', async () => {
  const db = await Database.open();
  const h = new TenantHost(db, 'halden', secrets);
  const before = dump(await h.command((e) => e));
  const real = db.save.bind(db);
  db.save = () => Promise.reject(new Error('disk full'));
  await assert.rejects(h.request(admin, { method: 'POST', path: 'clock/advance', body: { months: 1 } }), /disk full/);
  db.save = real;
  let now!: Engine;
  await h.command((e) => void (now = e));
  assert.deepEqual(dump(now), before);
  assert.equal((await h.request(admin, { method: 'POST', path: 'clock/advance', body: { months: 1 } })).status, 200);
  assertReconciled((await db.load('halden'))!);
  await db.close();
});

test('HTTP server: sign in, stream, bill, restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'meterly-'));
  let db = await Database.open(dir);
  const start = async (webhookUrl?: string) => {
    const app = createApp({ db, sessionSecret: 's', secrets, ...(webhookUrl ? { webhookUrl } : {}) });
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', r));
    return { app, url: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}/api/` };
  };
  let { app, url } = await start();
  const post = (path: string, body: unknown, token = '', headers = {}) =>
    fetch(url + path, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { authorization: `Bearer ${token}`, ...headers } });
  const token = ((await (await post('session', { role: 'admin', tenantId: 'halden' })).json()) as { token: string }).token;
  const get = async (path: string) => (await fetch(url + path, { headers: { authorization: `Bearer ${token}` } })).json() as Promise<any>;

  assert.equal((await fetch(`${url}invoices`)).status, 401);
  assert.equal((await post('session', '{oops')).status, 400);
  assert.equal((await post('events', 'x'.repeat(1_100_000), token)).status, 413);

  const abort = new AbortController();
  const stream = await fetch(`${url}stream`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
  const reader = stream.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /ready/);
  const clock = await get('clock');
  assert.equal((await post('clock/advance', { days: 1 }, token)).status, 200);
  assert.match(new TextDecoder().decode((await reader.read()).value), /change/);
  abort.abort();

  // The public processor endpoint: a genuine signature on a repeat, then a forged one.
  const hook = (await get('webhooks')).inbound[0];
  const now = (await get('clock')).now as number;
  const deliver = (sig: string) => post('webhooks/processor/halden', hook.body, '', { 'meterly-signature': sig });
  assert.deepEqual(await (await deliver(signPayload('proc', hook.body, now))).json(), { result: 'duplicate' });
  assert.equal((await deliver(signPayload('guess', hook.body, now))).status, 400);

  const invoices = await get('invoices');
  await app.stop();
  await db.close();

  // Restart from the same folder, now with a real webhook receiver that fails once.
  const got: { ok: boolean; body: string }[] = [];
  const receiver = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ ok: checkSignature('hook', body, String(req.headers['meterly-signature']), now + 40 * DAY, 80 * DAY) === 'ok', body });
      res.writeHead(got.length === 1 ? 500 : 200).end();
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  db = await Database.open(dir);
  ({ app, url } = await start(`http://127.0.0.1:${(receiver.address() as AddressInfo).port}/`));
  assert.deepEqual(await get('invoices'), invoices);
  assert.equal((await get('clock')).now, clock.now + DAY);
  await post('clock/advance', { days: 20 }, token);
  for (let i = 0; i < 100 && got.length < 4; i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(got.length >= 4 && got.every((g) => g.ok), 'signed deliveries arrive over HTTP');
  await app.stop();
  receiver.closeAllConnections();
  receiver.close();
  await db.close();
  await rm(dir, { recursive: true, force: true });
});
