/**
 * Exact money. No floating point anywhere in this file or in anything that
 * calls it: amounts are bigint minor units, prices are decimal strings held as
 * a bigint coefficient and a power of ten.
 */
export const CURRENCIES = {
  USD: { digits: 2, symbol: '$', name: 'US dollar' },
  EUR: { digits: 2, symbol: '€', name: 'Euro' },
  GBP: { digits: 2, symbol: '£', name: 'Pound sterling' },
  JPY: { digits: 0, symbol: '¥', name: 'Japanese yen' },
  INR: { digits: 2, symbol: '₹', name: 'Indian rupee' },
  KWD: { digits: 3, symbol: 'KD ', name: 'Kuwaiti dinar' },
} as const;
export type Currency = keyof typeof CURRENCIES;

export type RoundingMode = 'half-even' | 'half-up' | 'up' | 'down';
export const ROUNDING_MODES: RoundingMode[] = ['half-even', 'half-up', 'up', 'down'];

/** value = c / 10^s */
export interface Dec {
  c: bigint;
  s: number;
}

const pow10 = (n: number): bigint => 10n ** BigInt(n);

export function dec(text: string): Dec {
  const m = /^(-?)(\d{1,18})(?:\.(\d{1,12}))?$/.exec(text.trim());
  if (!m) throw new RangeError(`"${text}" is not a decimal number`);
  const frac = m[3] ?? '';
  const c = BigInt(m[2]! + frac);
  return { c: m[1] ? -c : c, s: frac.length };
}

export function decText(d: Dec): string {
  const neg = d.c < 0n;
  const digits = (neg ? -d.c : d.c).toString().padStart(d.s + 1, '0');
  const whole = digits.slice(0, digits.length - d.s);
  const frac = d.s ? digits.slice(-d.s).replace(/0+$/, '') : '';
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

export function addDec(a: Dec, b: Dec): Dec {
  const s = Math.max(a.s, b.s);
  return { c: a.c * pow10(s - a.s) + b.c * pow10(s - b.s), s };
}
export const negDec = (a: Dec): Dec => ({ c: -a.c, s: a.s });
export const subDec = (a: Dec, b: Dec): Dec => addDec(a, negDec(b));
export const mulInt = (a: Dec, n: bigint): Dec => ({ c: a.c * n, s: a.s });
/** Divide by a power of ten, which a decimal can always hold exactly. */
export const shiftDec = (a: Dec, places: number): Dec => ({ c: a.c, s: a.s + places });
export const ZERO: Dec = { c: 0n, s: 0 };

/** Round num/den to a whole number. The one place in the system that rounds. */
export function divRound(num: bigint, den: bigint, mode: RoundingMode): bigint {
  if (den === 0n) throw new RangeError('division by zero');
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const neg = num < 0n;
  const abs = neg ? -num : num;
  let q = abs / den;
  const r = abs % den;
  if (r !== 0n) {
    const twice = r * 2n;
    if (
      mode === 'up' ||
      (mode === 'half-up' && twice >= den) ||
      (mode === 'half-even' && (twice > den || (twice === den && q % 2n === 1n)))
    )
      q += 1n;
  }
  return neg ? -q : q;
}

export interface Ratio {
  num: bigint;
  den: bigint;
}
export const ONE: Ratio = { num: 1n, den: 1n };

/** Convert an exact major-unit amount to minor units, rounding exactly once. */
export function toMinor(d: Dec, currency: Currency, mode: RoundingMode, ratio: Ratio = ONE): bigint {
  return divRound(d.c * pow10(CURRENCIES[currency].digits) * ratio.num, pow10(d.s) * ratio.den, mode);
}

export const minorToDec = (minor: bigint, currency: Currency): Dec => ({
  c: minor,
  s: CURRENCIES[currency].digits,
});

/** Percentage of an amount, e.g. tax. `percent` is a decimal string such as "20". */
export function percentOf(minor: bigint, percent: string, mode: RoundingMode = 'half-up'): bigint {
  const p = dec(percent);
  return divRound(minor * p.c, 100n * pow10(p.s), mode);
}

/** Convert between currencies at a stated rate (units of `to` per one `from`). */
export function convert(minor: bigint, from: Currency, to: Currency, rate: string): bigint {
  const r = dec(rate);
  return divRound(
    minor * r.c * pow10(CURRENCIES[to].digits),
    pow10(r.s) * pow10(CURRENCIES[from].digits),
    'half-even',
  );
}

const group = (whole: string): string => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

export function formatMinor(minor: bigint, currency: Currency, opts: { symbol?: boolean } = {}): string {
  const { digits, symbol } = CURRENCIES[currency];
  const neg = minor < 0n;
  const text = (neg ? -minor : minor).toString().padStart(digits + 1, '0');
  const whole = group(text.slice(0, text.length - digits));
  const frac = digits ? `.${text.slice(-digits)}` : '';
  return `${neg ? '−' : ''}${opts.symbol === false ? '' : symbol}${whole}${frac}`;
}

export function formatPrice(price: string, currency: Currency): string {
  const [whole = '0', frac = ''] = price.split('.');
  const digits = CURRENCIES[currency].digits;
  const padded = frac.padEnd(frac ? digits : 0, '0');
  return `${CURRENCIES[currency].symbol}${group(whole)}${padded ? `.${padded}` : ''}`;
}

export const formatQty = (q: bigint | string): string => {
  const t = q.toString();
  return t.startsWith('-') ? `−${group(t.slice(1))}` : group(t);
};
