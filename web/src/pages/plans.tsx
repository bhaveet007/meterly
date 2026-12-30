import { region } from '../../../core/region.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CURRENCIES, dec, decText, divRound, formatQty, mulInt } from '../../../core/money.ts';
import type { Currency, RoundingMode } from '../../../core/money.ts';
import { PER, isUsage, rateUsage } from '../../../core/pricing.ts';
import type { Component, Tier, UsageComponent } from '../../../core/pricing.ts';
import type { plansView, previewPlan } from '../../../core/reports.ts';
import { fmtDate, fmtRange } from '../../../core/time.ts';
import { LineChart, compact } from '../charts.tsx';
import { ApiError, post, useApi, useLive } from '../client.ts';
import { Await, Btn, Dialog, Empty, Field, Page, Rolling, Section, markStep, money, signed, useApp } from '../ui.tsx';
import type { View } from '../ui.tsx';

type Plans = View<typeof plansView>;
type Plan = Plans['plans'][number];
type Preview = View<typeof previewPlan>;

const KINDS: Record<Component['kind'], { name: string; about: string }> = {
  flat: { name: 'Flat fee', about: 'The same amount every month' },
  seat: { name: 'Per seat', about: 'A price for each person' },
  tiered: { name: 'Tiered', about: 'Each band of usage has its own price' },
  volume: { name: 'Volume', about: 'Total usage sets one price for every unit' },
  overage: { name: 'Overage', about: 'An allowance, then a price per unit' },
  credits: { name: 'Prepaid credits', about: 'Paid up front, spent on usage' },
  minimum: { name: 'Minimum commitment', about: 'Tops the bill up to a floor' },
};
const ROUND: Record<RoundingMode, string> = { 'half-even': 'Half to even (bankers’)', 'half-up': 'Half up', up: 'Always up', down: 'Always down' };

/** Scale a decimal price by a percentage and keep one more digit than it was quoted with. */
function scaled(base: string, percent: number): string {
  const b = dec(base);
  const s = Math.min(8, b.s + 1);
  const x = mulInt(b, BigInt(percent));
  if (percent === 100) return base;
  const [whole, frac = ''] = decText({ c: divRound(x.c * 10n ** BigInt(s), 10n ** BigInt(x.s + 2), 'half-up'), s }).split('.');
  // Keep the look of the published price: 2.40 moves to 2.50, not 2.5.
  return b.s || frac ? `${whole}.${frac.padEnd(Math.max(b.s, 1), '0')}` : whole!;
}
const percentOf = (base: string, now: string): number => {
  try {
    return Math.round((Number(now) / Number(base)) * 100);
  } catch {
    return 100;
  }
};

function PriceField(p: { label: string; value: string; base: string | undefined; currency: Currency; suffix: string; error: boolean; readOnly: boolean; onChange: (v: string) => void }) {
  const canSlide = p.base !== undefined && Number(p.base) > 0;
  return (
    <div className={`price ${p.base !== undefined && p.base !== p.value ? 'changed' : ''}`}>
      <label>
        <span className="sr">{p.label}</span>
        <span className="symbol" aria-hidden="true">{CURRENCIES[p.currency].symbol}</span>
        <input
          className="num" inputMode="decimal" value={p.value} readOnly={p.readOnly} aria-invalid={p.error || undefined}
          style={{ width: `${Math.max(3, p.value.length + 0.6)}ch` }} onChange={(e) => p.onChange(e.target.value.trim())}
        />
        <span className="suffix">{p.suffix}</span>
      </label>
      {canSlide && !p.readOnly && (
        <input
          type="range" min={0} max={300} step={5} aria-label={`${p.label}, as a share of the published price`} aria-valuetext={`${percentOf(p.base!, p.value)}%`}
          value={Math.min(300, percentOf(p.base!, p.value) || 0)} onChange={(e) => p.onChange(scaled(p.base!, Number(e.target.value)))}
        />
      )}
    </div>
  );
}

function ChargeEditor(p: { c: Component; base: Component | undefined; currency: Currency; meters: Plans['meters']; error: ApiError | null; readOnly: boolean; onChange: (c: Component) => void; onRemove: () => void }) {
  const { c, base, currency, readOnly } = p;
  const bad = (field: string): boolean => p.error?.field === `${c.id}.${field}`;
  const set = (patch: object): void => p.onChange({ ...c, ...patch } as Component);
  const price = (label: string, field: string, value: string, published: string | undefined, suffix: string, on: (v: string) => void) => (
    <PriceField key={field} label={`${c.name}: ${label}`} value={value} base={published} currency={currency} suffix={suffix} error={bad(field)} readOnly={readOnly} onChange={on} />
  );
  const same = base?.kind === c.kind ? base : undefined;
  const meter = isUsage(c) ? p.meters.find((m) => m.id === c.meterId) : undefined;
  const per = isUsage(c) ? `per ${c.per === '1' ? '' : `${formatQty(c.per)} `}${meter?.unit ?? 'units'}` : '';
  const tiers = c.kind === 'tiered' || c.kind === 'volume' ? c.tiers : null;
  const baseTiers = same && 'tiers' in same ? same.tiers : [];
  const setTier = (i: number, patch: Partial<Tier>): void => set({ tiers: tiers!.map((t, k) => (k === i ? { ...t, ...patch } : t)) });

  return (
    <li className="charge">
      <div className="charge-head">
        <input className="charge-name" aria-label="Name of this charge" value={c.name} readOnly={readOnly} maxLength={60} onChange={(e) => set({ name: e.target.value })} />
        <span className="kind" title={KINDS[c.kind].about}>{KINDS[c.kind].name}</span>
        {!readOnly && <button type="button" className="btn quiet small" onClick={p.onRemove} aria-label={`Remove ${c.name}`}>Remove</button>}
      </div>
      {isUsage(c) && !readOnly && (
        <div className="charge-meter">
          <label>Meter{' '}
            <select value={c.meterId} onChange={(e) => set({ meterId: e.target.value })}>
              {p.meters.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </label>
          <label>Priced per{' '}
            <select value={c.per} onChange={(e) => set({ per: e.target.value })}>
              {PER.map((x) => <option key={x} value={x}>{formatQty(x)}</option>)}
            </select>
          </label>
          {(c.kind === 'tiered' || c.kind === 'volume') && (
            <label>Model{' '}
              <select value={c.kind} onChange={(e) => set({ kind: e.target.value })}>
                <option value="tiered">Tiered</option>
                <option value="volume">Volume</option>
              </select>
            </label>
          )}
        </div>
      )}
      {c.kind === 'flat' && price('monthly price', 'amount', c.amount, same?.kind === 'flat' ? same.amount : undefined, 'a month', (amount) => set({ amount }))}
      {c.kind === 'minimum' && price('commitment', 'amount', c.amount, same?.kind === 'minimum' ? same.amount : undefined, 'a month, at least', (amount) => set({ amount }))}
      {c.kind === 'seat' && (
        <>
          {price('price per seat', 'unit', c.unit, same?.kind === 'seat' ? same.unit : undefined, 'per seat a month', (unit) => set({ unit }))}
          <label className="inline">Seats included <input className="num" type="number" min={0} value={c.included} readOnly={readOnly} onChange={(e) => set({ included: Number(e.target.value) })} /></label>
        </>
      )}
      {c.kind === 'overage' && (
        <>
          <label className="inline">Included <input className="num" inputMode="numeric" value={c.included} readOnly={readOnly} aria-invalid={bad('included') || undefined} onChange={(e) => set({ included: e.target.value.replace(/\D/g, '') })} /> {meter?.unit}</label>
          {price('price above the allowance', 'unit', c.unit, same?.kind === 'overage' ? same.unit : undefined, `${per} after that`, (unit) => set({ unit }))}
        </>
      )}
      {c.kind === 'credits' && (
        <>
          {price('price of the pack', 'price', c.price, same?.kind === 'credits' ? same.price : undefined, 'paid up front', (v) => set({ price: v }))}
          {price('bonus credit', 'bonus', c.bonus, same?.kind === 'credits' ? same.bonus : undefined, 'bonus credit', (bonus) => set({ bonus }))}
          <label className="inline">Valid for <input className="num" type="number" min={1} max={24} value={c.periods} readOnly={readOnly} onChange={(e) => set({ periods: Number(e.target.value) })} /> months</label>
        </>
      )}
      {tiers && (
        <ol className="tiers">
          {tiers.map((t, i) => (
            <li key={i}>
              <span className="tier-range num">
                {t.upTo === null ? (i ? `Above ${formatQty(tiers[i - 1]!.upTo ?? '0')}` : 'Every unit') : (
                  <>Up to <input inputMode="numeric" aria-label={`${c.name}: tier ${i + 1} ends at`} aria-invalid={bad(`tiers.${i}.upTo`) || undefined} value={/^\d+$/.test(t.upTo) ? formatQty(t.upTo) : t.upTo} readOnly={readOnly} onChange={(e) => setTier(i, { upTo: e.target.value.replace(/\D/g, '') })} /></>
                )}
              </span>
              {price(`tier ${i + 1} price`, `tiers.${i}.unit`, t.unit, baseTiers[i]?.unit, per, (unit) => setTier(i, { unit }))}
            </li>
          ))}
          {!readOnly && (
            <li className="tier-tools">
              {tiers.length < 8 && <button type="button" className="btn quiet small" onClick={() => {
                const last = tiers.at(-1)!;
                const from = tiers.at(-2)?.upTo ?? '1000';
                set({ tiers: [...tiers.slice(0, -1), { upTo: (BigInt(from || '0') * (tiers.length > 1 ? 2n : 1n) + (from ? 0n : 1000n)).toString(), unit: last.unit }, last] });
              }}>Add a tier</button>}
              {tiers.length > 1 && <button type="button" className="btn quiet small" onClick={() => set({ tiers: [...tiers.slice(0, -2), { ...tiers.at(-2)!, upTo: null }] })}>Drop the last tier</button>}
            </li>
          )}
        </ol>
      )}
      {p.error?.field.split('.')[0] === c.id && <p className="bad-text" role="alert">{p.error.message}</p>}
    </li>
  );
}

function blank(kind: Component['kind'], meters: Plans['meters'], used: Component[]): Component {
  let n = 1;
  while (used.some((c) => c.id === `c${n}`)) n++;
  const id = `c${n}`;
  const name = KINDS[kind].name;
  const taken = new Set(used.filter(isUsage).map((c) => c.meterId));
  const meterId = (meters.find((m) => !taken.has(m.id)) ?? meters[0]!).id;
  switch (kind) {
    case 'flat': return { id, kind, name, amount: '25' };
    case 'minimum': return { id, kind, name, amount: '500' };
    case 'seat': return { id, kind, name, unit: '15', included: 0 };
    case 'credits': return { id, kind, name, price: '200', bonus: '20', periods: 2 };
    case 'overage': return { id, kind, name, meterId, per: '1000', included: '10000', unit: '0.5' };
    case 'tiered':
    case 'volume': return { id, kind, name, meterId, per: '1000', tiers: [{ upTo: '100000', unit: '0.8' }, { upTo: null, unit: '0.5' }] };
  }
}

function Curve({ published, draft, preview, currency, unit }: { published: UsageComponent | undefined; draft: UsageComponent; preview: Preview; currency: Currency; unit: string }) {
  const points = preview.rows.flatMap((r) => r.usage.filter((u) => u.componentId === draft.id).map((u) => ({ name: r.name, q: Number(u.quantity) })));
  const top = Math.max(1000, ...points.map((x) => x.q)) * 1.2;
  const xs = Array.from({ length: 49 }, (_, i) => Math.round((top * i) / 48));
  const cost = (c: UsageComponent, q: number): number => Number(decText(rateUsage(c, BigInt(q)).amount));
  const safe = (c: UsageComponent): number[] | null => {
    try {
      return xs.map((q) => cost(c, q));
    } catch {
      return null;
    }
  };
  const after = safe(draft);
  const before = published ? safe(published) : null;
  if (!after) return null;
  const sym = CURRENCIES[currency].symbol;
  const digits = CURRENCIES[currency].digits;
  const show = (v: number): string => sym + v.toLocaleString(region.locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return (
    <>
      <p className="legend"><span className="key accent">Your draft</span>{before && <span className="key ink">Published</span>}<span className="key dots">Sample customers</span></p>
      <LineChart
        label={`Monthly cost of ${draft.name} as usage grows, draft against published`} xs={xs}
        series={[...(before ? [{ name: 'Published', tone: 'ink' as const, values: before }] : []), { name: 'Draft', tone: 'accent' as const, values: after }]}
        dots={points.map((x) => ({ x: x.q, y: cost(draft, x.q), name: x.name }))}
        x={(v) => `${compact(v)} ${v ? unit : ''}`} y={(v) => sym + compact(v)}
        tip={(i) => (
          <>
            <b className="num">{formatQty(BigInt(xs[i]!))} {unit}</b>
            <span>Draft <b className="num">{show(after[i]!)}</b></span>
            {before && <span>Published <b className="num">{show(before[i]!)}</b></span>}
          </>
        )}
      />
    </>
  );
}

function Impact({ preview, plan, draft, meters }: { preview: Preview | null; plan: Plan; draft: Component[]; meters: Plans['meters'] }) {
  const usage = draft.filter(isUsage);
  const [picked, setPicked] = useState('');
  const shown = usage.find((c) => c.id === picked) ?? usage.find((c) => c.name === 'Tokens') ?? usage[0];
  if (!preview) return <div className="skeleton" aria-busy="true"><i className="tall" /><i /><i /><i /></div>;
  const delta = BigInt(preview.after) - BigInt(preview.before);
  const moves = preview.rows.map((r) => ({ ...r, d: BigInt(r.after) - BigInt(r.before) }));
  const biggest = moves.reduce((m, r) => (r.d < 0n ? (-r.d > m ? -r.d : m) : r.d > m ? r.d : m), 1n);
  const share = preview.before === '0' ? null : Number((delta * 1000n) / BigInt(preview.before)) / 10;
  return (
    <>
      <p className="hero-label">Revenue from {preview.rows.length} sample {preview.rows.length === 1 ? 'customer' : 'customers'}, one month</p>
      <p className={`hero ${delta < 0n ? 'loss' : ''}`} aria-live="polite">
        <Rolling v={BigInt(preview.after)} format={(v) => money(v, plan.currency)} />
      </p>
      <p className="hero-note">
        {delta === 0n ? `Same as published. Move a price to see it change.` : (
          <><b className="num">{signed(delta, plan.currency)}</b>{share !== null && ` (${share > 0 ? '+' : ''}${share.toFixed(1)}%)`} against {money(preview.before, plan.currency)} today</>
        )}
      </p>
      {preview.rows.length === 0 ? <Empty>No sample customer is on this plan yet, so there is nothing to price again.</Empty> : (
        <table className="ledger impact">
          <thead><tr><th>Customer</th><th className="r wide-only">Published</th><th className="r">Draft</th><th className="r">Change</th></tr></thead>
          <tbody>
            {moves.map((r) => {
              const pct = Number((r.d * 100n) / biggest);
              return (
                <tr key={r.customerId}>
                  <td>{r.name}<small>{fmtRange(r.periodStart, r.periodEnd)}</small></td>
                  <td className="r num wide-only">{money(r.before, plan.currency)}</td>
                  <td className="r num">{money(r.after, plan.currency)}</td>
                  <td className="r num change">
                    {r.d === 0n ? <span className="mute">no change</span> : signed(r.d, plan.currency)}
                    <i className={pct < 0 ? 'down' : 'up'} style={{ width: `${Math.abs(pct)}%` }} />
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot><tr><td>Total</td><td className="r num wide-only">{money(preview.before, plan.currency)}</td><td className="r num">{money(preview.after, plan.currency)}</td><td className="r num">{signed(delta, plan.currency)}</td></tr></tfoot>
        </table>
      )}
      {shown && (
        <Section title="Cost as usage grows" aside={usage.length > 1 && (
          <select aria-label="Charge to draw" value={shown.id} onChange={(e) => setPicked(e.target.value)}>{usage.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        )}>
          <Curve draft={shown} published={(plan.current.components as Component[]).filter(isUsage).find((c) => c.id === shown.id)} preview={preview} currency={plan.currency} unit={meters.find((m) => m.id === shown.meterId)?.unit ?? 'units'} />
        </Section>
      )}
    </>
  );
}

function Designer({ plan, meters }: { plan: Plan; meters: Plans['meters'] }) {
  const { me, act } = useApp();
  const { version } = useLive();
  const readOnly = me.role !== 'admin';
  const published = plan.current.components as Component[];
  const [draft, setDraft] = useState(published);
  const [rounding, setRounding] = useState<RoundingMode>(plan.current.rounding);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [asking, setAsking] = useState(false);
  const dirty = useMemo(() => JSON.stringify([draft, rounding]) !== JSON.stringify([published, plan.current.rounding]), [draft, rounding, published, plan]);

  // Only the newest draft is priced; answers to older ones are dropped.
  const latest = useRef(0);
  useEffect(() => {
    if (readOnly) return;
    const mine = ++latest.current;
    post<Preview>(`plans/${plan.id}/preview`, { components: draft, rounding }).then(
      (r) => {
        if (mine !== latest.current) return;
        setPreview(r);
        setError(null);
      },
      (e: ApiError) => mine === latest.current && setError(e),
    );
  }, [draft, rounding, plan.id, plan.current.id, version, readOnly]);

  const change = (next: Component[]): void => {
    setDraft(next);
    markStep('price');
  };
  const missing = (Object.keys(KINDS) as Component['kind'][]).filter((k) =>
    k === 'flat' ? true : k === 'seat' || k === 'credits' || k === 'minimum' ? !draft.some((c) => c.kind === k) : draft.filter(isUsage).length < meters.length);

  return (
    <div className="split designer">
      <div>
        <p className="plan-line">
          {plan.tagline}. Version {plan.current.version}, published {fmtDate(plan.current.publishedAt)}. Priced in {plan.currency}.
        </p>
        <ol className="charges">
          {draft.map((c, i) => (
            <ChargeEditor key={c.id} c={c} base={published.find((x) => x.id === c.id)} currency={plan.currency} meters={meters} error={error} readOnly={readOnly}
              onChange={(n) => change(draft.map((x, k) => (k === i ? n : x)))} onRemove={() => change(draft.filter((_, k) => k !== i))} />
          ))}
        </ol>
        {error && !draft.some((c) => c.id === error.field.split('.')[0]) && <p className="bad-text" role="alert">{error.message}</p>}
        {!readOnly && (
          <div className="designer-foot">
            <label>Add a charge{' '}
              <select value="" onChange={(e) => e.target.value && change([...draft, blank(e.target.value as Component['kind'], meters, draft)])}>
                <option value="">Choose…</option>
                {missing.map((k) => <option key={k} value={k}>{KINDS[k].name}: {KINDS[k].about.toLowerCase()}</option>)}
              </select>
            </label>
            <label>Rounding{' '}
              <select value={rounding} onChange={(e) => setRounding(e.target.value as RoundingMode)}>
                {(Object.keys(ROUND) as RoundingMode[]).map((m) => <option key={m} value={m}>{ROUND[m]}</option>)}
              </select>
            </label>
          </div>
        )}
        {!readOnly && preview && (
          <p className="mini-impact" aria-hidden="true">
            <span>One month</span><b className="num">{money(preview.after, plan.currency)}</b>
            <span className="num">{preview.after === preview.before ? 'no change' : signed(BigInt(preview.after) - BigInt(preview.before), plan.currency)}</span>
          </p>
        )}
        <Section title="Versions">
          <ul className="plain-list">
            {[...plan.versions].reverse().map((v) => <li key={v.id}><span>Version {v.version}{v.note && `: ${v.note}`}</span><time>{fmtDate(v.publishedAt)}</time></li>)}
          </ul>
        </Section>
      </div>
      <aside className="impact-side">
        {readOnly ? (
          <Section title="On this plan">
            {plan.customers.length ? <ul className="plain-list">{plan.customers.map((n) => <li key={n}>{n}</li>)}</ul> : <Empty>No customers yet.</Empty>}
            <p className="mute">Support can read prices. A finance admin changes them.</p>
          </Section>
        ) : (
          <div className="sticky">
            <Impact preview={preview} plan={plan} draft={draft} meters={meters} />
            <div className="actions publish">
              <Btn kind="primary" disabled={!dirty || !!error} onClick={() => setAsking(true)}>Publish these prices</Btn>
              <Btn disabled={!dirty} onClick={() => { setDraft(published); setRounding(plan.current.rounding); }}>Undo changes</Btn>
            </div>
          </div>
        )}
      </aside>
      {asking && (
        <Dialog title={`Publish ${plan.name}, version ${plan.current.version + 1}`} onClose={() => setAsking(false)}>
          <p>Existing customers move to these prices when their next billing period starts. Invoices already issued stay as they are.</p>
          <div className="actions">
            <Btn kind="primary" run={async () => {
              if (await act(() => post(`plans/${plan.id}/publish`, { components: draft, rounding }), 'Prices published')) setAsking(false);
            }}>Publish</Btn>
            <Btn onClick={() => setAsking(false)}>Keep editing</Btn>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function NewPlan({ from, onClose, onMade }: { from: Plan; onClose: () => void; onMade: (id: string) => void }) {
  const { act } = useApp();
  const [name, setName] = useState('');
  const [currency, setCurrency] = useState<Currency>(from.currency);
  return (
    <Dialog title="New plan" onClose={onClose}>
      <form onSubmit={async (e) => {
        e.preventDefault();
        const r = await act(() => post<{ id: string }>('plans', { name, tagline: `Based on ${from.name}`, currency, components: from.current.components }), 'Plan created');
        if (r) onMade(r.id);
      }}>
        <Field label="Name">{(id) => <input id={id} value={name} maxLength={40} required autoFocus onChange={(e) => setName(e.target.value)} />}</Field>
        <Field label="Currency" hint={`Starts with the charges from ${from.name}. The numbers are copied, not converted.`}>
          {(id, d) => <select id={id} aria-describedby={d} value={currency} onChange={(e) => setCurrency(e.target.value as Currency)}>{(Object.keys(CURRENCIES) as Currency[]).map((c) => <option key={c} value={c}>{CURRENCIES[c].name} ({c})</option>)}</select>}
        </Field>
        <div className="actions"><button className="btn primary">Create plan</button></div>
      </form>
    </Dialog>
  );
}

export function PlansPage() {
  const { me } = useApp();
  const plans = useApi<Plans>('plans');
  const [picked, setPicked] = useState('');
  const [making, setMaking] = useState(false);
  return (
    <Page title="Plans" lead={me.role === 'admin' ? 'Change a price and see what last month would have earned.' : 'What each plan charges.'}>
      <Await of={plans}>
        {({ plans: all, meters }) => {
          const plan = all.find((p) => p.id === picked) ?? all[0]!;
          return (
            <>
              <div className="tabs" role="group" aria-label="Plan">
                {all.map((p) => (
                  <button key={p.id} type="button" aria-pressed={p.id === plan.id} onClick={() => setPicked(p.id)}>
                    <b>{p.name}</b><small>{p.customers.length} {p.customers.length === 1 ? 'customer' : 'customers'}, {p.currency}</small>
                  </button>
                ))}
                {me.role === 'admin' && <button type="button" className="new" onClick={() => setMaking(true)}>New plan</button>}
              </div>
              <Designer key={`${plan.id}/${plan.current.id}`} plan={plan} meters={meters} />
              {making && <NewPlan from={plan} onClose={() => setMaking(false)} onMade={(id) => { setPicked(id); setMaking(false); }} />}
            </>
          );
        }}
      </Await>
    </Page>
  );
}
