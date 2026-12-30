/** Fictional sample books. Built by running the real engine month by month, not by writing rows. */
import { Engine } from './engine.ts';
import { region } from './region.ts';
import type { Component } from './pricing.ts';
import { DAY, HOUR, utc } from './time.ts';
import { dec, decText, mulInt } from './money.ts';
import type { Currency } from './money.ts';
import type { Aggregation, Customer, TestMethod } from './types.ts';

export interface Secrets {
  processor: string;
  webhook: string;
}
export const TENANTS = [
  { id: 'halden', name: 'Halden Inference', about: 'Sells an AI model API' },
  { id: 'orrery', name: 'Orrery Analytics', about: 'Sells a query engine' },
] as const;
export type TenantId = (typeof TENANTS)[number]['id'];
/** The sample customer that the Customer role signs in as. */
export const PORTAL_CUSTOMER: Record<TenantId, string> = { halden: 'atelier-nord', orrery: 'kaveri-foods' };

/** Halden sells at home, so its plans, customers and books follow the visitor's country. */
export const HOME = region.currency as Currency;
const local = region.code !== 'US';
/** European customers pay in euros, unless the visitor's own country gives the shop a better choice. */
const SECOND: Currency = local ? HOME : 'EUR';
const TAX: Record<string, [string, string]> = { IN: ['GST', '18'], AU: ['GST', '10'], NZ: ['GST', '15'], SG: ['GST', '9'], AE: ['VAT', '5'], GB: ['VAT', '20'], DE: ['VAT', '19'] };
export const price = (n: string): string => decText(mulInt(dec(n), BigInt(region.scale)));
export const cents = (minor: bigint): bigint => (minor * BigInt(region.scale) * 10n ** BigInt(region.digits)) / 100n;
const priced = (components: Component[]): Component[] =>
  JSON.parse(JSON.stringify(components, (k, v: unknown) => (typeof v === 'string' && ['amount', 'unit', 'price', 'bonus'].includes(k) ? price(v) : v))) as Component[];

const START = utc(2026, 7, 1);
const NOW = utc(2026, 12, 17, 10);

function base(id: TenantId, prefix: string, reportingCurrency: Currency, start: number, secrets: Secrets): Engine {
  const e = new Engine(id);
  e.tenants.insert({
    id, name: TENANTS.find((t) => t.id === id)!.name, invoicePrefix: prefix, reportingCurrency, now: start, seq: 0, version: 1,
    nextId: 1, nextInvoice: 1, nextCreditNote: 1, autopilot: false, trafficAt: start, processorSecret: secrets.processor,
    webhookSecret: secrets.webhook, webhookMode: 'healthy', webhookUrl: '', duplicateEvents: 0, duplicateWebhooks: 0, refusedWebhooks: 0,
  });
  e.journal.commit();
  return e;
}
const meter = (e: Engine, key: string, name: string, unit: string, aggregation: Aggregation): void => {
  e.meters.insert({ id: `m_${key}`, key, name, unit, aggregation });
};
type Who = Pick<Customer, 'id' | 'name' | 'contact' | 'address' | 'currency' | 'traffic'> & { tax?: [string, string]; method?: TestMethod };
const add = (e: Engine, c: Who): void => {
  e.customers.insert({
    id: c.id, name: c.name, contact: c.contact, email: `billing@${c.id}.example`, address: c.address, currency: c.currency,
    taxName: c.tax?.[0] ?? 'Tax', taxRate: c.tax?.[1] ?? '0', testMethod: c.method ?? 'always_succeeds', balance: 0n, traffic: c.traffic, createdAt: e.now,
  });
};
function play(e: Engine, script: [number, () => void][], until: number, onProgress?: (share: number) => void): Engine {
  const from = e.now;
  for (const [at, act] of [...script].sort((a, b) => a[0] - b[0])) {
    // Step week by week so a host can show progress and no single command grows huge.
    while (e.now < at) {
      e.run(() => e.advanceTo(Math.min(at, e.now + 7 * DAY)));
      onProgress?.((e.now - from) / (until - from));
    }
    e.run(act);
  }
  while (e.now < until) {
    e.run(() => e.advanceTo(Math.min(until, e.now + 7 * DAY)));
    onProgress?.((e.now - from) / (until - from));
  }
  return e;
}

export const BUILD: Component[] = [
  { id: 'platform', kind: 'flat', name: 'Platform', amount: '49' },
  { id: 'requests', kind: 'overage', name: 'API requests', meterId: 'm_requests', per: '1000', included: '100000', unit: '0.40' },
  {
    id: 'tokens', kind: 'tiered', name: 'Tokens', meterId: 'm_tokens', per: '1000000',
    tiers: [{ upTo: '50000000', unit: '2.40' }, { upTo: '500000000', unit: '1.80' }, { upTo: null, unit: '1.20' }],
  },
];
export const SCALE: Component[] = [
  { id: 'seats', kind: 'seat', name: 'Team seats', unit: '39', included: 3 },
  {
    id: 'tokens', kind: 'volume', name: 'Tokens', meterId: 'm_tokens', per: '1000000',
    tiers: [{ upTo: '200000000', unit: '1.60' }, { upTo: '1000000000', unit: '1.25' }, { upTo: null, unit: '0.90' }],
  },
  {
    id: 'storage', kind: 'tiered', name: 'Peak storage', meterId: 'm_storage', per: '1',
    tiers: [{ upTo: '100', unit: '0.25' }, { upTo: null, unit: '0.18' }],
  },
  { id: 'commit', kind: 'minimum', name: 'Minimum commitment', amount: '1500' },
];
export const STUDIO: Component[] = [
  { id: 'pack', kind: 'credits', name: 'Prepaid credit pack', price: '400', bonus: '50', periods: 2 },
  {
    id: 'tokens', kind: 'tiered', name: 'Tokens', meterId: 'm_tokens', per: '1000000',
    tiers: [{ upTo: '100000000', unit: '2.10' }, { upTo: null, unit: '1.55' }],
  },
  { id: 'users', kind: 'overage', name: 'Active users', meterId: 'm_users', per: '1', included: '20', unit: '3.25' },
];
export const MINATO: Component[] = [
  { id: 'platform', kind: 'flat', name: 'Platform', amount: '6800' },
  { id: 'seats', kind: 'seat', name: 'Team seats', unit: '3200', included: 1 },
  {
    id: 'tokens', kind: 'tiered', name: 'Tokens', meterId: 'm_tokens', per: '1000000',
    tiers: [{ upTo: '80000000', unit: '330.5' }, { upTo: null, unit: '241.25' }],
  },
];

export function seedHalden(secrets: Secrets, onProgress?: (share: number) => void): Engine {
  const e = base('halden', 'HAL', HOME, START, secrets);
  const id: Record<string, string> = {};
  e.run(() => {
    meter(e, 'tokens', 'Tokens', 'tokens', 'sum');
    meter(e, 'requests', 'API requests', 'requests', 'sum');
    meter(e, 'storage', 'Peak storage', 'GB', 'max');
    meter(e, 'users', 'Active users', 'users', 'unique');
    id['build'] = e.createPlan('Build', 'Pay for what you call', HOME, priced(BUILD)).id;
    id['scale'] = e.createPlan('Scale', 'Volume prices with a commitment', HOME, priced(SCALE)).id;
    id['studio'] = e.createPlan('Studio', 'Prepaid credits', SECOND, local ? priced(STUDIO) : STUDIO).id;
    id['minato'] = e.createPlan('Minato', 'Yen pricing', 'JPY', MINATO).id;
    e.setAutopilot(true);
  });
  const join = (c: Who, plan: string, seats = 1) => (): void => {
    add(e, c);
    e.subscribe(c.id, id[plan]!, seats);
  };
  const usd = (cid: string, name: string, contact: string, address: string[], traffic: Customer['traffic'], method?: TestMethod): Who => ({
    id: cid, name, contact, address: local ? [address[0]!, `Sample City, ${region.name}`] : address, currency: HOME, traffic, ...(method ? { method } : {}),
  });
  const script: [number, () => void][] = [
    [utc(2026, 7, 1), join(usd('larkfield', 'Larkfield Robotics', 'Accounts payable', ['41 Foundry Row', 'Sample City, CO'], [{ meter: 'tokens', daily: '9400000' }, { meter: 'requests', daily: '22000' }]), 'build')],
    [utc(2026, 7, 1), join(usd('osprey', 'Osprey Legal', 'Finance team', ['9 Chancery Walk', 'Sample City, NY'], [{ meter: 'tokens', daily: '26400000' }, { meter: 'storage', daily: '340' }]), 'scale', 24)],
    [utc(2026, 7, 6), join(usd('saltmarsh', 'Saltmarsh Labs', 'Operations', ['Unit 3, Quay House', 'Sample City, ME'], [{ meter: 'tokens', daily: '1300000' }, { meter: 'requests', daily: '4100' }]), 'build')],
    [utc(2026, 7, 10), join({ id: 'atelier-nord', name: 'Atelier Nord', contact: local ? 'Accounts' : 'Comptabilité', address: local ? ['12 Example Street', `Sample City, ${region.name}`] : ['12 rue des Exemples', 'Lille, France'], currency: SECOND, tax: local ? (TAX[region.code] ?? ['Tax', '10']) : ['VAT', '20'], traffic: [{ meter: 'tokens', daily: '9800000' }, { meter: 'users', daily: '34' }] }, 'studio')],
    [utc(2026, 7, 15), join(usd('quillon', 'Quillon Games', 'Studio finance', ['200 Arcade Street', 'Sample City, WA'], [{ meter: 'tokens', daily: '17500000' }, { meter: 'requests', daily: '61000' }]), 'build')],
    [utc(2026, 8, 1), join(usd('pell-hart', 'Pell & Hart', 'Bookkeeping', ['77 Tanner Lane', 'Sample City, IL'], [{ meter: 'tokens', daily: '5200000' }, { meter: 'requests', daily: '9300' }]), 'build')],
    [utc(2026, 8, 4), join(usd('corvid', 'Corvid Courier', 'Dispatch office', ['5 Relay Yard', 'Sample City, TX'], [{ meter: 'tokens', daily: '2900000' }, { meter: 'requests', daily: '15000' }], 'expired'), 'build')],
    [utc(2026, 8, 12), join({ id: 'kitsune', name: 'Kitsune Denki', contact: '経理部', address: ['1-2-3 Mihon-cho', 'Osaka, Japan'], currency: 'JPY', tax: ['Consumption tax', '10'], traffic: [{ meter: 'tokens', daily: '6100000' }] }, 'minato', 12)],
    [utc(2026, 8, 31), join(usd('brightwater', 'Brightwater Freight', 'Accounts', ['Dock 14, Harbour Road', 'Sample City, LA'], [{ meter: 'tokens', daily: '19000000' }, { meter: 'requests', daily: '48000' }, { meter: 'storage', daily: '120' }]), 'build', 9)],
    [utc(2026, 9, 9), join({ id: 'fennmark', name: 'Fennmark', contact: 'Økonomi', address: ['Eksempelvej 8', 'Aarhus, Denmark'], currency: SECOND, tax: ['VAT', '25'], traffic: [{ meter: 'tokens', daily: '2600000' }, { meter: 'users', daily: '16' }] }, 'studio')],
    [utc(2026, 9, 18), join(usd('tandem', 'Tandem Health', 'Procurement', ['88 Meridian Avenue', 'Sample City, MA'], [{ meter: 'tokens', daily: '39000000' }, { meter: 'storage', daily: '910' }]), 'scale', 40)],
    [utc(2026, 10, 1, 9), () => e.setTestMethod('pell-hart', 'fails_twice')],
    [utc(2026, 10, 7, 14), () => void e.changeSeats('osprey', 31)],
    [utc(2026, 10, 19, 9), () => e.cancel('saltmarsh')],
    [utc(2026, 10, 27, 16), () => void e.changeSeats('kitsune', 15)],
    [utc(2026, 11, 4, 11), () => {
      // A sender that was offline: October usage that turned up after October was billed.
      e.ingest([28, 29, 30].map((d) => ({ id: `backfill-osprey-1026-${d}`, customerId: 'osprey', meter: 'tokens', ts: utc(2026, 10, d, 7), quantity: '4218000' })));
    }],
    [utc(2026, 11, 9, 13), () => {
      const inv = e.invoices.by('customer', 'quillon').at(-1)!;
      e.createCreditNote(inv.id, cents(2500n), 'Goodwill for the slow responses on 2 November');
    }],
    [utc(2026, 11, 14, 15), () => void e.changePlan('brightwater', id['scale']!)],
    [utc(2026, 11, 24, 12), () => e.grantPromo('larkfield', cents(7500n), 2)],
    [utc(2026, 11, 25), () => e.setTestMethod('pell-hart', 'insufficient_funds')],
    [utc(2026, 12, 8, 10), () => {
      // A test run billed by mistake: taking the event back leaves a credit due.
      const p = e.periods.by('customer', 'osprey').filter((x) => x.status === 'closed').at(-1)!;
      e.voidEvent(e.eventsIn('osprey', 'm_tokens', p.start, p.end, 0, Infinity).at(-3)!.id);
    }],
    [utc(2026, 12, 4), () => e.setTestMethod('atelier-nord', 'expired')],
  ];
  return play(e, script, NOW, onProgress);
}

export function seedOrrery(secrets: Secrets): Engine {
  const e = base('orrery', 'ORR', 'INR', utc(2026, 9, 1), secrets);
  let plan = '';
  let gulf = '';
  const day = NOW - 10 * HOUR;
  const script: [number, () => void][] = [
    [utc(2026, 9, 1), () => {
      meter(e, 'queries', 'Queries', 'queries', 'sum');
      meter(e, 'analysts', 'Active analysts', 'analysts', 'unique');
      plan = e.createPlan('Observatory', 'Query pricing in rupees', 'INR', [
        { id: 'platform', kind: 'flat', name: 'Platform', amount: '4999' },
        { id: 'queries', kind: 'tiered', name: 'Queries', meterId: 'm_queries', per: '1000', tiers: [{ upTo: '200000', unit: '18.5' }, { upTo: null, unit: '12.75' }] },
        { id: 'analysts', kind: 'overage', name: 'Active analysts', meterId: 'm_analysts', per: '1', included: '5', unit: '350' },
      ]).id;
      gulf = e.createPlan('Astrolabe', 'Dinar pricing, three decimals', 'KWD', [
        { id: 'platform', kind: 'flat', name: 'Platform', amount: '24.75' },
        { id: 'queries', kind: 'volume', name: 'Queries', meterId: 'm_queries', per: '1000', tiers: [{ upTo: '500000', unit: '0.0685' }, { upTo: null, unit: '0.0425' }] },
      ]).id;
      e.setAutopilot(true);
      add(e, { id: 'kaveri-foods', name: 'Kaveri Foods', contact: 'Accounts', address: ['14 Namuna Marg', 'Pune, India'], currency: 'INR', tax: ['GST', '18'], traffic: [{ meter: 'queries', daily: '14200' }, { meter: 'analysts', daily: '11' }] });
      e.subscribe('kaveri-foods', plan, 1);
    }],
    [utc(2026, 9, 14), () => {
      add(e, { id: 'dhruva', name: 'Dhruva Textiles', contact: 'Finance', address: ['3 Udaharan Road', 'Surat, India'], currency: 'INR', tax: ['GST', '18'], traffic: [{ meter: 'queries', daily: '5100' }] });
      e.subscribe('dhruva', plan, 1);
    }],
    [utc(2026, 10, 3), () => {
      add(e, { id: 'almahara', name: 'Al Mahara Shipping', contact: 'Treasury', address: ['Block 7, Sample Street', 'Kuwait City, Kuwait'], currency: 'KWD', traffic: [{ meter: 'queries', daily: '23000' }] });
      e.subscribe('almahara', gulf, 1);
    }],
  ];
  return play(e, script, day + 10 * HOUR);
}
export const seed = (id: TenantId, secrets: Secrets, onProgress?: (share: number) => void): Engine =>
  id === 'halden' ? seedHalden(secrets, onProgress) : seedOrrery(secrets);
