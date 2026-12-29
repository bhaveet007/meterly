import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

/** Charts convert to floating point for drawing only. Every printed figure stays exact. */
function useWidth(): [React.RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(480);
  useEffect(() => {
    const el = ref.current!;
    const ro = new ResizeObserver(() => setW(Math.max(220, el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}
const niceMax = (v: number): number => {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 1.5, 2, 3, 4, 5, 8, 10].map((m) => m * p).find((m) => m >= v)!;
};
export const compact = (v: number): string => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(v);

interface TipState {
  x: number;
  y: number;
  body: ReactNode;
}
const Tip = ({ tip, w }: { tip: TipState | null; w: number }) =>
  tip && (
    <div className="tip" role="status" style={{ left: Math.min(Math.max(tip.x, 80), w - 80), top: tip.y }}>
      {tip.body}
    </div>
  );

/** Move through points with the arrow keys as well as the pointer. */
const keys = (n: number, at: number | null, set: (i: number | null) => void) => (e: React.KeyboardEvent) => {
  const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
  if (e.key === 'Escape') set(null);
  if (!step) return;
  e.preventDefault();
  set(Math.min(n - 1, Math.max(0, (at ?? (step > 0 ? -1 : n)) + step)));
};

export interface Series {
  name: string;
  tone: 'accent' | 'ink';
  values: number[];
}
export function LineChart(p: {
  label: string; xs: number[]; series: Series[]; dots?: { x: number; y: number; name: string }[];
  x: (v: number) => string; y: (v: number) => string; tip: (i: number) => ReactNode; height?: number;
}) {
  const [ref, w] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const h = p.height ?? 230;
  const m = { l: 52, r: 12, t: 12, b: 26 };
  const maxX = p.xs.at(-1) || 1;
  const maxY = niceMax(Math.max(...p.series.flatMap((s) => s.values), 0));
  const X = (v: number): number => m.l + (v / maxX) * (w - m.l - m.r);
  const Y = (v: number): number => h - m.b - (v / maxY) * (h - m.t - m.b);
  const path = (vs: number[]): string => vs.map((v, i) => `${i ? 'L' : 'M'}${X(p.xs[i]!).toFixed(1)} ${Y(v).toFixed(1)}`).join('');
  return (
    <div className="chart" ref={ref}>
      <svg
        width={w} height={h} role="img" aria-label={p.label} tabIndex={0}
        onKeyDown={keys(p.xs.length, at, setAt)} onBlur={() => setAt(null)} onPointerLeave={() => setAt(null)}
        onPointerMove={(e) => {
          const x = e.clientX - e.currentTarget.getBoundingClientRect().left;
          const v = ((x - m.l) / (w - m.l - m.r)) * maxX;
          let best = 0;
          p.xs.forEach((q, i) => Math.abs(q - v) < Math.abs(p.xs[best]! - v) && (best = i));
          setAt(best);
        }}
      >
        {[0, 0.5, 1].map((k) => (
          <g key={k}>
            <line className="grid" x1={m.l} x2={w - m.r} y1={Y(maxY * k)} y2={Y(maxY * k)} />
            <text x={m.l - 8} y={Y(maxY * k) + 4} textAnchor="end">{p.y(maxY * k)}</text>
          </g>
        ))}
        {[0, 0.5, 1].map((k) => (
          <text key={k} x={X(maxX * k)} y={h - 6} textAnchor={k === 0 ? 'start' : k === 1 ? 'end' : 'middle'}>{p.x(maxX * k)}</text>
        ))}
        {p.series.map((s) => <path key={s.name} className={`line ${s.tone}`} d={path(s.values)} />)}
        {p.dots?.map((d) => <circle key={d.name} className="dot" cx={X(d.x)} cy={Y(d.y)} r={4.5}><title>{d.name}</title></circle>)}
        {at !== null && (
          <g>
            <line className="cross" x1={X(p.xs[at]!)} x2={X(p.xs[at]!)} y1={m.t} y2={h - m.b} />
            {p.series.map((s) => <circle key={s.name} className={`point ${s.tone}`} cx={X(p.xs[at]!)} cy={Y(s.values[at]!)} r={4} />)}
          </g>
        )}
      </svg>
      <Tip w={w} tip={at === null ? null : { x: X(p.xs[at]!), y: 4, body: p.tip(at) }} />
    </div>
  );
}

export function Bars(p: { label: string; values: number[]; tip: (i: number) => ReactNode; first: string; last: string; height?: number }) {
  const [ref, w] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const h = p.height ?? 120;
  const base = h - 20;
  const max = Math.max(...p.values, 1);
  const slot = w / Math.max(p.values.length, 1);
  const bw = Math.max(1.5, Math.min(24, slot - 2));
  return (
    <div className="chart" ref={ref}>
      <svg width={w} height={h} role="img" aria-label={p.label} tabIndex={0} onKeyDown={keys(p.values.length, at, setAt)} onBlur={() => setAt(null)} onPointerLeave={() => setAt(null)}
        onPointerMove={(e) => setAt(Math.min(p.values.length - 1, Math.max(0, Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left) / slot))))}>
        {p.values.map((v, i) => {
          const bh = v > 0 ? Math.max(2, (v / max) * (base - 8)) : 0;
          const r = Math.min(4, bw / 2, bh);
          const x = i * slot + (slot - bw) / 2;
          return <path key={i} className={`bar ${at === i ? 'on' : ''}`} d={`M${x} ${base}v${-(bh - r)}q0 ${-r} ${r} ${-r}h${bw - 2 * r}q${r} 0 ${r} ${r}v${bh - r}z`} />;
        })}
        <line className="axis" x1={0} x2={w} y1={base} y2={base} />
        <text x={0} y={h - 4}>{p.first}</text>
        <text x={w} y={h - 4} textAnchor="end">{p.last}</text>
      </svg>
      <Tip w={w} tip={at === null ? null : { x: at * slot + slot / 2, y: 0, body: p.tip(at) }} />
    </div>
  );
}

export interface Move {
  label: string;
  opening: number;
  up: number;
  down: number;
  closing: number;
}
/** Each month: what was added above the opening line, what was lost, and where it closed. */
export function Movement(p: { label: string; months: Move[]; y: (v: number) => string; tip: (i: number) => ReactNode }) {
  const [ref, w] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const h = 260;
  const m = { l: 52, r: 4, t: 14, b: 26 };
  const max = niceMax(Math.max(...p.months.map((x) => x.opening + x.up), 1));
  const Y = (v: number): number => h - m.b - (v / max) * (h - m.t - m.b);
  const slot = (w - m.l - m.r) / Math.max(p.months.length, 1);
  const bw = Math.min(20, slot / 3.6);
  const box = (x: number, a: number, b: number, cls: string) => {
    const top = Y(Math.max(a, b));
    const height = Math.abs(Y(a) - Y(b));
    return height < 0.5 ? null : <rect className={cls} x={x} y={top} width={bw} height={Math.max(height, 2)} rx={Math.min(3, height / 2)} />;
  };
  return (
    <div className="chart" ref={ref}>
      <svg width={w} height={h} role="img" aria-label={p.label} tabIndex={0} onKeyDown={keys(p.months.length, at, setAt)} onBlur={() => setAt(null)} onPointerLeave={() => setAt(null)}
        onPointerMove={(e) => {
          const i = Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left - m.l) / slot);
          setAt(i >= 0 && i < p.months.length ? i : null);
        }}>
        {[0, 0.5, 1].map((k) => (
          <g key={k}>
            <line className="grid" x1={m.l} x2={w - m.r} y1={Y(max * k)} y2={Y(max * k)} />
            <text x={m.l - 8} y={Y(max * k) + 4} textAnchor="end">{p.y(max * k)}</text>
          </g>
        ))}
        {p.months.map((x, i) => {
          const x0 = m.l + i * slot + (slot - bw * 3 - 4) / 2;
          return (
            <g key={x.label} className={at !== null && at !== i ? 'dim' : ''}>
              {box(x0, x.opening, x.opening + x.up, 'bar')}
              {box(x0 + bw + 2, x.opening + x.up, x.opening + x.up + x.down, 'bar loss')}
              {box(x0 + 2 * bw + 4, 0, x.closing, 'bar total')}
              <text x={m.l + i * slot + slot / 2} y={h - 8} textAnchor="middle">{x.label}</text>
            </g>
          );
        })}
      </svg>
      <Tip w={w} tip={at === null ? null : { x: m.l + at * slot + slot / 2, y: 0, body: p.tip(at) }} />
    </div>
  );
}
