import { Engine } from '../core/engine.ts';
import type { EventInput } from '../core/engine.ts';
import type { Component } from '../core/pricing.ts';
import type { Currency } from '../core/money.ts';
import type { TestMethod } from '../core/types.ts';
import { utc } from '../core/time.ts';
import { reconcile } from '../core/reports.ts';
import assert from 'node:assert/strict';

export const T0 = utc(2026, 1, 1);
export interface Setup {
  components: Component[];
  currency?: Currency;
  tax?: string;
  method?: TestMethod;
  seats?: number;
  start?: number;
}
/** One tenant, one customer `acme`, no sample traffic. */
export function world(s: Setup): Engine {
  const e = new Engine('t1');
  const now = s.start ?? T0;
  e.tenants.insert({
    id: 't1', name: 'Test', invoicePrefix: 'T', reportingCurrency: 'USD', now, seq: 0, version: 1, nextId: 1, nextInvoice: 1, nextCreditNote: 1,
    autopilot: false, trafficAt: now, processorSecret: 'ps', webhookSecret: 'ws', webhookMode: 'healthy', webhookUrl: '', duplicateEvents: 0, duplicateWebhooks: 0, refusedWebhooks: 0,
  });
  e.meters.insert({ id: 'm_calls', key: 'calls', name: 'Calls', unit: 'calls', aggregation: 'sum' });
  e.meters.insert({ id: 'm_peak', key: 'peak', name: 'Peak', unit: 'GB', aggregation: 'max' });
  e.meters.insert({ id: 'm_users', key: 'users', name: 'Users', unit: 'users', aggregation: 'unique' });
  e.journal.commit();
  e.run(() => {
    const plan = e.createPlan('Plan', '', s.currency ?? 'USD', s.components);
    e.customers.insert({
      id: 'acme', name: 'Acme', contact: '', email: '', address: [], currency: s.currency ?? 'USD', taxName: 'VAT', taxRate: s.tax ?? '0',
      testMethod: s.method ?? 'always_succeeds', balance: 0n, traffic: [{ meter: 'calls', daily: '900' }], createdAt: now,
    });
    e.subscribe('acme', plan.id, s.seats ?? 1);
  });
  return e;
}
export const ev = (id: string, ts: number, quantity: string | number, meter = 'calls', subject?: string): EventInput => ({
  id, customerId: 'acme', meter, ts, quantity: String(quantity), ...(subject ? { subject } : {}),
});
export const go = (e: Engine, t: number): void => e.run(() => e.advanceTo(t));
export const send = (e: Engine, xs: EventInput[]) => e.run(() => e.ingest(xs));
export function assertReconciled(e: Engine, note = ''): void {
  for (const c of reconcile(e)) assert.ok(c.ok, `${note} ${c.name}: ${JSON.stringify(c.sides)}`);
}
export const TIERED: Component = {
  id: 'calls', kind: 'tiered', name: 'Calls', meterId: 'm_calls', per: '1000',
  tiers: [{ upTo: '1000', unit: '5' }, { upTo: '10000', unit: '3.333' }, { upTo: null, unit: '1.0007' }],
};
export const VOLUME: Component = {
  id: 'calls', kind: 'volume', name: 'Calls', meterId: 'm_calls', per: '1000',
  tiers: [{ upTo: '1000', unit: '50' }, { upTo: '10000', unit: '20.25' }, { upTo: null, unit: '4' }],
};
