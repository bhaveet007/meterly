import { Component, StrictMode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/source-serif-4/opsz.css';
import '@fontsource-variable/source-serif-4/wght-italic.css';
import '@fontsource-variable/hanken-grotesk';
import './styles.css';
import type { Role } from '../../core/api.ts';
import type { clockView } from '../../core/reports.ts';
import { formatMinor, formatPrice } from '../../core/money.ts';
import { HOME, TENANTS, cents, price } from '../../core/seed.ts';
import { Where } from './Where.tsx';
import { fmtDate, fmtTime } from '../../core/time.ts';
import { SERVER, call, post, readStore, resetDemo, setToken, useApi, useLive, writeStore } from './client.ts';
import { A, App, Btn, Dialog, Page, Rosette, go, markStep, useAction, useApp, usePath, useSteps } from './ui.tsx';
import type { Me, StepId, View } from './ui.tsx';
import { AccountPage, CustomersPage } from './pages/account.tsx';
import { FinancePage } from './pages/finance.tsx';
import { InvoicePage, InvoicesPage } from './pages/invoices.tsx';
import { PlansPage } from './pages/plans.tsx';
import { RecoveryPage } from './pages/recovery.tsx';
import { UsagePage } from './pages/usage.tsx';
import { WebhooksPage } from './pages/webhooks.tsx';

const NAV: { to: string; name: string; roles: Role[] }[] = [
  { to: '/plans', name: 'Plans', roles: ['admin', 'support'] },
  { to: '/usage', name: 'Usage', roles: ['admin', 'support'] },
  { to: '/account', name: 'Account', roles: ['customer'] },
  { to: '/invoices', name: 'Invoices', roles: ['admin', 'support', 'customer'] },
  { to: '/customers', name: 'Customers', roles: ['admin', 'support'] },
  { to: '/recovery', name: 'Recovery', roles: ['admin', 'support'] },
  { to: '/finance', name: 'Finance', roles: ['admin'] },
  { to: '/webhooks', name: 'Webhooks', roles: ['admin', 'support'] },
];
const ROLE: Record<Role, { name: string; does: string }> = {
  admin: { name: 'Finance admin', does: 'Design prices, correct invoices, close the books' },
  support: { name: 'Support agent', does: 'Trace a bill, retry a payment, give small credits' },
  customer: { name: 'Customer', does: 'See usage, credits and invoices, and pay' },
};
const home = (r: Role): string => (r === 'customer' ? '/account' : r === 'support' ? '/usage' : '/plans');

// ── Theme ──
type Theme = 'light' | 'dark' | '';
function useTheme(): [Theme, () => void] {
  const [t, setT] = useState<Theme>(() => readStore('meterly-theme') as Theme);
  const flip = useCallback(() => {
    const dark = t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset['theme'] = next;
    writeStore('meterly-theme', next);
    setT(next);
  }, [t]);
  return [t, flip];
}

function HowItWorks({ onClose }: { onClose: () => void }) {
  return (
    <Dialog title="How this demo works" onClose={onClose}>
      {SERVER ? <p>This copy talks to the Node server, which keeps its books in PostgreSQL.</p> : <p><b>This demo runs the backend in your browser. The repository has the server version.</b> Both run the same billing code behind the same requests. Here it works in a background thread and saves to this browser only; nothing you do leaves your device.</p>}
      <ul>
        <li>Every company, person and amount is fictional sample data.</li>
        <li>The payment processor and the webhook endpoint are simulators. There is no card form and no real money.</li>
        <li>Time is a test clock. It moves when you move it, and sample customers keep using the product as it does.</li>
        <li>Roles are checked by the backend, not only hidden on screen.</li>
      </ul>
    </Dialog>
  );
}
const Credits = () => (
  <p className="credits no-print">
    <a href="https://bhaveet007.github.io">Built by Bhaveet Kumar</a>
    <a href="mailto:bhaveetkumar0@gmail.com">Work with me</a>
  </p>
);

// ── Sign in ──
/** The example invoice, in the visitor's currency. */
const art = (hundredths: string): string => formatMinor(cents(BigInt(hundredths)), HOME);
function SignIn({ onHow, flip }: { onHow: () => void; flip: () => void }) {
  const [tenant, setTenant] = useState<string>(TENANTS[0].id);
  const [error, setError] = useState('');
  const enter = async (role: Role): Promise<void> => {
    try {
      setError('');
      const { token } = await post<{ token: string }>('session', { role, tenantId: tenant });
      go(home(role), true);
      setToken(token);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Sign in did not work. Try again.');
    }
  };
  return (
    <main className="signin">
      <div className="signin-form">
        <p className="wordmark">Meterly</p>
        <h1>Usage billing that can show its working.</h1>
        <p className="lead">Meter events, price them, invoice them and collect. Every line on every bill traces back to the events behind it.</p>
        <div className="roles">
          {(Object.keys(ROLE) as Role[]).map((r) => (
            <Btn key={r} kind={r === 'admin' ? 'primary' : 'plain'} run={() => enter(r)}><b>Explore as {ROLE[r].name.toLowerCase()}</b><small>{ROLE[r].does}</small></Btn>
          ))}
        </div>
        <label className="workspace">Sample company{' '}
          <select value={tenant} onChange={(e) => setTenant(e.target.value)}>{TENANTS.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
        </label>
        <Where />
        {error && <p className="bad-text" role="alert">{error}</p>}
        <p className="mute">No password and no account. Sample data only.</p>
        <p className="signin-links"><button type="button" className="link" onClick={onHow}>How this demo works</button><button type="button" className="link" onClick={flip}>Switch light or dark</button></p>
        <Credits />
      </div>
      <div className="signin-art" aria-hidden="true">
        <div className="sheet specimen">
          <Rosette seed="specimen" />
          <header className="sheet-head"><div><p className="seller">Halden Inference</p><p>Sample invoice</p></div><p className="num">HAL-00000</p></header>
          <table className="ledger lines"><tbody>
            <tr><td>Platform<small>31 of 31 days</small></td><td className="r num">{art('4900')}</td></tr>
            <tr><td>API requests<small>682,000 at {formatPrice(price('0.40'), HOME)} per 1,000 after 100,000</small></td><td className="r num">{art('23280')}</td></tr>
            <tr><td>Tokens<small>291,400,000 across two tiers</small></td><td className="r num">{art('55452')}</td></tr>
          </tbody><tfoot><tr><td>Total</td><td className="r num">{art('83632')}</td></tr></tfoot></table>
        </div>
      </div>
    </main>
  );
}

// ── Test clock ──
function Clock() {
  const { me, act, toast } = useApp();
  const clock = useApi<View<typeof clockView>>('clock');
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: Event): void => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) {
        setOpen(false);
        if (e instanceof KeyboardEvent) button.current?.focus();
      }
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  const move = (body: object) => async (): Promise<void> => {
    const r = await act(() => post<{ now: number; invoices: number; attempts: number }>('clock/advance', body));
    if (!r) return;
    markStep('clock');
    const did = [r.invoices && `${r.invoices} ${r.invoices === 1 ? 'invoice' : 'invoices'} issued`, r.attempts && `${r.attempts} ${r.attempts === 1 ? 'payment' : 'payments'} tried`].filter(Boolean).join(', ');
    toast(`It is now ${fmtDate(r.now)}. ${did ? `${did}.` : 'Nothing was due.'}`);
  };
  const c = clock.data;
  return (
    <div className="clock" ref={box}>
      <button ref={button} type="button" className="clock-face" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
        <small>Test clock</small><span className="num">{c ? <>{fmtDate(c.now)} <i>{fmtTime(c.now)}</i></> : '…'}</span>
      </button>
      {open && c && (
        <div className="popover" role="dialog" aria-label="Move the test clock">
          <p>Skip ahead. Invoices, retries and webhooks run at their own times on the way.</p>
          <div className="actions">
            <Btn run={move({ days: 1 })}>1 day</Btn><Btn run={move({ days: 7 })}>1 week</Btn><Btn kind="primary" run={move({ months: 1 })}>1 month</Btn>
          </div>
          {c.next.length > 0 && (
            <><h3>Coming up</h3>
              <ul className="plain-list">{c.next.map((n, i) => <li key={i}><button type="button" className="link" onClick={() => void move({ to: n.at })()}>{n.label}{n.customer && `: ${n.customer}`}</button><time>{fmtDate(n.at)}</time></li>)}</ul></>
          )}
          {me.role === 'customer' && <p className="mute">In a real account you could not do this.</p>}
        </div>
      )}
    </div>
  );
}

// ── Guide ──
const STEPS: { id: StepId; to: string; text: string }[] = [
  { id: 'price', to: '/plans', text: 'Drag a price' },
  { id: 'chaos', to: '/usage', text: 'Send messy events' },
  { id: 'line', to: '/invoices', text: 'Open an invoice line' },
  { id: 'clock', to: '/recovery', text: 'Skip time forward' },
  { id: 'books', to: '/finance', text: 'Check the books' },
];
function Guide() {
  const done = useSteps();
  if (done.includes('hide')) return null;
  const next = STEPS.find((s) => !done.includes(s.id));
  return (
    <nav className="guide no-print" aria-label="Short tour">
      <span>{next ? 'Try this' : 'That is the tour'}</span>
      <ol>{STEPS.map((s) => <li key={s.id} className={done.includes(s.id) ? 'done' : s === next ? 'next' : ''}><A to={s.to}>{s.text}{done.includes(s.id) && <span className="sr"> (done)</span>}</A></li>)}</ol>
      <button type="button" className="btn quiet small" onClick={() => markStep('hide')}>Hide</button>
    </nav>
  );
}

// ── Command palette ──
interface Command { name: string; run: () => void }
function Palette({ commands, onClose }: { commands: Command[]; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = commands.filter((c) => words.every((w) => c.name.toLowerCase().includes(w))).slice(0, 9);
  const pick = (c: Command | undefined): void => {
    if (!c) return;
    onClose();
    c.run();
  };
  return (
    <Dialog title="Go to or do" onClose={onClose}>
      <input
        autoFocus type="text" role="combobox" aria-expanded="true" aria-controls="cmds" aria-activedescendant={found[at] && `cmd-${at}`} aria-label="Find a page, invoice or action" placeholder="Page, invoice number, customer or action"
        value={q} onChange={(e) => { setQ(e.target.value); setAt(0); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setAt((at + (e.key === 'ArrowDown' ? 1 : found.length - 1)) % Math.max(found.length, 1));
          } else if (e.key === 'Enter') pick(found[at]);
        }}
      />
      <ul id="cmds" role="listbox" className="cmds">
        {found.map((c, i) => <li key={c.name} id={`cmd-${i}`} role="option" aria-selected={i === at} onPointerMove={() => setAt(i)} onClick={() => pick(c)}>{c.name}</li>)}
        {!found.length && <li className="mute">Nothing matches.</li>}
      </ul>
    </Dialog>
  );
}

function Shell({ me, onHow, flip }: { me: Me; onHow: () => void; flip: () => void }) {
  const path = usePath();
  const { act, toast } = useApp();
  const live = useLive();
  const [palette, setPalette] = useState(false);
  const [resetting, setResetting] = useState(false);
  const nav = NAV.filter((n) => n.roles.includes(me.role));
  const invoices = useApi<{ id: string; number: string; customer: string }[]>(palette ? 'invoices' : null);
  const customers = useApi<{ id: string; name: string }[]>(palette && me.role !== 'customer' ? 'customers' : null);
  const leave = (): void => {
    setToken('');
    go('/', true);
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  const [, section = '', id = ''] = path.split('/');
  useEffect(() => {
    if (path === '/') go(home(me.role), true);
    const name = NAV.find((n) => n.to === `/${section}`)?.name;
    document.title = name ? `${name}: Meterly` : 'Meterly: usage-based billing';
  }, [path, section, me.role]);
  const bar = useRef<HTMLElement>(null);
  useEffect(() => {
    // On a phone the tabs scroll; keep the current one in view.
    const el = bar.current?.querySelector<HTMLElement>('[aria-current]');
    if (el && bar.current) bar.current.scrollLeft = el.offsetLeft - 60;
  }, [section]);
  const commands = useMemo<Command[]>(() => [
    ...nav.map((n) => ({ name: n.name, run: () => go(n.to) })),
    { name: 'Skip one month ahead', run: () => void act(() => post('clock/advance', { months: 1 }), 'Moved one month ahead') },
    { name: 'Skip one day ahead', run: () => void act(() => post('clock/advance', { days: 1 }), 'Moved one day ahead') },
    { name: 'Switch light or dark', run: flip },
    { name: 'How this demo works', run: onHow },
    { name: 'Show the short tour again', run: () => markStep('reset') },
    { name: 'Change role', run: leave },
    ...(customers.data ?? []).map((c) => ({ name: c.name, run: () => go(`/customers/${c.id}`) })),
    ...(invoices.data ?? []).map((i) => ({ name: `${i.number} ${i.customer}`, run: () => go(`/invoices/${i.id}`) })),
  ], [me.role, customers.data, invoices.data, flip, onHow, act]);

  const allowed = nav.some((n) => n.to === `/${section}`);
  let page: ReactNode;
  if (path === '/') page = null;
  else if (section === 'account' && me.customerId) page = <AccountPage id={me.customerId} />;
  else if (!allowed) page = <Page title={NAV.some((n) => n.to === `/${section}`) ? 'Your role cannot open this page' : 'There is nothing at this address'}><A className="btn primary" to={home(me.role)}>Go to {nav[0]!.name}</A></Page>;
  else if (section === 'invoices') page = id ? <InvoicePage key={id} id={id} /> : <InvoicesPage />;
  else if (section === 'customers') page = id ? <AccountPage key={id} id={id} /> : <CustomersPage />;
  else page = { plans: <PlansPage />, usage: <UsagePage />, recovery: <RecoveryPage />, finance: <FinancePage />, webhooks: <WebhooksPage /> }[section];

  return (
    <div className="app">
      <a className="skip" href="#main">Skip to content</a>
      <header className="masthead no-print">
        <A className="wordmark" to={home(me.role)}>Meterly</A>
        <span className="tenant">{me.tenant.name}<small>{ROLE[me.role].name}, sample data</small></span>
        <Clock />
        <div className="tools">
          <button type="button" className="btn quiet" onClick={() => setPalette(true)}>Search<kbd>Ctrl K</kbd></button>
          <button type="button" className="btn quiet" onClick={leave}>Change role</button>
        </div>
      </header>
      <nav ref={bar} className="nav no-print" aria-label="Main">{nav.map((n) => <A key={n.to} to={n.to} aria-current={n.to === `/${section}` ? 'page' : undefined}>{n.name}</A>)}</nav>
      {me.role === 'admin' && <Guide />}
      {live.offline && <p className="banner" role="status">Meterly cannot reach the server. What you see may be out of date; it will reconnect by itself.</p>}
      {live.memoryOnly && <p className="banner" role="status">This browser does not allow storage here, so your changes last until you reload.</p>}
      <main id="main" tabIndex={-1}><Crash key={path}>{page}</Crash></main>
      <footer className="foot no-print">
        <p>{SERVER ? 'Running on the Node server.' : 'This demo runs the backend in your browser. The repository has the server version.'} Fictional sample data; payments are simulated.</p>
        <div><button type="button" className="link" onClick={onHow}>How this demo works</button><button type="button" className="link" onClick={flip}>Light or dark</button>{!SERVER && <button type="button" className="link" onClick={() => setResetting(true)}>Reset the demo</button>}</div>
        <Credits />
      </footer>
      {palette && <Palette commands={commands} onClose={() => setPalette(false)} />}
      {resetting && (
        <Dialog title="Reset the demo?" onClose={() => setResetting(false)}>
          <p>This puts back the original sample books and clock. Everything you changed is lost.</p>
          <div className="actions">
            <Btn kind="danger" run={async () => {
              await act(resetDemo);
              markStep('reset');
              setResetting(false);
              go(home(me.role));
              toast('The sample books are back to the start');
            }}>Reset</Btn>
            <Btn onClick={() => setResetting(false)}>Keep my changes</Btn>
          </div>
        </Dialog>
      )}
    </div>
  );
}

class Crash extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return <div className="notice" role="alert"><h2>This page stopped working</h2><p>Your data is safe. Reload to carry on.</p><Btn onClick={() => location.reload()}>Reload</Btn></div>;
  }
}

function Opening() {
  const { progress } = useLive();
  return (
    <main className="opening" aria-busy="true">
      <p className="wordmark">Meterly</p>
      <p>{progress === null ? 'Opening the books…' : 'Working through six months of sample usage, invoices and payments…'}</p>
      <progress max={1} value={progress ?? undefined} aria-label="Loading" />
    </main>
  );
}

function Root() {
  const { token } = useLive();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState('');
  const [how, setHow] = useState(false);
  const [, flip] = useTheme();
  const [toasts, setToasts] = useState<{ id: number; text: string; tone?: 'bad' | undefined }[]>([]);
  const toast = useCallback((text: string, tone?: 'bad') => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-2), { id, text, tone }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 5200);
  }, []);
  const act = useAction(toast);
  useEffect(() => {
    setMe(null);
    setError('');
    if (!token) return;
    let on = true;
    call<Me>('GET', 'me').then((m) => on && setMe(m), (e: Error) => on && setError(e.message));
    return () => void (on = false);
  }, [token]);
  const ctx = useMemo(() => (me ? { me, toast, act } : null), [me, toast, act]);
  const onHow = useCallback(() => setHow(true), []);
  return (
    <>
      {!token ? <SignIn onHow={onHow} flip={flip} /> : error ? (
        <main className="opening"><p className="wordmark">Meterly</p><p role="alert">{error}</p><Btn onClick={() => location.reload()}>Try again</Btn></main>
      ) : ctx ? <App value={ctx}><Shell me={ctx.me} onHow={onHow} flip={flip} /></App> : <Opening />}
      {how && <HowItWorks onClose={() => setHow(false)} />}
      <div className="toasts no-print" role="status" aria-live="polite">{toasts.map((t) => <p key={t.id} className={t.tone ?? ''}>{t.text}</p>)}</div>
    </>
  );
}
createRoot(document.getElementById('root')!).render(<StrictMode><Root /></StrictMode>);
