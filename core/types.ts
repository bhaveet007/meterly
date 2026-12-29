import type { Currency, RoundingMode } from './money.ts';
import type { Component } from './pricing.ts';

/*
 * Rows. Top-level amounts and quantities are bigint; anything nested is a
 * string, so a row survives JSON columns and structured clone unchanged.
 * Times are UTC epoch milliseconds from the tenant's test clock.
 */

export interface Tenant {
  id: string;
  name: string;
  invoicePrefix: string;
  /** Currency the finance view reports in. */
  reportingCurrency: Currency;
  now: number;
  /** Position of the last ingested usage event. */
  seq: number;
  version: number;
  nextId: number;
  nextInvoice: number;
  nextCreditNote: number;
  autopilot: boolean;
  trafficAt: number;
  processorSecret: string;
  webhookSecret: string;
  webhookMode: 'healthy' | 'failing' | 'http';
  webhookUrl: string;
  duplicateEvents: number;
  duplicateWebhooks: number;
  refusedWebhooks: number;
}

export type Aggregation = 'sum' | 'max' | 'unique';
export interface Meter {
  id: string;
  key: string;
  name: string;
  unit: string;
  aggregation: Aggregation;
}

export interface Plan {
  id: string;
  name: string;
  tagline: string;
  currency: Currency;
  currentVersionId: string;
  createdAt: number;
}
/** Never edited: publishing a price change adds a version. */
export interface PlanVersion {
  id: string;
  planId: string;
  version: number;
  rounding: RoundingMode;
  components: Component[];
  publishedAt: number;
  note: string;
}

export type TestMethod = 'always_succeeds' | 'insufficient_funds' | 'fails_twice' | 'expired';
export interface Customer {
  id: string;
  name: string;
  contact: string;
  email: string;
  address: string[];
  currency: Currency;
  taxName: string;
  taxRate: string;
  testMethod: TestMethod;
  balance: bigint;
  /** Shape of the sample traffic this customer sends, as [meter key, daily quantity]. */
  traffic: { meter: string; daily: string }[];
  createdAt: number;
}

export interface PlanPhase {
  from: number;
  /** null while paused or cancelled: nothing is billed. */
  planVersionId: string | null;
}
export interface SeatPhase {
  from: number;
  seats: number;
}
export interface Subscription {
  id: string;
  customerId: string;
  status: 'active' | 'suspended' | 'cancelled';
  anchorDay: number;
  startedAt: number;
  planPhases: PlanPhase[];
  seatPhases: SeatPhase[];
}

export interface Period {
  id: string;
  customerId: string;
  start: number;
  end: number;
  status: 'open' | 'draft' | 'closed' | 'waived';
  /** Net amount already billed for the period, before credits and tax. */
  billedNet: bigint;
  /** Usage events up to this position are in the bill. */
  cutoffSeq: number;
  /** Set when an event arrives for, or is voided in, an already billed period. */
  dirty: boolean;
  invoiceId: string | null;
}

export type EventTiming = 'in_order' | 'out_of_order' | 'late';
export interface UsageEvent {
  id: string;
  customerId: string;
  meterId: string;
  ts: number;
  receivedAt: number;
  seq: number;
  quantity: bigint;
  subject: string;
  timing: EventTiming;
  /** Position at which the event was voided; null while it counts. */
  voidedSeq: number | null;
}
export interface UsageWindow {
  id: string;
  customerId: string;
  meterId: string;
  hour: number;
  value: bigint;
  events: number;
  subjects: string[];
}
export interface Rejection {
  id: string;
  eventId: string;
  reason: string;
  at: number;
}

export type InvoiceStatus = 'open' | 'paid' | 'uncollectible' | 'void';
export interface Invoice {
  id: string;
  number: string;
  customerId: string;
  currency: Currency;
  status: InvoiceStatus;
  periodStart: number;
  periodEnd: number;
  planName: string;
  billTo: string[];
  issuedAt: number;
  dueAt: number;
  subtotal: bigint;
  creditsApplied: bigint;
  taxName: string;
  taxRate: string;
  tax: bigint;
  total: bigint;
  balanceApplied: bigint;
  /** SHA-256 over every frozen field and line. */
  seal: string;
  // The four fields below are the only ones that may change after issue.
  amountPaid: bigint;
  amountCredited: bigint;
  creditsRestored: bigint;
  paidAt: number | null;
}
export type LineKind = 'flat' | 'seat' | 'usage' | 'minimum' | 'credits' | 'correction';
export interface Step {
  label: string;
  quantity: string;
  unit: string;
  per: string;
  amount: string;
}
export interface InvoiceLine {
  id: string;
  invoiceId: string;
  position: number;
  kind: LineKind;
  title: string;
  detail: string;
  periodStart: number;
  periodEnd: number;
  meterId: string | null;
  planVersionId: string | null;
  componentId: string | null;
  quantity: bigint;
  amount: bigint;
  steps: Step[];
  /** Events counted are those with afterSeq < seq <= cutoffSeq. */
  afterSeq: number;
  cutoffSeq: number;
  correctionId: string | null;
}

export interface Correction {
  id: string;
  customerId: string;
  periodId: string;
  at: number;
  beforeNet: bigint;
  afterNet: bigint;
  events: number;
  invoiceId: string | null;
  creditNoteId: string | null;
}

export interface CreditNote {
  id: string;
  number: string;
  invoiceId: string;
  customerId: string;
  currency: Currency;
  issuedAt: number;
  issuedBy: string;
  reason: string;
  net: bigint;
  creditsRestored: bigint;
  tax: bigint;
  total: bigint;
  toInvoice: bigint;
  toBalance: bigint;
}

export interface CreditGrant {
  id: string;
  customerId: string;
  kind: 'paid' | 'promotional';
  source: string;
  amount: bigint;
  remaining: bigint;
  effectiveAt: number;
  expiresAt: number;
  expired: bigint;
}
export interface CreditBurn {
  id: string;
  grantId: string;
  customerId: string;
  invoiceId: string;
  amount: bigint;
  position: number;
  at: number;
}

export interface PaymentAttempt {
  id: string;
  invoiceId: string;
  customerId: string;
  number: number;
  amount: bigint;
  currency: Currency;
  status: 'pending' | 'succeeded' | 'failed';
  code: string;
  trigger: 'automatic' | 'retry' | 'manual';
  createdAt: number;
  settledAt: number | null;
}
export interface ProcessorCharge {
  /** The idempotency key: asking twice returns the same charge. */
  id: string;
  amount: bigint;
  currency: Currency;
  outcome: 'succeeded' | 'failed';
  code: string;
  at: number;
}
export interface ProcessorEvent {
  id: string;
  type: string;
  attemptId: string;
  body: string;
  signature: string;
  receivedAt: number;
  outcome: 'applied' | 'ignored';
  copies: number;
}

export interface Dunning {
  id: string;
  invoiceId: string;
  customerId: string;
  status: 'active' | 'recovered' | 'exhausted' | 'stopped';
  retries: number;
  startedAt: number;
  nextAt: number | null;
  endedAt: number | null;
}
export interface Message {
  id: string;
  customerId: string;
  invoiceId: string | null;
  at: number;
  subject: string;
  body: string;
}

export interface JournalEntry {
  id: string;
  at: number;
  kind: string;
  ref: string;
  memo: string;
  customerId: string;
  currency: Currency;
}
export const ACCOUNTS = {
  receivable: 'Accounts receivable',
  cash: 'Cash at processor',
  revenue_subscription: 'Subscription revenue',
  revenue_usage: 'Usage revenue',
  revenue_breakage: 'Expired credit revenue',
  credit_notes: 'Credit notes issued',
  deferred_credits: 'Prepaid credits owed',
  promo_expense: 'Promotional credits used',
  customer_balance: 'Customer balances owed',
  tax_payable: 'Tax payable',
  bad_debt: 'Bad debt',
} as const;
export type Account = keyof typeof ACCOUNTS;
export interface Posting {
  id: string;
  entryId: string;
  account: Account;
  currency: Currency;
  /** Debits are positive, credits negative; each entry sums to zero. */
  amount: bigint;
}

export interface Delivery {
  id: string;
  type: string;
  body: string;
  createdAt: number;
  status: 'pending' | 'delivered' | 'failed';
  attempts: { at: number; status: number; signature: string }[];
  nextAt: number | null;
}

export interface Audit {
  id: string;
  at: number;
  actor: string;
  action: string;
  ref: string;
}

/** What a value becomes after JSON: bigint arrives as a string. */
export type Wire<T> = T extends bigint
  ? string
  : T extends (infer U)[]
    ? Wire<U>[]
    : T extends object
      ? { [K in keyof T]: Wire<T[K]> }
      : T;
