import { Fragment, useMemo, useState } from 'react';
import { CURRENCIES, formatPrice, formatQty } from '../../../core/money.ts';
import type { explainLine, invoiceRow, invoiceView } from '../../../core/reports.ts';
import { fmtDate, fmtDay, fmtRange, fmtStamp } from '../../../core/time.ts';
import { Bars } from '../charts.tsx';
import { post, useApi } from '../client.ts';
import { A, Await, Btn, Dialog, Empty, Field, Money, Page, Rosette, Section, Status, markStep, money, useApp } from '../ui.tsx';
import type { View } from '../ui.tsx';

type InvoiceRow = View<typeof invoiceRow>;
type Invoice = View<typeof invoiceView>;
type Line = Invoice['lines'][number];
type Explained = View<typeof explainLine>;

const shownStatus = (i: { status: string; retrying: boolean }): string => (i.status === 'open' && i.retrying ? 'retrying' : i.status);

export function InvoiceTable({ rows, customer }: { rows: InvoiceRow[]; customer?: boolean }) {
  if (!rows.length) return <Empty>No invoices match.</Empty>;
  return (
    <table className="ledger rows">
      <thead><tr><th>Invoice</th>{!customer && <th>Customer</th>}<th className="wide-only">Period</th><th className="wide-only">Issued</th><th className="r">Total</th><th className="r wide-only">Due</th><th>Status</th></tr></thead>
      <tbody>
        {rows.map((i) => (
          <tr key={i.id}>
            <td><A className="row-link num" to={`/invoices/${i.id}`}>{i.number}</A></td>
            {!customer && <td>{i.customer}</td>}
            <td className="wide-only">{fmtRange(i.periodStart, i.periodEnd)}</td>
            <td className="wide-only">{fmtDate(i.issuedAt)}</td>
            <td className="r"><Money v={i.total} c={i.currency} />{i.credited !== '0' && <small>{money(i.credited, i.currency)} credited</small>}</td>
            <td className="r wide-only">{i.due === '0' ? <span className="mute">–</span> : <Money v={i.due} c={i.currency} />}</td>
            <td><Status s={shownStatus(i)} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const FILTERS = [['all', 'All'], ['owing', 'Unpaid'], ['paid', 'Paid'], ['credited', 'With credit notes']] as const;
export function InvoicesPage() {
  const { me } = useApp();
  const list = useApi<InvoiceRow[]>('invoices');
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>('all');
  const [q, setQ] = useState('');
  const isCustomer = me.role === 'customer';
  return (
    <Page title="Invoices" lead="Open one and follow any line back to the events behind it.">
      <Await of={list} rows={12}>
        {(all) => {
          const rows = all.filter((i) =>
            (filter === 'all' || (filter === 'owing' ? i.due !== '0' : filter === 'paid' ? i.status === 'paid' : i.credited !== '0')) &&
            `${i.number} ${i.customer}`.toLowerCase().includes(q.trim().toLowerCase()));
          return (
            <>
              <div className="filters">
                <div className="seg" role="group" aria-label="Show">{FILTERS.map(([id, name]) => <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>{name}</button>)}</div>
                <input type="search" aria-label="Find an invoice" placeholder={isCustomer ? 'Invoice number' : 'Number or customer'} value={q} onChange={(e) => setQ(e.target.value)} />
              </div>
              <InvoiceTable rows={rows} customer={isCustomer} />
            </>
          );
        }}
      </Await>
    </Page>
  );
}

function Events({ invoiceId, line, currency }: { invoiceId: string; line: Line; currency: Invoice['invoice']['currency'] }) {
  const [offset, setOffset] = useState(0);
  const size = 12;
  const got = useApi<Explained>(`invoices/${invoiceId}/lines/${line.position}?offset=${offset}&limit=${size}`);
  return (
    <Await of={got} rows={3}>
      {(x) => x && (
        <>
          <p className="explain-sum">
            <b className="num">{x.total}</b> {x.total === 1 ? 'event' : 'events'}
            {line.kind === 'usage' && <>, priced one by one, {x.matches ? <span className="good-text">add up to this line exactly</span> : <span className="bad-text">do not add up to this line</span>}</>}.
          </p>
          {x.days.length > 1 && (
            <Bars height={90} label={`${line.title} per day`} values={x.days.map((d) => Number(d.value))} first={fmtDay(x.days[0]!.day)} last={fmtDay(x.days.at(-1)!.day)}
              tip={(i) => <><b>{fmtDay(x.days[i]!.day)}</b><span className="num">{formatQty(x.days[i]!.value)} {x.unit}</span></>} />
          )}
          <div className="scroll-x" tabIndex={0} role="region" aria-label={`Events behind ${line.title}`}>
            <table className="ledger events">
              <thead><tr><th>When (UTC)</th><th>Event</th><th className="r">Reported</th>{line.kind === 'usage' && <>{x.aggregation !== 'sum' && <th className="r">Added</th>}<th className="r">Running total</th><th className="r">Cost</th></>}</tr></thead>
              <tbody>
                {x.rows.map((r) => (
                  <tr key={r.id}>
                    <td className="num">{fmtStamp(r.ts)}{r.timing !== 'in_order' && <small>arrived {fmtStamp(r.receivedAt)}</small>}</td>
                    <td className="id">{r.id}{r.subject && <small>{r.subject}</small>}</td>
                    <td className="r num">{formatQty(r.quantity)}</td>
                    {line.kind === 'usage' && <>{x.aggregation !== 'sum' && <td className="r num">{formatQty(r.added)}</td>}<td className="r num">{formatQty(r.running)}</td><td className="r num">{formatPrice(r.cost, currency)}</td></>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {x.total > size && (
            <div className="pager">
              <button type="button" className="btn small" disabled={offset === 0} onClick={() => setOffset(offset - size)}>Earlier</button>
              <span className="num">{offset + 1}–{Math.min(offset + size, x.total)} of {x.total}</span>
              <button type="button" className="btn small" disabled={offset + size >= x.total} onClick={() => setOffset(offset + size)}>Later</button>
            </div>
          )}
        </>
      )}
    </Await>
  );
}

function LineRow({ line, inv, open, onToggle }: { line: Line; inv: Invoice['invoice']; open: boolean; onToggle: () => void }) {
  const metered = line.kind === 'usage' || line.kind === 'correction';
  const { digits } = CURRENCIES[inv.currency];
  const stepMoney = (v: string): string => (v.startsWith('-') ? `−${formatPrice(v.slice(1), inv.currency)}` : formatPrice(v, inv.currency));
  return (
    <Fragment>
      <tr className={open ? 'line open' : 'line'}>
        <td>
          <button type="button" className="line-btn" aria-expanded={open} onClick={onToggle}>{line.title}</button>
          <small>{line.detail}</small>
        </td>
        <td className="r wide-only date">{fmtRange(line.periodStart, line.periodEnd)}</td>
        <td className="r"><Money v={line.amount} c={inv.currency} /></td>
      </tr>
      {open && (
        <tr className="explain"><td colSpan={3}>
          <table className="ledger steps">
            <thead><tr><th>How it was priced</th><th className="r">Quantity</th><th className="r">Price</th><th className="r wide-only">Exact amount</th></tr></thead>
            <tbody>
              {line.steps.map((s) => (
                <tr key={s.label}><td>{s.label}</td><td className="r num">{formatQty(s.quantity)}</td><td className="r num">{formatPrice(s.unit, inv.currency)}{s.per !== '1' && <small>per {formatQty(s.per)}</small>}</td><td className="r num wide-only">{s.amount ? stepMoney(s.amount) : ''}</td></tr>
              ))}
            </tbody>
          </table>
          <p className="mute small-print">Worked out exactly, then rounded once to {digits ? `${digits} decimals` : 'a whole unit'}.</p>
          {metered && <Events invoiceId={inv.id} line={line} currency={inv.currency} />}
        </td></tr>
      )}
    </Fragment>
  );
}

function CreditDialog({ inv, onClose }: { inv: Invoice['invoice']; onClose: () => void }) {
  const { act, me } = useApp();
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  return (
    <Dialog title={`Credit note for ${inv.number}`} onClose={onClose}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        const r = await act(() => post<{ number: string }>(`invoices/${inv.id}/credit-notes`, { amount, reason }), (x) => `${x.number} issued`);
        if (r) onClose();
      }}>
        <p>The invoice stays as issued. The credit lowers what is due, or goes to the customer’s balance if it is already paid.</p>
        <Field label={`Amount before tax, in ${inv.currency}`} hint={`Up to ${money(inv.creditable, inv.currency)}${me.role === 'support' ? '; support has a lower limit per invoice' : ''}. Any tax is added back for you.`}>
          {(id, d) => <input id={id} aria-describedby={d} className="num" inputMode="decimal" required value={amount} onChange={(e) => setAmount(e.target.value)} />}
        </Field>
        <Field label="Reason" hint="The customer sees this.">{(id, d) => <input id={id} aria-describedby={d} required maxLength={160} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
        <div className="actions"><button className="btn primary">Issue credit note</button></div>
      </form>
    </Dialog>
  );
}

const CODES: Record<string, string> = { insufficient_funds: 'not enough funds', method_expired: 'payment method expired' };

/** Try to collect now and say what the simulated processor answered. */
export async function payInvoice(act: ReturnType<typeof useApp>['act'], toast: ReturnType<typeof useApp>['toast'], id: string): Promise<void> {
  const r = await act(() => post<{ status: string; code: string }>(`invoices/${id}/pay`));
  if (r?.status === 'succeeded') toast('Payment received');
  else if (r) toast(`The test payment failed: ${CODES[r.code] ?? r.code}.`, 'bad');
}

export function InvoicePage({ id }: { id: string }) {
  const { me, act, toast } = useApp();
  const got = useApi<Invoice>(`invoices/${id}`);
  const [open, setOpen] = useState<number | null>(null);
  const [crediting, setCrediting] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const staff = me.role !== 'customer';
  const timeline = useMemo(() => {
    const v = got.data;
    if (!v) return [];
    return [
      { at: v.invoice.issuedAt, text: 'Issued', tone: '' },
      ...v.attempts.map((a) => ({ at: a.createdAt, text: a.status === 'succeeded' ? `Paid ${money(a.amount, a.currency)}` : `Payment ${a.number} failed: ${CODES[a.code] ?? a.code}`, tone: a.status === 'succeeded' ? 'good-text' : 'bad-text' })),
      ...v.creditNotes.map((n) => ({ at: n.issuedAt, text: `${n.number}: ${money(n.total, n.currency)} credited`, tone: '' })),
    ].sort((a, b) => a.at - b.at);
  }, [got.data]);
  return (
    <Await of={got} rows={12}>
      {({ seller, invoice: inv, lines, burns, creditNotes, entries, dunning }) => (
        <div className="invoice-page">
          <div className="invoice-bar no-print">
            <A to="/invoices">All invoices</A>
            <div className="actions">
              <Btn onClick={() => print()}>Print or save as PDF</Btn>
              {inv.due !== '0' && <Btn kind="primary" run={async () => {
                await payInvoice(act, toast, inv.id);
              }}>Collect {money(inv.due, inv.currency)}</Btn>}
            </div>
          </div>
          <article className="sheet" aria-label={`Invoice ${inv.number}`}>
            <Rosette seed={inv.seal} />
            <header className="sheet-head">
              <div><p className="seller">{seller.name}</p>{seller.lines.map((l) => <p key={l}>{l}</p>)}</div>
              <div className="r"><h1 className="num">{inv.number}</h1><p>Issued {fmtDate(inv.issuedAt)}</p><Status s={inv.status === 'open' && dunning?.status === 'active' ? 'retrying' : inv.status} /></div>
            </header>
            <div className="sheet-meta">
              <dl><dt>Billed to</dt><dd>{inv.billTo.map((l) => <Fragment key={l}>{l}<br /></Fragment>)}</dd></dl>
              <dl><dt>Period</dt><dd>{fmtRange(inv.periodStart, inv.periodEnd)}</dd><dt>Plan</dt><dd>{inv.planName}</dd></dl>
              <dl className="grand"><dt>{inv.due === '0' ? 'Total' : 'Amount due'}</dt><dd className="num">{money(inv.due === '0' ? inv.total : inv.due, inv.currency)}</dd></dl>
            </div>
            <p className="hint no-print">Select a line to see how it was priced.</p>
            <table className="ledger lines">
              <thead><tr><th>Description</th><th className="r wide-only">For</th><th className="r">Amount</th></tr></thead>
              <tbody>
                {lines.map((l) => <LineRow key={l.id} line={l} inv={inv} open={open === l.position} onToggle={() => { setOpen(open === l.position ? null : l.position); markStep('line'); }} />)}
              </tbody>
            </table>
            <table className="ledger totals">
              <tbody>
                <tr><td>Subtotal</td><td className="r"><Money v={inv.subtotal} c={inv.currency} /></td></tr>
                {burns.map((b) => <tr key={b.position}><td>{b.source}<small>{b.kind === 'paid' ? 'Prepaid credit' : 'Promotional credit'}, valid to {fmtDate(b.expiresAt - 1)}</small></td><td className="r"><Money v={`-${b.amount}`} c={inv.currency} /></td></tr>)}
                {Number(inv.taxRate) > 0 && <tr><td>{inv.taxName} {inv.taxRate}%</td><td className="r"><Money v={inv.tax} c={inv.currency} /></td></tr>}
                <tr className="total"><td>Total</td><td className="r"><Money v={inv.total} c={inv.currency} /></td></tr>
                {inv.balanceApplied !== '0' && <tr><td>From account balance</td><td className="r"><Money v={`-${inv.balanceApplied}`} c={inv.currency} /></td></tr>}
                {inv.amountCredited !== '0' && <tr><td>Credit notes</td><td className="r"><Money v={`-${inv.amountCredited}`} c={inv.currency} /></td></tr>}
                {inv.amountPaid !== '0' && <tr><td>Paid{inv.paidAt && ` ${fmtDate(inv.paidAt)}`}</td><td className="r"><Money v={`-${inv.amountPaid}`} c={inv.currency} /></td></tr>}
                <tr className="total due"><td>Due</td><td className="r"><Money v={inv.due} c={inv.currency} /></td></tr>
              </tbody>
            </table>
            {creditNotes.map((n) => (
              <div className="credit-note" key={n.id}>
                <b className="num">{n.number}</b> {fmtDate(n.issuedAt)}: {n.reason}. <Money v={n.net} c={n.currency} />{n.tax !== '0' && <> plus <Money v={n.tax} c={n.currency} /> {inv.taxName}</>}
                {n.toBalance !== '0' && <>; <Money v={n.toBalance} c={n.currency} /> added to the account balance</>}.
              </div>
            ))}
            <footer className="sheet-foot">
              <p>Sample invoice from a fictional company. No payment is real.</p>
              <p className="seal" title={inv.seal}>{inv.sealed ? 'Unchanged since issue' : 'Changed since issue'}: <span className="num">{inv.seal.slice(0, 16)}</span></p>
            </footer>
          </article>
          <aside className="invoice-side no-print">
            <Section title="History"><ul className="plain-list">{timeline.map((t, i) => <li key={i}><span className={t.tone}>{t.text}</span><time>{fmtStamp(t.at)}</time></li>)}</ul></Section>
            {staff && (
              <Section title="Correct it">
                <div className="actions">
                  {inv.creditable !== '0' && <Btn onClick={() => setCrediting(true)}>Issue a credit note</Btn>}
                  {me.role === 'admin' && inv.status === 'open' && <Btn kind="danger" onClick={() => setVoiding(true)}>Void invoice</Btn>}
                </div>
                <p className="mute">Issued invoices are never edited.</p>
              </Section>
            )}
            {staff && (
              <Section title="Ledger">
                {entries.map((e) => (
                  <table className="ledger journal" key={e.id}>
                    <caption>{e.memo}<time>{fmtDate(e.at)}</time></caption>
                    <tbody>{e.postings.map((p) => <tr key={p.account} className={p.amount.startsWith('-') ? 'cr' : ''}><td>{p.account}</td><td className="r num">{p.amount.startsWith('-') ? '' : money(p.amount, e.currency)}</td><td className="r num">{p.amount.startsWith('-') ? money(p.amount.slice(1), e.currency) : ''}</td></tr>)}</tbody>
                  </table>
                ))}
              </Section>
            )}
          </aside>
          {crediting && <CreditDialog inv={inv} onClose={() => setCrediting(false)} />}
          {voiding && (
            <Dialog title={`Void ${inv.number}?`} onClose={() => setVoiding(false)}>
              <p>The customer will owe nothing for this invoice and its period will not be billed again. The record stays, marked void.</p>
              <div className="actions">
                <Btn kind="danger" run={async () => { await act(() => post(`invoices/${inv.id}/void`), 'Invoice voided'); setVoiding(false); }}>Void invoice</Btn>
                <Btn onClick={() => setVoiding(false)}>Keep it</Btn>
              </div>
            </Dialog>
          )}
        </div>
      )}
    </Await>
  );
}
