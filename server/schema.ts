/** How core rows map to PostgreSQL columns. The type check below fails if a row gains a field this file does not know. */
import type * as T from '../core/types.ts';

export type Kind = 'text' | 'money' | 'int' | 'time' | 'bool' | 'json' | 'numeric';
interface Def<R> {
  /** Append-only tables are inserted, never updated; the database refuses anything else. */
  appendOnly?: boolean;
  columns: { [K in keyof Required<R>]: Kind };
}
const def = <R>(columns: Def<R>['columns'], appendOnly = false): Def<R> => ({ columns, appendOnly });

export const SCHEMA = {
  tenants: def<T.Tenant>({
    id: 'text', name: 'text', invoicePrefix: 'text', reportingCurrency: 'text', now: 'time', seq: 'int', version: 'int', nextId: 'int', nextInvoice: 'int',
    nextCreditNote: 'int', autopilot: 'bool', trafficAt: 'time', processorSecret: 'text', webhookSecret: 'text', webhookMode: 'text', webhookUrl: 'text',
    duplicateEvents: 'int', duplicateWebhooks: 'int', refusedWebhooks: 'int',
  }),
  meters: def<T.Meter>({ id: 'text', key: 'text', name: 'text', unit: 'text', aggregation: 'text' }),
  plans: def<T.Plan>({ id: 'text', name: 'text', tagline: 'text', currency: 'text', currentVersionId: 'text', createdAt: 'time' }),
  plan_versions: def<T.PlanVersion>({ id: 'text', planId: 'text', version: 'int', rounding: 'text', components: 'json', publishedAt: 'time', note: 'text' }, true),
  customers: def<T.Customer>({
    id: 'text', name: 'text', contact: 'text', email: 'text', address: 'json', currency: 'text', taxName: 'text', taxRate: 'numeric', testMethod: 'text',
    balance: 'money', traffic: 'json', createdAt: 'time',
  }),
  subscriptions: def<T.Subscription>({ id: 'text', customerId: 'text', status: 'text', anchorDay: 'int', startedAt: 'time', planPhases: 'json', seatPhases: 'json' }),
  periods: def<T.Period>({
    id: 'text', customerId: 'text', start: 'time', end: 'time', status: 'text', billedNet: 'money', cutoffSeq: 'int', dirty: 'bool', invoiceId: 'text',
  }),
  usage_events: def<T.UsageEvent>({
    id: 'text', customerId: 'text', meterId: 'text', ts: 'time', receivedAt: 'time', seq: 'int', quantity: 'money', subject: 'text', timing: 'text', voidedSeq: 'int',
  }),
  usage_windows: def<T.UsageWindow>({ id: 'text', customerId: 'text', meterId: 'text', hour: 'time', value: 'money', events: 'int', subjects: 'json' }),
  rejections: def<T.Rejection>({ id: 'text', eventId: 'text', reason: 'text', at: 'time' }, true),
  invoices: def<T.Invoice>({
    id: 'text', number: 'text', customerId: 'text', currency: 'text', status: 'text', periodStart: 'time', periodEnd: 'time', planName: 'text', billTo: 'json',
    issuedAt: 'time', dueAt: 'time', subtotal: 'money', creditsApplied: 'money', taxName: 'text', taxRate: 'numeric', tax: 'money', total: 'money',
    balanceApplied: 'money', seal: 'text', amountPaid: 'money', amountCredited: 'money', creditsRestored: 'money', paidAt: 'time',
  }),
  invoice_lines: def<T.InvoiceLine>({
    id: 'text', invoiceId: 'text', position: 'int', kind: 'text', title: 'text', detail: 'text', periodStart: 'time', periodEnd: 'time', meterId: 'text',
    planVersionId: 'text', componentId: 'text', quantity: 'money', amount: 'money', steps: 'json', afterSeq: 'int', cutoffSeq: 'int', correctionId: 'text',
  }, true),
  corrections: def<T.Correction>({
    id: 'text', customerId: 'text', periodId: 'text', at: 'time', beforeNet: 'money', afterNet: 'money', events: 'int', invoiceId: 'text', creditNoteId: 'text',
  }),
  credit_notes: def<T.CreditNote>({
    id: 'text', number: 'text', invoiceId: 'text', customerId: 'text', currency: 'text', issuedAt: 'time', issuedBy: 'text', reason: 'text', net: 'money',
    creditsRestored: 'money', tax: 'money', total: 'money', toInvoice: 'money', toBalance: 'money',
  }, true),
  credit_grants: def<T.CreditGrant>({
    id: 'text', customerId: 'text', kind: 'text', source: 'text', amount: 'money', remaining: 'money', effectiveAt: 'time', expiresAt: 'time', expired: 'money',
  }),
  credit_burns: def<T.CreditBurn>({ id: 'text', grantId: 'text', customerId: 'text', invoiceId: 'text', amount: 'money', position: 'int', at: 'time' }, true),
  payment_attempts: def<T.PaymentAttempt>({
    id: 'text', invoiceId: 'text', customerId: 'text', number: 'int', amount: 'money', currency: 'text', status: 'text', code: 'text', trigger: 'text',
    createdAt: 'time', settledAt: 'time',
  }),
  processor_charges: def<T.ProcessorCharge>({ id: 'text', amount: 'money', currency: 'text', outcome: 'text', code: 'text', at: 'time' }, true),
  processor_events: def<T.ProcessorEvent>({
    id: 'text', type: 'text', attemptId: 'text', body: 'text', signature: 'text', receivedAt: 'time', outcome: 'text', copies: 'int',
  }),
  dunning: def<T.Dunning>({
    id: 'text', invoiceId: 'text', customerId: 'text', status: 'text', retries: 'int', startedAt: 'time', nextAt: 'time', endedAt: 'time',
  }),
  messages: def<T.Message>({ id: 'text', customerId: 'text', invoiceId: 'text', at: 'time', subject: 'text', body: 'text' }, true),
  journal_entries: def<T.JournalEntry>({ id: 'text', at: 'time', kind: 'text', ref: 'text', memo: 'text', customerId: 'text', currency: 'text' }, true),
  postings: def<T.Posting>({ id: 'text', entryId: 'text', account: 'text', currency: 'text', amount: 'money' }, true),
  deliveries: def<T.Delivery>({ id: 'text', type: 'text', body: 'text', createdAt: 'time', status: 'text', attempts: 'json', nextAt: 'time' }),
  audits: def<T.Audit>({ id: 'text', at: 'time', actor: 'text', action: 'text', ref: 'text' }, true),
};
export type TableName = keyof typeof SCHEMA;

export const snake = (s: string): string => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
