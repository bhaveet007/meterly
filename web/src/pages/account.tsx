import { useState } from 'react';
import { formatPrice, formatQty } from '../../../core/money.ts';
import type { Currency } from '../../../core/money.ts';
import type { Component } from '../../../core/pricing.ts';
import type { customerView, customersView } from '../../../core/reports.ts';
import { fmtDate, fmtDay, fmtRange } from '../../../core/time.ts';
import type { TestMethod } from '../../../core/types.ts';
import { Bars } from '../charts.tsx';
import { post, useApi } from '../client.ts';
import { A, Await, Btn, Dialog, Empty, Field, Money, Page, Section, Status, money, useApp } from '../ui.tsx';
import type { View } from '../ui.tsx';
import { InvoiceTable, payInvoice } from './invoices.tsx';

type Customers = View<typeof customersView>;
type Account = View<typeof customerView>;
export const METHODS: Record<TestMethod, string> = {
  always_succeeds: 'Always works', fails_twice: 'Fails twice, then works', insufficient_funds: 'Always fails: no funds', expired: 'Always fails: expired',
};

export function CustomersPage() {
  const list = useApi<Customers>('customers');
  const { me } = useApp();
  return (
    <Page title="Customers" lead="Sample companies on a test clock.">
      <Await of={list} rows={11}>
        {(all) => (
          <table className="ledger rows">
            <thead><tr><th>Customer</th><th>Plan</th><th className="r wide-only">Contracted a month</th><th className="r wide-only">Unbilled so far</th><th className="r">Due</th><th>Status</th></tr></thead>
            <tbody>
              {all.map((c) => (
                <tr key={c.id}>
                  <td><A className="row-link" to={`/customers/${c.id}`}>{c.name}</A><small>since {fmtDate(c.since)}</small></td>
                  <td>{c.plan}{c.seats > 1 && <small>{c.seats} seats</small>}</td>
                  <td className="r wide-only"><Money v={c.mrr} c={me.tenant.currency} /></td>
                  <td className="r wide-only"><Money v={c.soFar} c={c.currency} /></td>
                  <td className="r">{c.due === '0' ? <span className="mute">–</span> : <Money v={c.due} c={c.currency} />}</td>
                  <td><Status s={c.status === 'active' && c.retrying ? 'retrying' : c.status} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Await>
    </Page>
  );
}

const describe = (c: Component, cur: Currency): string => {
  const p = (v: string): string => formatPrice(v, cur);
  switch (c.kind) {
    case 'flat': return `${p(c.amount)} a month`;
    case 'seat': return `${p(c.unit)} a seat${c.included ? `, ${c.included} included` : ''}`;
    case 'overage': return `${formatQty(c.included)} included, then ${p(c.unit)} per ${c.per === '1' ? 'unit' : formatQty(c.per)}`;
    case 'tiered': return `From ${p(c.tiers[0]!.unit)} down to ${p(c.tiers.at(-1)!.unit)} per ${formatQty(c.per)}, by tier`;
    case 'volume': return `${p(c.tiers[0]!.unit)} to ${p(c.tiers.at(-1)!.unit)} per ${formatQty(c.per)}, by total volume`;
    case 'credits': return `${p(c.price)} up front, ${p(c.bonus)} bonus, valid ${c.periods} months`;
    case 'minimum': return `At least ${p(c.amount)} a month`;
  }
};

function CreditGrants({ a }: { a: Account }) {
  const cur = a.customer.currency;
  const live = a.grants.filter((g) => g.remaining !== '0');
  const burn = new Map(a.estimate?.burn.map((b, i) => [b.grantId, { use: b.use, order: i + 1 }]));
  if (!live.length) return <Empty>No credits left to spend.</Empty>;
  return (
    <ol className="grants">
      {[...live].sort((x, y) => (burn.get(x.id)?.order ?? 99) - (burn.get(y.id)?.order ?? 99)).map((g) => {
        const u = burn.get(g.id);
        const total = Number(g.amount);
        const left = Number(BigInt(g.remaining) - BigInt(u?.use ?? '0'));
        return (
          <li key={g.id}>
            <div><span>{g.source}</span><b className="num">{money(g.remaining, cur)}</b></div>
            <div className="meter-bar" role="img" aria-label={`${money(g.remaining, cur)} left of ${money(g.amount, cur)}`}>
              <i style={{ width: `${(left / total) * 100}%` }} /><i className="soon" style={{ width: `${(Number(u?.use ?? 0) / total) * 100}%` }} />
            </div>
            <small>{u && u.use !== '0' ? `${money(u.use, cur)} already spoken for this month. ` : ''}Valid to {fmtDate(g.expiresAt - 1)}</small>
          </li>
        );
      })}
    </ol>
  );
}

function Estimate({ a }: { a: Account }) {
  const e = a.estimate;
  const cur = a.customer.currency;
  if (!e) return <Empty>Nothing is being billed while the account is {a.subscription.status === 'suspended' ? 'paused' : 'closed'}.</Empty>;
  return (
    <>
      <p className="hero-label">If usage stopped now, {fmtRange(e.periodStart, e.periodEnd)}</p>
      <p className="hero num">{money(e.total, cur)}</p>
      <table className="ledger">
        <tbody>
          {e.lines.map((l, i) => <tr key={i}><td>{l.title}<small>{l.detail}</small></td><td className="r"><Money v={l.amount} c={cur} /></td></tr>)}
          {e.credits !== '0' && <tr><td>Credits</td><td className="r"><Money v={`-${e.credits}`} c={cur} /></td></tr>}
          {Number(a.customer.taxRate) > 0 && <tr><td>{a.customer.taxName} {a.customer.taxRate}%</td><td className="r"><Money v={e.tax} c={cur} /></td></tr>}
        </tbody>
        <tfoot><tr><td>Estimated total</td><td className="r"><Money v={e.total} c={cur} /></td></tr></tfoot>
      </table>
    </>
  );
}

function Manage({ a }: { a: Account }) {
  const { me, act } = useApp();
  const id = a.customer.id;
  const s = a.subscription;
  const [edited, setSeats] = useState<string | null>(null);
  const seats = edited ?? String(s.seats);
  const [asking, setAsking] = useState<'cancel' | 'credit' | null>(null);
  const [amount, setAmount] = useState('');
  const canPlan = me.role !== 'support';
  return (
    <Section title={me.role === 'customer' ? 'Your subscription' : 'Subscription'}>
      <p className="plan-line"><b>{a.plan.name}</b>, version {a.plan.version}. {a.plan.tagline}.</p>
      <ul className="plain-list">{(a.plan.components as Component[]).map((c) => <li key={c.id}><span>{c.name}</span><span className="num">{describe(c, a.customer.currency)}</span></li>)}</ul>
      {s.status === 'active' && (
        <>
          {s.hasSeats && (
            <form className="inline-form" onSubmit={async (e) => { e.preventDefault(); if (await act(() => post(`customers/${id}/seats`, { seats: Number(seats) }), 'Seats changed from the next hour')) setSeats(null); }}>
              <Field label="Seats" hint="Charged by the hour from the next hour.">{(f, d) => <input id={f} aria-describedby={d} type="number" min={1} max={10000} className="num" value={seats} onChange={(e) => setSeats(e.target.value)} />}</Field>
              <button className="btn" disabled={Number(seats) === s.seats}>Update seats</button>
            </form>
          )}
          {canPlan && a.plans.length > 1 && (
            <div className="actions">
              {a.plans.filter((p) => p.id !== a.plan.id).map((p) => <Btn key={p.id} run={() => act(() => post(`customers/${id}/plan`, { planId: p.id }), `Moving to ${p.name} on the hour; this month is split between the two plans`)}>Switch to {p.name}</Btn>)}
            </div>
          )}
          <div className="actions">
            {me.role === 'admin' && <Btn onClick={() => setAsking('credit')}>Give credit</Btn>}
            {canPlan && <Btn kind="danger" onClick={() => setAsking('cancel')}>Cancel subscription</Btn>}
          </div>
        </>
      )}
      {s.status !== 'active' && me.role === 'admin' && <Btn run={() => act(() => post(`customers/${id}/reactivate`), 'Subscription restarted')}>Restart subscription</Btn>}
      {asking === 'cancel' && (
        <Dialog title="Cancel this subscription?" onClose={() => setAsking(null)}>
          <p>It ends on the next hour. Fixed charges stop there and a last invoice covers this month up to that point.</p>
          <div className="actions">
            <Btn kind="danger" run={async () => { await act(() => post(`customers/${id}/cancel`), 'Subscription cancelled'); setAsking(null); }}>Cancel subscription</Btn>
            <Btn onClick={() => setAsking(null)}>Keep it</Btn>
          </div>
        </Dialog>
      )}
      {asking === 'credit' && (
        <Dialog title={`Give ${a.customer.name} credit`} onClose={() => setAsking(null)}>
          <form onSubmit={async (e) => { e.preventDefault(); if (await act(() => post(`customers/${id}/credits`, { amount, months: 3 }), 'Credit added')) setAsking(null); }}>
            <Field label={`Amount in ${a.customer.currency}`} hint="Spent on usage before paid credits that expire at the same time. Valid for three billing periods.">{(f, d) => <input id={f} aria-describedby={d} className="num" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} />}</Field>
            <div className="actions"><button className="btn primary">Add credit</button></div>
          </form>
        </Dialog>
      )}
    </Section>
  );
}

export function AccountPage({ id }: { id: string }) {
  const { me, act, toast } = useApp();
  const got = useApi<Account>(`customers/${id}`);
  const own = me.role === 'customer';
  return (
    <Await of={got} rows={10}>
      {(a) => {
        const owing = a.invoices.filter((i) => i.due !== '0');
        const method = (
            <Section title="Payment method (simulated)" className="method">
              <p>No card is needed or accepted here. Choose how the simulated processor should answer.</p>
              <div className="seg wrap" role="group" aria-label="Test payment method">
                {(Object.keys(METHODS) as TestMethod[]).map((m) => <button key={m} type="button" aria-pressed={a.customer.testMethod === m} onClick={() => void act(() => post(`customers/${id}/method`, { method: m }), 'Test method changed')}>{METHODS[m]}</button>)}
              </div>
            </Section>
        );
        return (
          <Page title={a.customer.name} lead={own ? 'Your usage, credits and invoices.' : a.customer.email} actions={<Status s={a.subscription.status === 'active' && owing.some((i) => i.retrying) ? 'retrying' : a.subscription.status} />}>
            {owing.length > 0 && (
              <div className="notice bad" role="status">
                <h2>{a.subscription.status === 'suspended' ? 'This account is paused' : 'A payment did not go through'}</h2>
                <p>{own ? 'Change the test payment method below, then pay.' : 'The customer can fix this from their portal, or you can retry here.'}</p>
                <div className="actions">{owing.map((i) => <Btn key={i.id} kind="primary" run={() => payInvoice(act, toast, i.id)}>Pay {i.number}: {money(i.due, i.currency)}</Btn>)}</div>
              </div>
            )}
            {owing.length > 0 && <div className="fix">{method}</div>}
            <div className="account">
              <section className="estimate"><Estimate a={a} /></section>
              <div>
                <Section title="Usage, last 30 days">
                  {a.usage.map((u) => (
                    <div key={u.meterId} className="usage-row">
                      <h3>{u.name}{u.aggregation !== 'sum' && <small> {u.aggregation === 'max' ? 'highest reading counts' : 'each person counts once'}</small>}</h3>
                      <Bars height={84} label={`${u.name} per day`} values={u.days.map((d) => Number(d.value))} first={fmtDay(u.days[0]!.day)} last={fmtDay(u.days.at(-1)!.day)}
                        tip={(i) => <><b>{fmtDay(u.days[i]!.day)}</b><span className="num">{formatQty(u.days[i]!.value)} {u.unit}</span></>} />
                    </div>
                  ))}
                </Section>
              </div>
              <div>
                {a.grants.length > 0 && <Section title="Credits, in the order they are spent"><CreditGrants a={a} /></Section>}
                {a.customer.balance !== '0' && <p className="plan-line"><Money v={a.customer.balance} c={a.customer.currency} /> of account balance will come off the next invoice.</p>}
                <Manage a={a} />
              </div>
            </div>
            {!owing.length && method}
            <Section title="Invoices"><InvoiceTable rows={a.invoices} customer /></Section>
            <div className="account two">
              <Section title={own ? 'Messages to you' : 'Messages sent'}>
                {a.messages.length ? <ul className="messages">{a.messages.slice(0, 6).map((m) => <li key={m.id}><b>{m.subject}</b><time>{fmtDate(m.at)}</time><p>{m.body}</p></li>)}</ul> : <Empty>No messages yet.</Empty>}
              </Section>
              <Section title="Changes"><ul className="plain-list">{a.history.map((h, i) => <li key={i}><span>{h.text}</span><time>{fmtDate(h.at)}</time></li>)}</ul></Section>
            </div>
          </Page>
        );
      }}
    </Await>
  );
}
