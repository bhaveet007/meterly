import type { recoveryView } from '../../../core/reports.ts';
import { fmtDate, fmtDay } from '../../../core/time.ts';
import type { TestMethod } from '../../../core/types.ts';
import { post, useApi, useLive } from '../client.ts';
import { A, Await, Btn, Empty, Money, Page, Section, Status, markStep, money, useApp } from '../ui.tsx';
import type { View } from '../ui.tsx';
import { METHODS } from './account.tsx';
import { payInvoice } from './invoices.tsx';

type Recovery = View<typeof recoveryView>;
type Case = Recovery['active'][number];
const DAY = 86_400_000;

function Track({ c, now }: { c: Case; now: number }) {
  const end = c.schedule.at(-1)!;
  const pos = (t: number): number => Math.min(100, Math.max(0, ((t - c.startedAt) / (end - c.startedAt)) * 100));
  const tried = (at: number): boolean => c.attempts.some((x) => x.trigger === 'retry' && x.at === at);
  const stops = [c.startedAt, ...c.schedule];
  return (
    <div className="track" role="img" aria-label={`Day ${Math.floor((now - c.startedAt) / DAY)} of 21, ${c.retries} of 4 retries made`}>
      <i className="fill" style={{ width: `${pos(now)}%` }} />
      {stops.map((t, i) => (
        <span key={t} className={`stop ${i === 0 || tried(t) ? 'failed' : t <= now ? 'past' : ''}`} style={{ left: `${pos(t)}%` }}>
          <b>{i === 0 ? 'Failed' : i === stops.length - 1 ? 'Last try' : `Retry ${i}`}</b><small>{fmtDay(t)}</small>
        </span>
      ))}
      <span className="now" style={{ left: `${pos(now)}%` }} />
    </div>
  );
}

function CaseRow({ c, now }: { c: Case; now: number }) {
  const { act, toast } = useApp();
  const last = c.messages.at(-1);
  return (
    <article className="case">
      <header>
        <h3><A to={`/customers/${c.customerId}`}>{c.customer}</A></h3>
        <span><A className="num" to={`/invoices/${c.invoiceId}`}>{c.number}</A> <b><Money v={c.due} c={c.currency} /></b></span>
      </header>
      <Track c={c} now={now} />
      <div className="case-foot">
        <label>Test payment method{' '}
          <select value={c.testMethod} onChange={(e) => void act(() => post(`customers/${c.customerId}/method`, { method: e.target.value }), 'Test method changed')}>
            {(Object.keys(METHODS) as TestMethod[]).map((m) => <option key={m} value={m}>{METHODS[m]}</option>)}
          </select>
        </label>
        <div className="actions">
          <Btn kind="primary" run={async () => {
            const r = await act(() => post('clock/advance', { to: c.nextAt }));
            if (r) { markStep('clock'); toast(`The clock is now ${fmtDate(c.nextAt!)}. The retry has run.`); }
          }}>Skip to the next retry</Btn>
          <Btn run={() => payInvoice(act, toast, c.invoiceId)}>Try now</Btn>
        </div>
      </div>
      {last && <p className="sent"><span>Last message sent {fmtDay(last.at)}</span> “{last.subject}. {last.body}”</p>}
    </article>
  );
}

export function RecoveryPage() {
  const got = useApi<Recovery>('recovery');
  const clock = useApi<{ now: number }>('clock');
  useLive();
  return (
    <Page title="Recovery" lead="When a payment fails, Meterly retries after 3, 7, 14 and 21 days, then writes the invoice off and pauses the account.">
      <Await of={got}>
        {(r) => (
          <>
            <dl className="figures">
              <div><dt>Being retried</dt><dd className="num">{money(r.totals.atRisk, r.currency)}</dd></div>
              <div><dt>Recovered</dt><dd className="num">{money(r.totals.recovered, r.currency)}</dd></div>
              <div><dt>Written off</dt><dd className="num">{money(r.totals.lost, r.currency)}</dd></div>
            </dl>
            <Section title="In progress">
              {r.active.length === 0 && <Empty>No failed payments right now. Set a customer’s test method to fail and move the clock to their next invoice.</Empty>}
              {r.active.map((c) => <CaseRow key={c.id} c={c} now={clock.data?.now ?? c.startedAt} />)}
            </Section>
            <Section title="Closed">
              <table className="ledger rows">
                <thead><tr><th>Customer</th><th>Invoice</th><th className="r">Amount</th><th className="wide-only">Tries</th><th className="wide-only">Ended</th><th>Result</th></tr></thead>
                <tbody>{r.ended.map((c) => (
                  <tr key={c.id}><td>{c.customer}</td><td><A className="num" to={`/invoices/${c.invoiceId}`}>{c.number}</A></td><td className="r"><Money v={c.total} c={c.currency} /></td><td className="wide-only num">{c.attempts.length}</td><td className="wide-only">{fmtDate(c.endedAt!)}</td><td><Status s={c.status === 'exhausted' && c.invoiceStatus === 'paid' ? 'paid' : c.status} /></td></tr>
                ))}</tbody>
              </table>
            </Section>
          </>
        )}
      </Await>
    </Page>
  );
}
