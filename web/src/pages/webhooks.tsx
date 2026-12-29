import { useState } from 'react';
import { formatQty } from '../../../core/money.ts';
import type { StormReport } from '../../../core/lab.ts';
import type { webhooksView } from '../../../core/reports.ts';
import { fmtStamp } from '../../../core/time.ts';
import type { Wire } from '../../../core/types.ts';
import { post, useApi } from '../client.ts';
import { Await, Btn, Empty, Page, Section, Status, useApp } from '../ui.tsx';
import type { View } from '../ui.tsx';

type Hooks = View<typeof webhooksView>;
type Storm = Wire<StormReport>;

function StormPanel({ inbound }: { inbound: Hooks['inbound'] }) {
  const { act } = useApp();
  const [r, setR] = useState<Storm | null>(null);
  const same = r && r.cashBefore === r.cashAfter && r.dueBefore === r.dueAfter;
  return (
    <Section title="From the payment processor">
      <p>Processors resend webhooks, sometimes many times. Fire 200 at once: real ones repeated, some with altered amounts, some an hour old.</p>
      <div className="actions"><Btn kind="primary" run={async () => { const x = await act(() => post<Storm>('lab/storm', { size: 200 })); if (x) setR(x); }}>Send a webhook storm</Btn></div>
      {r && (
        <div className="proof" role="status">
          <p className="proof-line"><b className="num">{r.sent}</b> webhooks. {same ? 'Not one cent moved.' : 'Balances changed.'}</p>
          <table className="ledger"><tbody>
            <tr><td>Repeats ignored<small>Event id already handled</small></td><td className="r num">{r.duplicate}</td></tr>
            <tr><td>Forged, refused<small>Signature does not match the contents</small></td><td className="r num">{r.badSignature}</td></tr>
            <tr><td>Too old, refused<small>Signed more than five minutes ago</small></td><td className="r num">{r.stale}</td></tr>
            <tr><td>Payments applied<small>Nothing here was new</small></td><td className="r num">{r.applied}</td></tr>
          </tbody></table>
        </div>
      )}
      <ul className="hooks">
        {inbound.map((x) => (
          <li key={x.id}>
            <details>
              <summary><b>{x.type}</b><span className="num">{x.copies === 1 ? 'received once' : `received ${formatQty(BigInt(x.copies))} times, applied once`}</span><time>{fmtStamp(x.receivedAt)}</time></summary>
              <pre>{`meterly-signature: ${x.signature}\n\n${JSON.stringify(JSON.parse(x.body), null, 2)}`}</pre>
            </details>
          </li>
        ))}
      </ul>
    </Section>
  );
}

export function WebhooksPage() {
  const { me, act } = useApp();
  const got = useApi<Hooks>('webhooks');
  return (
    <Page title="Webhooks" lead="Signed messages in both directions. Each one counts once.">
      <Await of={got} rows={10}>
        {(h) => (
          <div className="split even">
            <StormPanel inbound={h.inbound} />
            <Section title="To your systems">
              <p>Every change is signed and sent. If your endpoint is down, Meterly waits 1, 5 and 30 minutes, then 2, 8 and 24 hours.</p>
              {h.mode === 'http' ? <p>Sending to <span className="id">{h.url}</span></p> : (
                <div className="seg" role="group" aria-label="Simulated endpoint">
                  {(['healthy', 'failing'] as const).map((m) => <button key={m} type="button" disabled={me.role !== 'admin'} aria-pressed={h.mode === m} onClick={() => void act(() => post('webhooks/endpoint', { mode: m }), m === 'failing' ? 'The endpoint now answers 503' : 'The endpoint answers again')}>{m === 'healthy' ? 'Endpoint is up' : 'Endpoint is down'}</button>)}
                </div>
              )}
              <p className="mute"><span className="num">{h.counts.delivered}</span> delivered, <span className="num">{h.counts.pending}</span> waiting, <span className="num">{h.counts.failed}</span> given up</p>
              {h.outbound.length === 0 && <Empty>Nothing sent yet.</Empty>}
              <ul className="hooks">
                {h.outbound.map((d) => (
                  <li key={d.id}>
                    <details>
                      <summary><b>{d.type}</b><Status s={d.status} /><time>{fmtStamp(d.createdAt)}</time></summary>
                      <ol className="tries">{d.attempts.map((t, i) => <li key={i}><span className={t.status < 300 && t.status > 0 ? 'good-text' : 'bad-text'}>{t.status || 'no answer'}</span> {fmtStamp(t.at)}</li>)}</ol>
                      <pre>{`${d.attempts.length ? `meterly-signature: ${d.attempts.at(-1)!.signature}\n\n` : ''}${JSON.stringify(JSON.parse(d.body), null, 2)}`}</pre>
                      {me.role === 'admin' && d.status !== 'delivered' && <Btn className="small" run={() => act(() => post(`webhooks/${d.id}/redeliver`), 'Sent again')}>Send again now</Btn>}
                    </details>
                  </li>
                ))}
              </ul>
            </Section>
          </div>
        )}
      </Await>
    </Page>
  );
}
