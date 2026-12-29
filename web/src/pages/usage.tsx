import { useEffect, useRef, useState } from 'react';
import { formatQty } from '../../../core/money.ts';
import type { LabReport, Scenario } from '../../../core/lab.ts';
import type { customerView, usageView } from '../../../core/reports.ts';
import { fmtDay, fmtRange, fmtStamp, fmtTime } from '../../../core/time.ts';
import type { Wire } from '../../../core/types.ts';
import { Bars, compact } from '../charts.tsx';
import { post, useApi } from '../client.ts';
import { A, Await, Btn, Empty, Money, Page, Rolling, Section, markStep, money, signed, useApp } from '../ui.tsx';
import type { View } from '../ui.tsx';
import type { Currency } from '../../../core/money.ts';

type Usage = View<typeof usageView>;
type Report = Wire<LabReport>;
type Customer = View<typeof customerView>;

const TESTS: { id: Scenario; name: string; about: string }[] = [
  { id: 'everything', name: 'Send everything at once', about: 'New, repeated, shuffled, late and altered events in one burst' },
  { id: 'duplicates', name: 'Repeat the last 25', about: 'Each one sent four more times' },
  { id: 'shuffled', name: 'Shuffle the order', about: '25 events from the last three days, in random order' },
  { id: 'late', name: 'Send late', about: 'Events for a month that is already invoiced' },
  { id: 'conflict', name: 'Reuse old ids', about: 'Known event ids with different quantities' },
];
const TIMING = { in_order: '', out_of_order: 'out of order', late: 'late' } as const;

function Proof({ r, currency }: { r: Report; currency: Currency }) {
  const o = r.outcomes;
  const rows: [string, number, string][] = [
    ['Counted', o.accepted, 'New events, each counted once'],
    ['of which out of order', o.outOfOrder, 'Placed by their own time, not arrival'],
    ['of which late', o.late, 'Belong to a month already invoiced'],
    ['Repeats ignored', o.duplicate, 'Same id, same contents'],
    ['Altered copies refused', o.conflict, 'Same id, different contents: the first stands'],
    ['Rejected', o.rejected, 'Could not be billed'],
  ];
  const right = r.meter.after === r.meter.expected && r.bill.after === r.bill.reference;
  return (
    <div className="proof" role="status">
      <p className="proof-line">
        <b className="num">{r.sent}</b> {r.sent === 1 ? 'delivery' : 'deliveries'} of <b className="num">{r.unique}</b> {r.unique === 1 ? 'event' : 'events'}. {right ? 'The bill is right.' : 'The bill is wrong.'}
      </p>
      <table className="ledger">
        <tbody>{rows.filter((x) => x[1] > 0).map(([n, v, why]) => <tr key={n} className={n.startsWith('of') ? 'sub' : ''}><td>{n}<small>{why}</small></td><td className="r num">{v}</td></tr>)}</tbody>
      </table>
      <table className="ledger match">
        <thead><tr><th>Check</th><th className="r">Meterly</th><th className="r">Separate count</th></tr></thead>
        <tbody>
          <tr><td>{r.meter.name} this month<small>Against the sender’s own tally</small></td><td className="r num">{formatQty(r.meter.after)}</td><td className="r num">{formatQty(r.meter.expected)}<Mark ok={r.meter.after === r.meter.expected} /></td></tr>
          <tr><td>Bill so far<small>Against pricing every raw event one by one</small></td><td className="r num">{money(r.bill.after, currency)}</td><td className="r num">{money(r.bill.reference, currency)}<Mark ok={r.bill.after === r.bill.reference} /></td></tr>
        </tbody>
      </table>
      {o.late > 0 && r.closed && (
        <p>{fmtRange(r.closed.start, r.closed.end)} was billed at {money(r.closed.billed, currency)} and now prices at <b className="num">{money(r.closed.corrected, currency)}</b>. That invoice stays as issued; the difference is settled when the next one is.</p>
      )}
    </div>
  );
}
const Mark = ({ ok }: { ok: boolean }) => <span className={ok ? 'mark good-text' : 'mark bad-text'}>{ok ? 'match' : 'differs'}</span>;

function Lab({ customer, onPick, all }: { customer: Usage['customers'][number]; onPick: (id: string) => void; all: Usage['customers'] }) {
  const { act } = useApp();
  const [report, setReport] = useState<Report | null>(null);
  const [streaming, setStreaming] = useState(false);
  const detail = useApi<Customer>(`customers/${customer.id}`);
  const busy = useRef(false);

  useEffect(() => {
    if (!streaming) return;
    const t = setInterval(async () => {
      // Skip a beat rather than queue up behind a slow one or run in a hidden tab.
      if (busy.current || document.hidden) return;
      busy.current = true;
      const ok = await act(() => post(`lab/normal`, { customerId: customer.id, count: 3 }));
      busy.current = false;
      if (!ok) setStreaming(false);
    }, 900);
    return () => clearInterval(t);
  }, [streaming, customer.id, act]);

  const run = async (id: Scenario): Promise<void> => {
    const r = await act(() => post<Report>(`lab/${id}`, { customerId: customer.id, count: 25 }));
    if (r) {
      setReport(r);
      if (id !== 'normal') markStep('chaos');
    }
  };
  const est = detail.data?.estimate;
  const meter = detail.data?.usage[0];
  const current = est?.lines.find((l) => l.kind === 'usage');
  return (
    <div className="lab">
      <div className="lab-meter">
        <label className="lab-pick">Customer{' '}
          <select value={customer.id} onChange={(e) => { setReport(null); onPick(e.target.value); }}>{all.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        </label>
        {est && current && (
          <>
            <p className="hero-label">{current.title}, {fmtRange(est.periodStart, est.periodEnd)}</p>
            <p className="hero"><Rolling v={BigInt(current.quantity)} format={formatQty} /></p>
            <p className="hero-note">Bill so far <b className="num"><Rolling v={BigInt(est.subtotal)} format={(v) => money(v, customer.currency)} /></b> before credits and tax</p>
          </>
        )}
        <Btn kind={streaming ? 'plain' : 'primary'} aria-pressed={streaming} onClick={() => setStreaming(!streaming)}>{streaming ? 'Stop live usage' : 'Start live usage'}</Btn>
        {meter && (
          <Bars label={`${meter.name} per day, last 30 days`} values={meter.days.map((d) => Number(d.value))} first={fmtDay(meter.days[0]!.day)} last={fmtDay(meter.days.at(-1)!.day)}
            tip={(i) => <><b>{fmtDay(meter.days[i]!.day)}</b><span className="num">{formatQty(meter.days[i]!.value)} {meter.unit}</span></>} />
        )}
      </div>
      <div className="lab-tests">
        <h2>Try to break the bill</h2>
        <ul>
          {TESTS.map((t) => (
            <li key={t.id}><Btn run={() => run(t.id)}>{t.name}</Btn><span>{t.about}</span></li>
          ))}
        </ul>
        {report ? <Proof r={report} currency={customer.currency} /> : <Empty>Send something. The result is checked two ways and shown here.</Empty>}
      </div>
    </div>
  );
}

export function UsagePage() {
  const { me, act } = useApp();
  const usage = useApi<Usage>('usage?limit=40');
  const [picked, setPicked] = useState('osprey');
  return (
    <Page title="Usage" lead="Events arrive repeated, late and out of order. The bill should not care.">
      <Await of={usage}>
        {(u) => (
          <div className="split usage">
            <div>
              {u.customers.length ? <Lab customer={u.customers.find((c) => c.id === picked) ?? u.customers[0]!} all={u.customers} onPick={setPicked} /> : <Empty>No customer has an active plan.</Empty>}
              <Section title="Waiting for the next invoice">
                {u.corrections.length === 0 ? <Empty>No billed month has changed since its invoice.</Empty> : (
                  <table className="ledger">
                    <thead><tr><th>Customer and month</th><th className="r wide-only">Billed</th><th className="r wide-only">Now prices at</th><th className="r">To settle</th></tr></thead>
                    <tbody>{u.corrections.map((c) => (
                      <tr key={c.periodId}>
                        <td><A to={`/customers/${c.customerId}`}>{c.customer}</A><small>{fmtRange(c.periodStart, c.periodEnd)}, {c.events} changed {c.events === 1 ? 'event' : 'events'}</small></td>
                        <td className="r wide-only"><Money v={c.billed} c={c.currency} /></td><td className="r wide-only"><Money v={c.corrected} c={c.currency} /></td>
                        <td className="r num">{signed(c.difference, c.currency)}<small>{BigInt(c.difference) < 0n ? 'credit note' : BigInt(c.difference) > 0n ? 'next invoice' : 'nothing to bill'}</small></td>
                      </tr>
                    ))}</tbody>
                  </table>
                )}
              </Section>
            </div>
            <aside className="tape" aria-label="Latest usage events">
              <header>
                <b>Meter tape</b>
                <span className="num">{formatQty(BigInt(u.totals.events))} events, {formatQty(BigInt(u.totals.duplicates))} repeats ignored</span>
              </header>
              <ol>
                {u.tape.map((e) => (
                  <li key={e.id} className={e.voided ? 'voided' : ''}>
                    <span className="num" title={fmtStamp(e.ts)}>{fmtDay(e.ts)} {fmtTime(e.ts)}</span>
                    <span>{e.customer}{TIMING[e.timing] && <em>{TIMING[e.timing]}</em>}{e.voided && <em>void</em>}</span>
                    <b className="num" title={`${formatQty(e.quantity)} ${e.unit}`}>{Number(e.quantity) >= 100000 ? compact(Number(e.quantity)) : formatQty(e.quantity)}<small> {e.quantity === '1' ? e.unit.replace(/s$/, '') : e.unit}</small></b>
                    {me.role === 'admin' && !e.voided && (
                      <button type="button" className="void-btn" aria-label={`Void event of ${formatQty(e.quantity)} ${e.unit} from ${e.customer}`} onClick={() => void act(() => post(`events/${encodeURIComponent(e.id)}/void`), 'Event voided')}>Void</button>
                    )}
                  </li>
                ))}
              </ol>
            </aside>
          </div>
        )}
      </Await>
    </Page>
  );
}
