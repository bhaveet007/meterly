import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { dec, decText, divRound, formatMinor, formatPrice, percentOf, toMinor, mulInt, shiftDec, addDec } from '../core/money.ts';
import type { RoundingMode } from '../core/money.ts';
import { checkSignature, hmacHex, sha256Hex, signPayload } from '../core/hash.ts';
import { rng } from '../core/lab.ts';
import { checkComponents, rateUsage, PlanError } from '../core/pricing.ts';
import type { UsageComponent } from '../core/pricing.ts';
import { addMonths, anchorAfter, nominalPeriod, utc } from '../core/time.ts';
import { TIERED, VOLUME } from './helpers.ts';

test('rounding modes at the half and either side', () => {
  const cases: [bigint, RoundingMode, bigint][] = [
    [25n, 'half-even', 2n], [35n, 'half-even', 4n], [26n, 'half-even', 3n], [24n, 'half-even', 2n], [25n, 'half-up', 3n], [24n, 'half-up', 2n],
    [21n, 'up', 3n], [29n, 'down', 2n], [-25n, 'half-even', -2n], [-25n, 'half-up', -3n], [-21n, 'up', -3n], [-29n, 'down', -2n], [20n, 'up', 2n],
  ];
  for (const [n, mode, want] of cases) assert.equal(divRound(n, 10n, mode), want, `${n}/10 ${mode}`);
});

test('decimals keep amounts that floating point loses', () => {
  assert.notEqual(0.1 + 0.2, 0.3);
  assert.equal(decText(addDec(dec('0.1'), dec('0.2'))), '0.3');
  assert.equal(decText(shiftDec(mulInt(dec('0.0000025'), 999_999_999_999_999n), 0)), '2499999999.9999975');
  for (const bad of ['', '1e5', '.5', '1.', 'NaN', '1,000', '0x10', '1.1234567890123']) assert.throws(() => dec(bad), RangeError, bad);
});

test('each currency rounds to its own smallest unit', () => {
  assert.equal(toMinor(dec('1234.5678'), 'USD', 'half-even'), 123457n);
  assert.equal(toMinor(dec('1234.5'), 'JPY', 'half-even'), 1234n);
  assert.equal(toMinor(dec('1235.5'), 'JPY', 'half-even'), 1236n);
  assert.equal(toMinor(dec('1.2345'), 'KWD', 'half-up'), 1235n);
  assert.equal(formatMinor(-123456789n, 'USD'), '−$1,234,567.89');
  assert.equal(formatMinor(5n, 'KWD'), 'KD 0.005');
  assert.equal(formatMinor(1234567n, 'JPY'), '¥1,234,567');
  assert.equal(formatPrice('0.4', 'USD'), '$0.40');
  assert.equal(percentOf(8333n, '20'), 1667n);
  assert.equal(percentOf(1000n, '8.875'), 89n);
});

test('SHA-256, HMAC and signatures agree with Node’s crypto', () => {
  const rand = rng(7);
  for (let i = 0; i < 150; i++) {
    const s = Array.from({ length: i }, () => String.fromCodePoint(32 + Math.floor(rand() * 900))).join('');
    assert.equal(sha256Hex(s), createHash('sha256').update(s).digest('hex'));
    assert.equal(hmacHex(s, `x${s}`), createHmac('sha256', s).update(`x${s}`).digest('hex'));
  }
  const now = utc(2026, 1, 1);
  const sig = signPayload('k', 'body', now);
  assert.equal(checkSignature('k', 'body', sig, now + 60_000), 'ok');
  assert.equal(checkSignature('k', 'body!', sig, now), 'bad_signature');
  assert.equal(checkSignature('other', 'body', sig, now), 'bad_signature');
  assert.equal(checkSignature('k', 'body', sig, now + 600_000), 'stale');
  assert.equal(checkSignature('k', 'body', 'nonsense', now), 'bad_signature');
});

test('tiers, volume and overage at their edges', () => {
  const at = (c: unknown, q: bigint): string => decText(rateUsage(c as UsageComponent, q).amount);
  assert.equal(at(TIERED, 0n), '0');
  assert.equal(at(TIERED, 1000n), '5');
  assert.equal(at(TIERED, 1001n), '5.003333');
  assert.equal(at(TIERED, 10000n), '34.997');
  assert.equal(at(TIERED, 10001n), '34.9980007');
  assert.equal(at(VOLUME, 1000n), '50');
  assert.equal(at(VOLUME, 1001n), '20.27025');
  assert.equal(at(VOLUME, 10000n), '202.5');
  assert.equal(at(VOLUME, 10001n), '40.004');
  const over = { id: 'o', kind: 'overage', name: 'o', meterId: 'm', per: '1', included: '10', unit: '0.5' };
  assert.equal(at(over, 10n), '0');
  assert.equal(at(over, 13n), '1.5');
});

test('steps always add up to the total', () => {
  const rand = rng(11);
  for (let i = 0; i < 500; i++) {
    const q = BigInt(Math.floor(rand() * 30_000));
    for (const c of [TIERED, VOLUME] as UsageComponent[]) {
      const r = rateUsage(c, q);
      assert.equal(decText(r.steps.reduce((a, s) => addDec(a, dec(s.amount)), dec('0'))), decText(r.amount));
      assert.equal(r.steps.reduce((a, s) => a + BigInt(s.quantity), 0n), q);
    }
  }
});

test('plans that cannot be priced exactly are refused', () => {
  const bad: unknown[] = [
    [], 'x', [{ kind: 'flat', name: 'a', amount: '-1' }], [{ kind: 'flat', name: 'a', amount: 1.5 }], [{ kind: 'flat', name: '', amount: '1' }], [{ kind: 'nope', name: 'a' }],
    [{ ...TIERED, tiers: [{ upTo: '10', unit: '1' }, { upTo: '10', unit: '1' }, { upTo: null, unit: '1' }] }],
    [{ ...TIERED, per: '3' }], [TIERED, { ...VOLUME, id: 'other' }], [null],
  ];
  for (const b of bad) assert.throws(() => checkComponents(b), PlanError, JSON.stringify(b));
});

test('billing calendar clamps short months', () => {
  const jan31 = utc(2026, 1, 31);
  const seen = [];
  let t = jan31;
  for (let i = 0; i < 4; i++) seen.push((t = anchorAfter(t, 31)));
  assert.deepEqual(seen, [utc(2026, 2, 28), utc(2026, 3, 31), utc(2026, 4, 30), utc(2026, 5, 31)]);
  assert.deepEqual(nominalPeriod(utc(2026, 2, 28), 31), { start: utc(2026, 2, 28), end: utc(2026, 3, 31) });
  assert.deepEqual(nominalPeriod(utc(2026, 3, 30, 23), 31), { start: utc(2026, 2, 28), end: utc(2026, 3, 31) });
  assert.equal(addMonths(utc(2028, 1, 31, 5), 1), utc(2028, 2, 29, 5));
});
