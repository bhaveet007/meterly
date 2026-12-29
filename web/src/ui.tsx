import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react';
import type { Role } from '../../core/api.ts';
import { formatMinor } from '../../core/money.ts';
import type { Currency } from '../../core/money.ts';
import type { Wire } from '../../core/types.ts';
import { ApiError, readStore, writeStore } from './client.ts';
import type { Loaded } from './client.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type View<F extends (...a: any[]) => unknown> = Wire<ReturnType<F>>;

// ── Routing ──
/** Set when the site is served from a subfolder; empty at the root of a domain. */
const base = import.meta.env.BASE_URL.replace(/\/$/, '');
const here = () => location.pathname.slice(base.length);
const pathSubs = new Set<() => void>();
window.addEventListener('popstate', () => pathSubs.forEach((f) => f()));
export const usePath = (): string =>
  useSyncExternalStore((f) => (pathSubs.add(f), () => pathSubs.delete(f)), here);
export function go(to: string, replace = false): void {
  if (to !== here()) history[replace ? 'replaceState' : 'pushState'](null, '', base + to);
  pathSubs.forEach((f) => f());
  scrollTo(0, 0);
}
export function A({ to, ...rest }: { to: string } & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a
      href={base + to}
      {...rest}
      onClick={(e) => {
        rest.onClick?.(e);
        if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
        e.preventDefault();
        go(to);
      }}
    />
  );
}

// ── Money and state ──
export const money = (v: string | bigint, c: Currency): string => formatMinor(BigInt(v), c);
export const signed = (v: string | bigint, c: Currency): string => (BigInt(v) > 0n ? '+' : '') + money(v, c);
export function Money({ v, c, className }: { v: string | bigint; c: Currency; className?: string }) {
  return <span className={`num ${className ?? ''}`}>{money(v, c)}</span>;
}
const STATUS: Record<string, [string, string]> = {
  paid: ['Paid', 'good'], open: ['Due', 'plain'], retrying: ['Retrying', 'bad'], uncollectible: ['Written off', 'bad'], void: ['Void', 'mute'],
  active: ['Active', 'good'], suspended: ['Paused', 'bad'], cancelled: ['Cancelled', 'mute'],
  delivered: ['Delivered', 'good'], pending: ['Waiting to retry', 'plain'], failed: ['Gave up', 'bad'],
  recovered: ['Recovered', 'good'], exhausted: ['Written off', 'bad'], stopped: ['Stopped', 'mute'],
};
export function Status({ s }: { s: string }) {
  const [text, tone] = STATUS[s] ?? [s, 'plain'];
  return <span className={`status ${tone}`}>{text}</span>;
}

// ── Session and toasts ──
export interface Me {
  role: Role;
  customerId: string | null;
  tenant: { id: string; name: string; currency: Currency; autopilot: boolean };
}
interface AppCtx {
  me: Me;
  toast: (text: string, tone?: 'bad') => void;
  /** Run a command, report a refusal in words, and return undefined if it failed. */
  act: <T>(work: () => Promise<T>, done?: string | ((r: T) => string)) => Promise<T | undefined>;
}
export const App = createContext<AppCtx | null>(null);
export const useApp = (): AppCtx => useContext(App)!;

// ── Guided steps ──
export type StepId = 'price' | 'chaos' | 'line' | 'clock' | 'books';
const readSteps = (): string[] => readStore('meterly-steps').split(',').filter(Boolean);
let steps = readSteps();
const stepSubs = new Set<() => void>();
export function markStep(id: StepId | 'reset' | 'hide'): void {
  if (id === 'reset') steps = [];
  else if (steps.includes(id)) return;
  else steps = [...steps, id];
  writeStore('meterly-steps', steps.join(','));
  stepSubs.forEach((f) => f());
}
export const useSteps = (): string[] => useSyncExternalStore((f) => (stepSubs.add(f), () => stepSubs.delete(f)), () => steps);

// ── Controls ──
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'plain' | 'quiet' | 'danger'; run?: () => unknown };
/** Disables itself while its work runs, so nothing is sent twice by a double click. */
export function Btn({ kind = 'plain', run, className, disabled, ...rest }: BtnProps) {
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  return (
    <button
      type="button"
      {...rest}
      className={`btn ${kind} ${className ?? ''}`}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      onClick={
        run
          ? async () => {
              setBusy(true);
              try {
                await run();
              } finally {
                if (alive.current) setBusy(false);
              }
            }
          : rest.onClick
      }
    />
  );
}
export function Field({ label, hint, error, children }: { label: string; hint?: string | undefined; error?: string | undefined; children: (id: string, describedBy: string | undefined) => ReactNode }) {
  const id = useId();
  const note = error ?? hint;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id, note ? `${id}-n` : undefined)}
      {note && <small id={`${id}-n`} className={error ? 'bad-text' : ''}>{note}</small>}
    </div>
  );
}
export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    // The browser would focus Close; a form or search starts at its first field.
    d.querySelector<HTMLElement>('.dialog-body input, .dialog-body select')?.focus();
    return () => d.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? 'wide' : ''}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => e.target === ref.current && onClose()}
    >
      <div className="dialog-body">
        <header>
          <h2 id={id}>{title}</h2>
          <button type="button" className="btn quiet" onClick={onClose}>Close</button>
        </header>
        {children}
      </div>
    </dialog>
  );
}

// ── Loading, failure, nothing ──
export function Await<T>({ of, children, rows = 6 }: { of: Loaded<T>; children: (data: T) => ReactNode; rows?: number }) {
  if (of.data !== undefined) return <>{children(of.data)}</>;
  if (of.error)
    return (
      <div className="notice" role="alert">
        <h2>{of.error.status === 404 ? 'There is nothing at this address' : 'This page did not load'}</h2>
        <p>{of.error.message}</p>
        {of.error.status === 404 ? <A className="btn plain" to="/">Go to the start</A> : <Btn onClick={of.retry}>Try again</Btn>}
      </div>
    );
  return (
    <div className="skeleton" aria-busy="true" aria-label="Loading">
      <i className="tall" />
      {Array.from({ length: rows }, (_, i) => <i key={i} style={{ width: `${96 - ((i * 13) % 34)}%` }} />)}
    </div>
  );
}
export const Empty = ({ children }: { children: ReactNode }) => <p className="empty">{children}</p>;

export function Page({ title, lead, actions, children }: { title: ReactNode; lead?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          {lead && <p className="lead">{lead}</p>}
        </div>
        {actions && <div className="actions">{actions}</div>}
      </div>
      {children}
    </>
  );
}
export const Section = ({ title, aside, children, className }: { title: string; aside?: ReactNode; children: ReactNode; className?: string }) => (
  <section className={className}>
    <div className="section-head">
      <h2>{title}</h2>
      {aside}
    </div>
    {children}
  </section>
);

/** A number that rolls to its new value instead of jumping. */
export function Rolling({ v, format }: { v: bigint; format: (v: bigint) => string }) {
  const [shown, setShown] = useState(v);
  const from = useRef(v);
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || document.hidden) {
      from.current = v;
      setShown(v);
      return;
    }
    const start = from.current;
    const t0 = performance.now();
    let raf = 0;
    const tick = (t: number): void => {
      const k = Math.min(1, (t - t0) / 380);
      const eased = BigInt(Math.round((1 - (1 - k) ** 3) * 1000));
      from.current = start + ((v - start) * eased) / 1000n;
      setShown(k < 1 ? from.current : v);
      if (k < 1) raf = requestAnimationFrame(tick);
      else from.current = v;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [v]);
  return <>{format(shown)}</>;
}

// ── Banknote rosette: phase-shifted waves woven into lace, as on security paper ──
export function Rosette({ seed, className }: { seed: string; className?: string }) {
  const d = useMemo(() => {
    let h = 7;
    for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const bands = [
      { r: 84, a: 11, n: 18 + (h % 7), k: 7 },
      { r: 62, a: 14, n: 9 + ((h >>> 3) % 5), k: 9 },
      { r: 34, a: 17, n: 5 + ((h >>> 6) % 4), k: 9 },
    ];
    let out = '';
    for (const b of bands)
      for (let k = 0; k < b.k; k++) {
        const shift = (k / b.k) * Math.PI * 2;
        for (let i = 0; i <= 540; i++) {
          const t = (i / 540) * Math.PI * 2;
          const r = b.r + b.a * Math.sin(b.n * t + shift) * (0.72 + 0.28 * Math.cos(2 * b.n * t));
          out += `${i ? 'L' : 'M'}${(100 + r * Math.cos(t)).toFixed(1)} ${(100 + r * Math.sin(t)).toFixed(1)}`;
        }
      }
    return out;
  }, [seed]);
  return <svg className={`rosette ${className ?? ''}`} viewBox="0 0 200 200" aria-hidden="true"><path d={d} /></svg>;
}

export function useAction(toast: AppCtx['toast']): AppCtx['act'] {
  return useCallback(
    async (work, done) => {
      try {
        const r = await work();
        if (done) toast(typeof done === 'string' ? done : done(r));
        return r;
      } catch (e) {
        toast(e instanceof ApiError ? e.message : 'Something went wrong. Nothing was changed.', 'bad');
        return undefined;
      }
    },
    [toast],
  );
}
