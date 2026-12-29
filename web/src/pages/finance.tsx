import { useEffect, useState } from 'react';
import { CURRENCIES, decText, minorToDec } from '../../../core/money.ts';
import type { financeView, journalView } from '../../../core/reports.ts';
import { fmtDate, fmtMonth, fmtStamp } from '../../../core/time.ts';
import { Movement, compact } from '../charts.tsx';
import { call, useApi } from '../client.ts';
import { Await, Btn, Money, Page, Section, markStep, money, signed, useApp } from '../ui.tsx';
import type { View } from '../ui.tsx';

type Finance = View<typeof financeView>;
type Journal = View<typeof journalView>;

const cell = (v: string): string => (/^[=+\-@\t]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `"'${v.replaceAll('"', '""')}"` : /[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
async function downloadJournal(): Promise<void> {
  const rows = await call<Journal>('GET', 'finance/journal?limit=5000');
  const lines = [['date', 'entry', 'type', 'memo', 'customer', 'account', 'currency', 'amount']];
  for (const e of [...rows].reverse()) for (const p of e.postings) lines.push([new Date(e.at).toISOString(), e.id, e.kind, e.memo, e.customer, p.account, e.currency, decText(minorToDec(BigInt(p.amount), e.currency))]);
  const url = URL.createObjectURL(new Blob([lines.map((l) => l.map(cell).join(',')).join('\n')], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'meterly-journal.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Checks({ checks }: { checks: Finance['checks'] }) {
  const good = checks.filter((c) => c.ok).length;
  return (
    <>
      <p className="proof-line"><b className="num">{good}</b> of <b className="num">{checks.length}</b> checks agree.</p>
      <ul className="checks">
        {checks.map((c) => (
          <li key={c.name}>
            <details open={!c.ok}>
              <summary><span className={c.ok ? 'good-text' : 'bad-text'}>{c.ok ? 'Agrees' : 'Differs'}</span><b>{c.name}</b></summary>
              <p>{c.detail}</p>
              <table className="ledger"><tbody>{c.sides.map((s) => <tr key={s.label}><td>{s.label}</td><td className="r num">{s.left}</td><td className="r num">{s.right}</td></tr>)}</tbody></table>
            </details>
          </li>
        ))}
      </ul>
    </>
  );
}

export function FinancePage() {
  const { act } = useApp();
  const got = useApi<Finance>('finance');
  const [limit, setLimit] = useState(8);
  const journal = useApi<Journal>(`finance/journal?limit=${limit}`);
  const loaded = got.data !== undefined;
  useEffect(() => {
    if (loaded) markStep('books');
  }, [loaded]);
  return (
    <Page title="Finance" lead="Contracted revenue, and proof that the books agree with everything else.">
      <Await of={got} rows={12}>
        {(f) => {
          const c = f.currency;
          const now = f.months.at(-1)!;
          const n = (v: string): number => Number(v) / 10 ** CURRENCIES[c].digits;
          return (
            <>
              <div className="split finance">
                <div>
                  <p className="hero-label">Contracted monthly revenue, {fmtMonth(now.month)}{now.partial && ' to date'}</p>
                  <p className="hero num">{money(now.closing, c)}</p>
                  <p className="hero-note">{now.closing === now.opening ? 'No change' : <b className="num">{signed(BigInt(now.closing) - BigInt(now.opening), c)}</b>} since the month began. Usage charges are not included.</p>
                  <p className="legend"><span className="key box accent">Added</span><span className="key box loss">Lost</span><span className="key box ink">Month end</span></p>
                  <Movement
                    label="Contracted monthly revenue by month: added, lost and closing" y={(v) => CURRENCIES[c].symbol + compact(v)}
                    months={f.months.map((m) => ({ label: fmtMonth(m.month).slice(0, 3), opening: n(m.opening), up: n(m.fresh) + n(m.expansion), down: n(m.contraction) + n(m.churn), closing: n(m.closing) }))}
                    tip={(i) => {
                      const m = f.months[i]!;
                      return <><b>{fmtMonth(m.month)}</b><span>Closed at <b className="num">{money(m.closing, c)}</b></span>{m.notes.map((x) => <span key={x}>{x}</span>)}</>;
                    }}
                  />
                  <div className="scroll-x" tabIndex={0} role="region" aria-label="Revenue movement by month">
                    <table className="ledger movement">
                      <thead><tr><th>Month</th><th className="r">New</th><th className="r">Expansion</th><th className="r">Contraction</th><th className="r">Left</th><th className="r">Closing</th><th className="r">Invoiced</th></tr></thead>
                      <tbody>
                        {f.months.map((m, i) => (
                          <tr key={m.month}><td>{fmtMonth(m.month)}</td>{[m.fresh, m.expansion, m.contraction, m.churn].map((v, k) => <td key={k} className="r num">{v === '0' ? <span className="mute">–</span> : money(v, c)}</td>)}<td className="r num strong">{money(m.closing, c)}</td><td className="r num">{money(f.billed[i]!.amount, c)}</td></tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="mute small-print">Other currencies are converted at fixed sample rates for this page only: {Object.entries(f.rates).filter(([k]) => k !== 'USD').map(([k, v]) => `1 ${k} = $${v}`).join(', ') || 'none in use'}. Invoices and ledgers stay in their own currency.</p>
                </div>
                <aside><Section title="Reconciliation"><Checks checks={f.checks} /></Section></aside>
              </div>
              <Section title="Trial balance">
                <div className="trials">
                  {f.trial.map((t) => (
                    <table className="ledger" key={t.currency}>
                      <thead><tr><th>{CURRENCIES[t.currency].name}</th><th className="r">Debit</th><th className="r">Credit</th></tr></thead>
                      <tbody>{t.rows.filter((r) => r.amount !== '0').map((r) => <tr key={r.account}><td>{r.account}</td><td className="r num">{r.amount.startsWith('-') ? '' : money(r.amount, t.currency)}</td><td className="r num">{r.amount.startsWith('-') ? money(r.amount.slice(1), t.currency) : ''}</td></tr>)}</tbody>
                      <tfoot><tr><td>Total</td>{[1n, -1n].map((s) => <td key={String(s)} className="r num">{money(t.rows.reduce((a, r) => (BigInt(r.amount) * s > 0n ? a + BigInt(r.amount) * s : a), 0n), t.currency)}</td>)}</tr></tfoot>
                    </table>
                  ))}
                </div>
              </Section>
            </>
          );
        }}
      </Await>
      <Section title="Journal" aside={<Btn className="small" run={() => act(downloadJournal, 'Journal downloaded')}>Download CSV</Btn>}>
        <Await of={journal}>
          {(rows) => (
            <>
              <div className="journal-list">
                {rows.map((e) => (
                  <table className="ledger journal" key={e.id}>
                    <caption>{e.memo}<small>{e.customer}</small><time title={fmtStamp(e.at)}>{fmtDate(e.at)}</time></caption>
                    <tbody>{e.postings.map((p) => <tr key={p.account} className={p.amount.startsWith('-') ? 'cr' : ''}><td>{p.account}</td><td className="r num">{p.amount.startsWith('-') ? '' : <Money v={p.amount} c={e.currency} />}</td><td className="r num">{p.amount.startsWith('-') ? <Money v={p.amount.slice(1)} c={e.currency} /> : ''}</td></tr>)}</tbody>
                  </table>
                ))}
              </div>
              {rows.length === limit && <Btn onClick={() => setLimit(limit + 24)}>Show older entries</Btn>}
            </>
          )}
        </Await>
      </Section>
    </Page>
  );
}
