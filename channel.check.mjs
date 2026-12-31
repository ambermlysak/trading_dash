/* The channel detector — `channel` on every /api/watchlist/batch row.
 *
 *   node channel.check.mjs              offline, deterministic
 *   node channel.check.mjs <dir> --old-vs-new  prints each saved name's state on its
 *                                       latest completed day, old settings beside new
 *   node channel.check.mjs <directory>  also prints the full block for every saved
 *                                       Yahoo v8 chart response (*.json) in it
 *
 * WHAT THIS CHECKS:
 *   1. Every indicator against a SECOND implementation written here, unrounded, at the
 *      chart settings (the defaults since 2026-12-18) and at the old ones.
 *   2. The states: synthetic series with known answers, each rail and its mirror.
 *   3. `channel.z === swingZ` on every fixture.
 *   4. The plan levels and reward:risk, recomputed from a second regression.
 *   5. Grades: high, moderate with each single missing condition, and conflict.
 *   6. Missing measurements: null with a reason, never a zero. A bar with no close
 *      (and not rebuilt: `dropReasons` says why, one per date)
 *      is not a session and is dropped, as the swing pairs drop it (the 2026-12-17
 *      blackout); a bar with a close but no high or low stays null with a reason.
 *   7. The rail-close bar: the turn zone, the lookback at 2, 3 and 4 bars, AMD on
 *      2026-11-13, and that the side, the stretch and the back-inside signal all
 *      agree about which bar it is.
 *   8. The REAL batch handler on stubbed I/O: the wiring, the envelope, and the
 *      calls it makes.
 *   9. BARFIX through the real batch handler on the real 2026-12-23 AAPL/AMZN/AVGO
 *      fixtures, on a frozen clock: the rebuilt 12-22, its close source, z === swingZ,
 *      every refusal dropped with its reason, the volume average, zero extra fetches and
 *      byte-identical output with no empty entry, and the cost at 15 symbols.
 *
 *  10. `series` and `evalX`: the fit window, and the line redrawn from the shipped numbers.
 *  11. `near`: its two edges, the gate, and that nothing else moves with it off.
 *  12. The plan on `near` rows equals the at_rail plan on that side.
 *  13. `checks`: each pass against the grade's input, High implies five, five does not imply High.
 *  14. The distances to the rails, and rrMid, against figures worked by hand.
 *  15. The added bytes per row, by state, and for 41 rows.
 *
 * BLIND SPOTS:
 *   - §8 stubs Yahoo and KV. It proves the handler's wiring, not a deployed one.
 *   - Saved responses exercise `channelRead` on live bars, not the batch path, and
 *     carry no earnings date or rating, so those print as unchecked / not agreed.
 *   - A fixture proves the rules do what they say. Nothing here measures whether the
 *     thresholds are any good: none has been scored against forward returns.
 */
import fs from 'fs';
import path from 'path';
import { gzipSync } from 'zlib';
import { tally, record, reportVerdict } from './check-harness.mjs';

/* Installed before the import: INSTR captures globalThis.fetch at module load. */
const realFetch = globalThis.fetch;
let ext = 0, respond = () => new Response('{}', { status: 404 });
globalThis.fetch = async (u) => { ext++; return respond(String(u?.url ?? u)); };
const W = await import('./worker.js');

const t = tally();
function row(label, got, want, tol = 0) {
  const ok = record(t, tol ? Number.isFinite(got) && Number.isFinite(want) && Math.abs(got - want) <= tol : got === want);
  const dev = tol && Number.isFinite(got) ? `  Δ ${(got - want).toExponential(2)}` : '';
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label.padEnd(58)} got ${String(got).padEnd(22)} want ${String(want)}${dev}`);
}
const r2 = v => Math.round(v * 100) / 100;
const kinds = a => (a || []).map(x => x.kind).join(',');

/* ── Fixtures ─────────────────────────────────────────────────────────────── */
const iso = i => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
const mk = (closes, half = 0.6) => closes.map((c, i) => ({ iso: iso(i), high: c + half, low: c - half, close: c, volume: 1000 }));
/* A plain sine peaks at √2 = 1.41σ and can never touch a 1.5σ rail, so the range
   fixture is a CUBED sine: same period, sharper turns, peak near 1.8σ. */
const wave = (n, period, amp = 5) => Array.from({ length: n }, (_, i) => 100 + amp * Math.sin(2 * Math.PI * i / period) ** 3);
const tail = (n, run, ups, step, bottom = 93.5) => {
  const c = wave(n, 10), a = c[c.length - 1];
  for (let i = 1; i <= run; i++) c.push(a + (bottom - a) * i / run);
  for (let i = 0; i < ups; i++) c.push(c[c.length - 1] + step);
  return c;
};
const F = {
  range:    mk(wave(62, 12)),
  uptrend:  mk(Array.from({ length: 60 }, (_, i) => 100 + i + (i % 2 ? 1 : -1))),
  narrow:   mk(wave(60, 10, 1), 3),
  atRail:   mk(tail(50, 4, 0, 0, 92)),
  turn:     mk(tail(50, 3, 3, 0.8, 90)),
  backIn:   mk(tail(53, 4, 1, 0.4)),
  twoTouch: mk(tail(53, 5, 2, 0.15, 90)),
  break2:   mk([...wave(61, 10), 84, 83]),
  breakVol: mk([...wave(60, 10), 86]),
  short:    mk(wave(20, 10)),
};
F.breakVol[F.breakVol.length - 1].volume = 2000;
const mirror = bars => bars.map(b => ({ ...b, high: 200 - b.low, low: 200 - b.high, close: 200 - b.close }));

/* A second regression: centered normal equations. */
function fit(bars) {
  const w = bars.slice(-30).map(b => b.close), xb = 14.5, yb = w.reduce((a, b) => a + b, 0) / 30;
  let xy = 0, xx = 0;
  w.forEach((y, i) => { xy += (i - xb) * (y - yb); xx += (i - xb) ** 2; });
  const m = xy / xx, c = yb - m * xb;
  return { m, c, s: Math.sqrt(w.reduce((a, y, i) => a + (y - c - m * i) ** 2, 0) / 28) };
}
const at = (bars, z, x = 30) => { const f = fit(bars); return f.c + f.m * x + z * f.s; };
const CTX = { today: '2026-12-17', etHour: 10, daysToEarnings: 60, rating: null };
const read = (bars, z = 0, ctx = {}) => W.channelRead(bars, at(bars, z), { ...CTX, ...ctx });

/* ── Second implementations, sharing no code with worker.js ───────────────── */
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const typical = b => (b.high + b.low + b.close) / 3;
function wilder(values, p) {                            // averages, where the Worker keeps sums
  const out = [mean(values.slice(0, p))];
  for (const v of values.slice(p)) out.push(out[out.length - 1] + (v - out[out.length - 1]) / p);
  return out;
}
const ranges = bars => bars.slice(1).map((b, i) => Math.max(b.high, bars[i].close) - Math.min(b.low, bars[i].close));
const atr2 = bars => wilder(ranges(bars), 14).at(-1);
function adx2(bars) {
  const moves = bars.slice(1).map((b, i) => [b.high - bars[i].high, bars[i].low - b.low]);
  const tr = wilder(ranges(bars), 14);
  const plus  = wilder(moves.map(([u, d]) => (u > d ? Math.max(u, 0) : 0)), 14).map((v, i) => v / tr[i]);
  const minus = wilder(moves.map(([u, d]) => (d > u ? Math.max(d, 0) : 0)), 14).map((v, i) => v / tr[i]);
  return wilder(plus.map((p, i) => 100 * Math.abs(p - minus[i]) / ((p + minus[i]) || 1)), 14).at(-1);
}
const k2 = (bars, end) => {
  const w = bars.slice(end - 13, end + 1);
  const hs = w.map(b => b.high).sort((a, b) => b - a), ls = w.map(b => b.low).sort((a, b) => a - b);
  return (bars[end].close - ls[0]) / (hs[0] - ls[0]) * 100;
};
const d2 = (bars, end) => (k2(bars, end) + k2(bars, end - 1) + k2(bars, end - 2)) / 3;   // FAST %D (pre-2026-12-18)
/* SLOW, the default since 2026-12-18: %K is the 3-bar mean of the raw %K, %D the
   3-bar mean of that. Written as nested means, where the Worker smooths a series. */
const sk2 = (bars, end) => d2(bars, end);
const sd2 = (bars, end) => (sk2(bars, end) + sk2(bars, end - 1) + sk2(bars, end - 2)) / 3;
function cci2(bars, p = 14) {
  const tp = bars.slice(-p).map(typical), m = mean(tp);
  return (tp[p - 1] - m) / mean(tp.map(v => Math.abs(v - m))) / 0.015;
}
/* EMA as an explicit weighted sum of the whole history, not a recursion. */
const ema2 = (v, p, end) => {
  const q = 1 - 2 / (p + 1);
  let s = mean(v.slice(0, p)) * q ** (end - p + 1);
  for (let i = p; i <= end; i++) s += (1 - q) * v[i] * q ** (end - i);
  return s;
};
function hist2(closes, f = 9, s = 21, g = 9) {
  const macd = [];
  for (let i = s - 1; i < closes.length; i++) macd.push(ema2(closes, f, i) - ema2(closes, s, i));
  return [3, 2, 1].map(b => macd[macd.length - b] - ema2(macd, g, macd.length - b));
}
function pctB2(closes) {
  const w = closes.slice(-20), m = mean(w), sd = Math.sqrt(mean(w.map(v => v * v)) - m * m);
  return 0.5 + (w[19] - m) / (4 * sd);
}
function rsi2(closes) {
  const d = closes.slice(1).map((c, i) => c - closes[i]);
  const g = wilder(d.map(v => Math.max(v, 0)), 14).at(-1), l = wilder(d.map(v => Math.max(-v, 0)), 14).at(-1);
  return 100 * g / (g + l);
}
/* The turn signals from the second implementation, on completed bars `b`, toward
   `dir` (1 = lower rail): the expected list for every fixture whose signals depend on
   the indicator settings. The rail bar is found from the second regression. */
function signals2(b, dir) {
  const f = fit(b), zs = b.slice(-30).map((x, i) => r2((x.close - f.c - f.m * i) / f.s));
  const ago = [0, 1, 2, 3].find(i => zs[29 - i] * dir <= -1.5), e = b.length - 1, out = [];
  const gap = [2, 1, 0].map(i => (sk2(b, e - i) - sd2(b, e - i)) * dir);
  if ((gap[0] <= 0 && gap[1] > 0) || (gap[1] <= 0 && gap[2] > 0)) out.push('stoch-cross');
  const h = hist2(b.map(x => x.close)).map(v => v * dir);
  if (h[1] > h[0] && h[2] > h[1]) out.push('macd-hist');
  if (ago >= 1) out.push('back-inside');
  return out.join();
}
function walk(seed, n = 64) {
  let s = seed, p = 100;
  const rnd = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: n }, (_, i) => {
    p *= 1 + (rnd() - 0.5) * 0.05;
    return { iso: iso(i), high: p * (1 + rnd() * 0.02), low: p * (1 - rnd() * 0.02), close: p, volume: 1e6 * (1 + rnd()) };
  });
}

console.log('\n§1  INDICATORS against a second implementation (unrounded)');
for (const seed of [7, 99, 2026]) {
  const b = walk(seed), c = b.map(x => x.close), n = b.length - 1;
  console.log(`  seeded walk ${seed}, ${b.length} bars`);
  row('ADX(14)', W.channelAdx(b), adx2(b), 1e-9);
  row('ATR(14)', W.planAtr(b.map(x => ({ d: x.iso, h: x.high, l: x.low, c: x.close })), 14).atr, atr2(b), 1e-9);
  /* The defaults (the chart settings since 2026-12-18), then the old settings by
     explicit argument: the research path still reads them. */
  const st = W.channelStoch(b), h = W.channelMacdHist(c), h2 = hist2(c);
  const fs_ = W.channelStoch(b, 14, 3, 'fast', 3), ho = W.channelMacdHist(c, 12, 26, 9), ho2 = hist2(c, 12, 26, 9);
  for (let i = 0; i < 3; i++) {
    row(`slow Stochastic %K (14,3), ${2 - i} bars back`, st.k[i], sk2(b, n - 2 + i), 1e-9);
    row(`slow Stochastic %D (3), ${2 - i} bars back`, st.d[i], sd2(b, n - 2 + i), 1e-9);
    row(`MACD(9,21,9) histogram, ${2 - i} bars back`, h[i], h2[i], 1e-9);
    row(`  old: fast %K(14), ${2 - i} bars back`, fs_.k[i], k2(b, n - 2 + i), 1e-9);
    row(`  old: fast %D(3), ${2 - i} bars back`, fs_.d[i], d2(b, n - 2 + i), 1e-9);
    row(`  old: MACD(12,26,9) histogram, ${2 - i} bars back`, ho[i], ho2[i], 1e-9);
  }
  row('CCI(14), the default', W.channelCci(b), cci2(b), 1e-9);
  row('  old: CCI(20)', W.channelCci(b, 20), cci2(b, 20), 1e-9);
  row('Bollinger %B', W.channelPctB(c), pctB2(c), 1e-9);
  const ch = read(b).channel;
  row('shipped RSI(14), 1dp', W.channelStretch(b, 1).rsi,Math.round(rsi2(c) * 10) / 10);
  row('shipped ADX is the same figure, 2dp', ch.gate.adx, r2(adx2(b)));
  row('shipped width in ATRs', ch.widthAtr, r2(4 * fit(b).s / atr2(b)));
}

console.log('\n§2  STATES');
const show = (name, r) => { const c = r.channel;
  console.log(c ? `  ${name}: ${c.state} · ${c.side} · z ${c.z} · ADX ${c.gate.adx} · drift ${c.gate.drift} · ${c.widthAtr} ATR · touches ${c.touches.lower}/${c.touches.upper} · stretch ${c.stretch.count} · turn [${c.turn.signals}] · gate [${kinds(c.gate.reasons)}]`
    : `  ${name}: null · ${r.channelReason}`); return c; };
{
  let c = show('range', read(F.range));
  row('flat range: mid', c.state, 'mid'); row('  gate passes', c.gate.pass, true); row('  tilt', c.tilt, 'flat');
  row('  touches', `${c.touches.lower}/${c.touches.upper}`, '3/2');
  row('  mid-channel stretch count is null, not 0', c.stretch.count, null);
  row('  no plan, no call, no grade', `${c.plan}/${c.call}/${c.confidence}`, 'null/null/null');

  c = show('uptrend', read(F.uptrend));
  row('steady uptrend: not_channel', c.state, 'not_channel');
  row('  reasons name ADX and drift', kinds(c.gate.reasons).startsWith('adx,drift'), true); row('  tilt', c.tilt, 'rising');

  c = show('narrow', read(F.narrow));
  row('narrow range: not_channel', c.state, 'not_channel'); row('  the only reason is width', kinds(c.gate.reasons), 'width');

  c = show('lower rail, still falling', read(F.atRail, -1.7));
  row('no reversal: at_rail', c.state, 'at_rail'); row('  side', c.side, 'lower'); row('  no call', c.call, null);
  row('  a plan is shipped', c.plan != null, true); row('  no grade', c.confidence, null);

  c = show('lower rail, turned', read(F.turn, -1.7));
  row('reversal: turn_confirmed', c.state, 'turn_confirmed'); row('  call', c.call, 'BUY');
  /* Since the chart settings (2026-12-18) all three signals fire here; under the old
     fast stochastic the %K cross did not. */
  row('  signals, against the second implementation', c.turn.signals.join(), signals2(F.turn, 1));
  row('  all three kinds fire', c.turn.signals.join(), 'stoch-cross,macd-hist,back-inside');

  c = show('lower rail, one close back inside', read(F.backIn, -1.7));
  /* Under the old fast stochastic this fixture's %K crossed its %D; the slow one has not
     crossed yet, so only back-inside fires; the price is at -1.7σ, so the state is at_rail. */
  row('signals, against the second implementation', c.turn.signals.join(), signals2(F.backIn, 1));
  row('  one signal, price at the rail: at_rail', `${c.state}/${c.side}`, 'at_rail/lower');

  const low = read(F.turn, -1.7).channel, up = mirror(F.turn);
  c = show('upper rail, turned (mirror)', read(up, 1.7));
  row('mirror: turn_confirmed', c.state, 'turn_confirmed'); row('  call', c.call, 'SELL'); row('  side', c.side, 'upper');
  row('  same stretch count', c.stretch.count, low.stretch.count); row('  same signals', c.turn.signals.join(), low.turn.signals.join());
  row('  targetMid mirrors', c.plan.targetMid, 200 - low.plan.targetMid, 0.011);
  row('  voidClose mirrors', c.plan.voidClose, 200 - low.plan.voidClose, 0.011);
  row('mirror, no reversal: at_rail', show('upper rail, still rising', read(mirror(F.atRail), 1.7)).state, 'at_rail');

  c = show('two closes beyond the void level', read(F.break2, -2));
  row('breaking', c.state, 'breaking'); row('  via', c.breaking.via, 'two-closes'); row('  side', c.breaking.side, 'lower');
  row('  no plan and no call', `${c.plan}/${c.call}`, 'null/null');
  c = show('one close on 2x volume', read(F.breakVol, -2));
  row('breaking on volume', `${c.state}/${c.breaking.via}/${c.breaking.volumeRatio}`, 'breaking/volume/2');
  const quiet = F.breakVol.map(b => ({ ...b, volume: 1000 }));
  row('  the same close on ordinary volume is not a break', read(quiet, -2).channel.breaking.fired, false);
  row('mirror: breaking upward', read(mirror(F.break2), 2).channel.breaking.side, 'upper');
}

console.log('\n§3  channel.z === swingZ, on every fixture that resolves');
const swingOf = (b, z, hour = 10, today = CTX.today) => W.swingChannel(b.map(({ iso: i, close }) => ({ iso: i, close })), at(b, z), today, hour);
for (const [name, b] of Object.entries(F).filter(([n]) => n !== 'short')) for (const z of [-1.7, 0.3]) {
  row(`${name} at ${z}σ`, read(b, z).channel.z, swingOf(b, z).swingZ);
}
{ /* The last bar is today's: dropped before the bell, kept after it. */
  const b = F.range, today = b[b.length - 1].iso;
  for (const etHour of [10, 17]) {
    const c = W.channelRead(b, 101, { ...CTX, today, etHour }).channel;
    const s = W.swingChannel(b.map(x => ({ iso: x.iso, close: x.close })), 101, today, etHour);
    row(`bar dated today, ${etHour}:00 ET: z`, c.z, s.swingZ);
    row(`  asOf`, c.asOf, etHour < 16 ? b[b.length - 2].iso : today);
    row(`  bars`, c.bars, etHour < 16 ? b.length - 1 : b.length);
  }
}

console.log('\n§4  LEVELS AND REWARD:RISK from a second regression');
for (const [name, b, z, d] of [['lower', F.turn, -1.7, 1], ['upper', mirror(F.turn), 1.7, -1]]) {
  const c = read(b, z).channel, p = c.plan, L = k => r2(at(b, k)), px = at(b, z);
  row(`${name}: mid`, c.mid, L(0)); row(`${name}: rails`, `${c.rails.lower}/${c.rails.upper}`, `${L(-1.5)}/${L(1.5)}`);
  row(`${name}: entry zone`, `${p.entryLow}-${p.entryHigh}`, d > 0 ? `${L(-2)}-${L(-1.5)}` : `${L(1.5)}-${L(2)}`);
  row(`${name}: targets`, `${p.targetMid}/${p.targetFar}`, `${L(0)}/${L(2 * d)}`); row(`${name}: voidClose`, p.voidClose, L(-2.5 * d));
  row(`${name}: rrMid`, p.rrMid, r2(Math.abs(L(0) - px) / Math.abs(px - L(-2.5 * d))));
  row(`${name}: rrFar`, p.rrFar, r2(Math.abs(L(2 * d) - px) / Math.abs(px - L(-2.5 * d))));
}
{ const p = read(F.atRail, -2.7).channel.plan;
  row('price beyond the void level: both rr null, not negative', `${p.rrMid}/${p.rrFar}`, 'null/null');
  row('  and the reason is named', /beyond the void level/.test(p.rrReason), true); }

console.log('\n§5  GRADES');
{
  const grade = (label, b, z, ctx, conf, missing) => { const c = read(b, z, ctx).channel;
    row(`${label}`, `${c.state}/${c.confidence}/[${kinds(c.confidenceMissing)}]`, `turn_confirmed/${conf}/[${missing}]`); return c; };
  grade('all conditions met', F.turn, -1.7, { rating: 'BUY' }, 'high', '');
  grade('upper rail, rated SELL', mirror(F.turn), 1.7, { rating: 'SELL' }, 'high', '');
  grade('earnings in 14 days', F.turn, -1.7, { rating: 'BUY', daysToEarnings: 14 }, 'moderate', 'earnings');
  grade('earnings in 15 days', F.turn, -1.7, { rating: 'BUY', daysToEarnings: 15 }, 'high', '');
  grade('last report already past', F.turn, -1.7, { rating: 'BUY', daysToEarnings: -3 }, 'high', '');
  grade('no earnings date', F.turn, -1.7, { rating: 'BUY', daysToEarnings: null }, 'moderate', 'earnings');
  grade('two touches (in a falling channel)', F.twoTouch, -1.7, { rating: 'BUY' }, 'moderate', 'touches,tilt');
  row('  named in words', grade('price beyond the void level', F.turn, -2.7, { rating: 'BUY' }, 'moderate', 'void')
    .confidenceMissing[0].detail, 'price beyond the void level');
  for (const [quoteType, conf, missing] of [['ETF', 'high', ''], ['MUTUALFUND', 'high', ''], ['EQUITY', 'moderate', 'earnings']]) {
    grade(`${quoteType} with no earnings date`, F.turn, -1.7, { rating: 'BUY', daysToEarnings: null, quoteType }, conf, missing);
  }
  grade('rated HOLD', F.turn, -1.7, { rating: 'HOLD' }, 'moderate', 'verdict');
  const c = grade('no rating', F.turn, -1.7, {}, 'moderate', 'verdict');
  row('  named as no rating', c.confidenceMissing[0].detail, 'no rating under 48 hours old');
  const conflict = (b, z, rating) => { const x = read(b, z, { rating }).channel; return `${x.conflict}/${x.verdictRating}`; };
  row('SELL at the lower rail conflicts', conflict(F.turn, -1.7, 'SELL'), 'true/SELL');
  row('BUY at the upper rail conflicts', conflict(mirror(F.turn), 1.7, 'BUY'), 'true/BUY');
  row('conflict without a confirmed turn', conflict(F.atRail, -1.7, 'SELL'), 'true/SELL');
  row('BUY at the lower rail does not', conflict(F.turn, -1.7, 'BUY'), 'false/BUY');
  row('HOLD does not', conflict(F.turn, -1.7, 'HOLD'), 'false/HOLD');
  row('mid-channel does not', conflict(F.range, 0, 'SELL'), 'false/SELL');
  row('a break does not', conflict(F.break2, -2, 'SELL'), 'false/SELL');
  /* THE TILT. The same turn with a trend added under it: falling, it buys against the
     line; rising, with it. Mirrored, the upper rail of each. */
  const lean = (b, k) => b.map((x, i) => ({ ...x, high: x.high + k * i, low: x.low + k * i, close: x.close + k * i }));
  const tilted = (label, b, z, rating, want, tilt) => {
    const c = read(b, z, { rating }).channel, slope = Math.round(fit(b).m * 1e4) / 1e4;
    console.log(`     ${label}: tilt ${c.tilt} · drift ${c.gate.drift} · slope ${c.slopePerBar}/bar · ${c.state} · ${c.confidence} · [${kinds(c.confidenceMissing)}]`);
    row(label, `${c.state}/${c.tilt}/${c.plan.againstTilt}/${c.confidence}/[${kinds(c.confidenceMissing)}]`, want);
    if (tilt) row('  named, with how fast the midline moves', c.confidenceMissing.at(-1).detail,
      `trade is against the channel's tilt (${tilt}); the midline target moves ${slope} per bar`);
    return c;
  };
  /* `rising` was lean(F.turn, 0.5) until the chart settings (2026-12-18): under the
     slow %K and CCI 14 that rail bar is no longer stretched (1 of 3), so a deeper,
     longer drop under a steeper lean stands in. Found with the second implementation. */
  const falling = lean(F.turn, -0.2), rising = lean(mk(tail(50, 4, 3, 0.8, 86)), 0.7);
  tilted('lower rail, falling channel', falling, -1.7, 'BUY', 'turn_confirmed/falling/true/moderate/[tilt]', 'falling');
  const up = tilted('lower rail, rising channel', rising, -1.7, 'BUY', 'turn_confirmed/rising/false/high/[]');
  row('  targetMidDriftPerBar is the slope', `${up.plan.targetMidDriftPerBar}/${up.slopePerBar}`, `${Math.round(fit(rising).m * 1e4) / 1e4}/${up.slopePerBar}`);
  tilted('upper rail, rising channel', mirror(falling), 1.7, 'SELL', 'turn_confirmed/rising/true/moderate/[tilt]', 'rising');
  tilted('upper rail, falling channel', mirror(rising), 1.7, 'SELL', 'turn_confirmed/falling/false/high/[]');
  row('flat channel: againstTilt false on both rails', `${read(F.backIn, -1.7).channel.plan.againstTilt}/${read(mirror(F.backIn), 1.7).channel.plan.againstTilt}`, 'false/false');
  const plans = [...Object.values(F), falling, rising].flatMap(b => [read(b, -1.7), read(mirror(b), 1.7)]).map(r => r.channel?.plan).filter(Boolean);
  row(`every plan (${plans.length}) carries both tilt fields`, plans.every(p => typeof p.againstTilt === 'boolean' && Number.isFinite(p.targetMidDriftPerBar)), true);
  const v = read(F.range).channel.vetoes;
  row('news is always listed as unchecked', v.map(x => `${x.kind}:${x.checked}`).join(), 'news:false');
}

console.log('\n§6  MISSING MEASUREMENTS');
{
  const nul = (label, r, re) => { console.log(`     ${r.channelReason}`); row(`${label}: channel is null`, r.channel, null); row('  reason', re.test(r.channelReason), true); };
  nul('20 bars', read(F.short), /^20 completed bars; the longest lookback needs 36/);
  const hole = (f, back, bars = F.range) => bars.map((b, i) => i === bars.length - back ? { ...b, [f]: null } : b);
  /* A close WITH no high or low is a session with a gap: null, naming the bar and the
     field. The close is never substituted for the missing one. */
  for (const f of ['high', 'low']) nul(`null ${f}, valid close, 10 bars back`, W.channelRead(hole(f, 10), 100, CTX),
    new RegExp(`^no ${f} for ${F.range.at(-10).iso}, inside the 36-bar window$`));
  row('a null 40 bars back only shortens the history', W.channelRead(hole('low', 40), 100, CTX).channel?.bars, 39);
  {
    const b = hole('high', 1), today = b.at(-1).iso, ctx = { ...CTX, today, etHour: 20 };
    nul('null high on the settled last bar, valid close', W.channelRead(b, 100, ctx), new RegExp(`^no high for ${today}, `));
    row('  swingZ still reads (its pairs need only the close)', W.swingChannel(b.map(({ iso: i, close }) => ({ iso: i, close })), 100, today, 20).swingZ != null, true);
  }

  /* THE 2026-12-17 BLACKOUT. A bar with NO CLOSE is not a session: dropped, as the
     batch handler's swing pairs drop it, never fatal. Each case asserts the reading is
     byte-identical to the one with the entry removed, and that channel.z === swingZ. */
  const pairsOf = b => b.filter(x => Number.isFinite(x.close)).map(({ iso: i, close }) => ({ iso: i, close }));
  const same = (label, b, px, ctx) => {
    const got = W.channelRead(b, px, ctx), want = W.channelRead(b.filter(x => Number.isFinite(x.close)), px, ctx);
    // droppedNoClose is the one field that SHOULD differ: it reports what was removed.
    // dropReasons (2026-12-24) is its parallel array, so it differs with it — and is
    // asserted on its own just below: one reason per dropped date, here "not attempted".
    const bare = r => JSON.stringify({ ...r, channel: r.channel && { ...r.channel, droppedNoClose: undefined, dropReasons: undefined } });
    const sw = W.swingChannel(pairsOf(b), px, ctx.today, ctx.etHour), c = got.channel;
    console.log(`     ${label}: ${c ? `${c.state} · z ${c.z} · asOf ${c.asOf} · ${c.bars} bars · swingEvalX ${sw.swingEvalX}` : `null · ${got.channelReason}`}`);
    row(`${label}: resolves`, c != null, true);
    row('  state is the reading without the entry', c?.state, want.channel?.state);
    row('  whole block, droppedNoClose aside, identical to the reading without it', bare(got), bare(want));
    console.log(`       droppedNoClose ${JSON.stringify(c?.droppedNoClose)} · dropReasons ${JSON.stringify(c?.dropReasons)}`);
    row('  dropReasons: one per dropped date, none rebuilt (no ctx.barfix)', `${c?.dropReasons?.length === c?.droppedNoClose?.length}/${(c?.dropReasons || []).every(r => /^(no rebuild was attempted for this date|today's session: a forming or same-day bar is never rebuilt)$/.test(r))}/${JSON.stringify(c?.repairedBars)}`, 'true/true/[]');
    row('  channel.z === swingZ', c?.z, sw.swingZ);
    return { c, sw };
  };
  const noClose = (b, i) => ({ iso: i, high: b.at(-1).close + 0.6, low: b.at(-1).close - 0.6, close: null, volume: 1000 });
  let s = same('null close 10 bars back', hole('close', 10), 100, CTX);
  row('  one bar fewer, nothing else lost', s.c?.bars, F.range.length - 1);
  row('  droppedNoClose names the mid-window date', JSON.stringify(s.c?.droppedNoClose), JSON.stringify([F.range.at(-10).iso]));
  row('no entry dropped: droppedNoClose is an empty array', JSON.stringify(read(F.range).channel.droppedNoClose), '[]');
  row('a no-close entry 40 bars back, outside the last 36 sessions, is not listed', JSON.stringify(W.channelRead(hole('close', 40), 100, CTX).channel?.droppedNoClose), '[]');
  row('droppedNoClose is an array on every fixture reading', Object.values(F).flatMap(b => [read(b, -1.7), read(b, 0.3)]).filter(r => r.channel).every(r => Array.isArray(r.channel.droppedNoClose)), true);
  const trail = [...F.range, noClose(F.range, iso(F.range.length))], tday = iso(F.range.length);
  s = same('trailing null close dated today, after the bell', trail, 100, { ...CTX, today: tday, etHour: 20 });
  row('  read through the bar before, line at x = 30', `${s.c?.asOf}/${s.sw.swingEvalX}`, `${F.range.at(-1).iso}/30`);
  row('  droppedNoClose names the trailing date, after asOf', JSON.stringify(s.c?.droppedNoClose), JSON.stringify([tday]));
  same('trailing null close dated today, before the bell', trail, 100, { ...CTX, today: tday, etHour: 10 });
  const dup = [...F.range, { ...F.range.at(-1), close: null }], dday = F.range.at(-1).iso;
  s = same('null-close duplicate of the settled last date', dup, 100, { ...CTX, today: dday, etHour: 20 });
  row('  the entry with the close is the one kept', `${s.c?.asOf}/${s.c?.bars}`, `${dday}/${F.range.length}`);
  row('  the dropped duplicate is still reported', JSON.stringify(s.c?.droppedNoClose), JSON.stringify([dday]));

  /* The tail shape the blackout reason implies, on REAL bars: AAPL's Yahoo v8 response
     saved 2026-12-18 15:33 UTC (the last 41 entries, 2dp), with the last entry's close
     set to null and its high, low and volume kept, through the real chart parser. That
     is the only shape "no close for <date>" can come from: the reason lists every null
     field of the bar, and it named the close alone. Inferred, not a capture of the
     blackout itself. */
  const AAPL_TAIL = [
    [1792675800,348.36,342.28,348.22,46898900], [1792762200,351.73,345.75,347.73,39539700], [1793021400,347.09,341.03,343.91,42743600], [1793107800,347.78,342.39,347.1,39984400],
    [1793194200,347.18,343.52,343.83,35714300], [1793280600,351.43,347.3,348.91,42582100], [1793367000,349.19,334.35,344.63,67841600], [1793629800,343.8,335.82,338.32,64757700],
    [1793716200,334.5,325.33,331.9,63160000], [1793802600,354.5,340.99,349.51,89637700], [1793889000,355.38,342.06,344.17,75678900], [1793975400,345.79,338.3,342.37,44703800],
    [1794234600,352.33,344.78,350.69,48753100], [1794321000,353.87,346.46,348.51,29756100], [1794407400,355.91,349.33,355.63,34453500], [1794493800,359.37,354.41,354.88,31875000],
    [1794580200,360.83,355.75,356.27,40027500], [1794839400,357.13,351.31,352.78,50292200], [1794925800,355.36,349.67,351.91,37407500], [1795012200,356.42,351.47,352.45,34209900],
    [1795098600,355.28,346.47,349.21,40906900], [1795185000,354.34,340.56,342.56,80692500], [1795444200,352.6,345.44,349.08,58588700], [1795530600,354.4,345.88,354.07,41270400],
    [1795617000,356.75,345.13,355.58,54285300], [1795789800,359.5,355.64,358.54,22683900], [1796049000,359.44,352.11,354,62214900], [1796135400,351.72,348.45,351.19,38480700],
    [1796221800,352.31,349.46,350.95,30797300], [1796308200,349.49,343.72,346.85,33543900], [1796394600,350.92,344.27,345.87,34402400], [1796653800,352.16,345.33,349.46,30014900],
    [1796740200,354.7,348.16,354.05,38081400], [1796826600,353.85,348.14,352.27,31704400], [1796913000,351.78,340.87,341.43,40286200], [1796999400,342.35,338.15,338.65,41327100],
    [1797258600,340.46,331.28,332.67,46795800], [1797345000,333.38,327.63,327.68,39987700], [1797431400,328.5,323.2,326.57,55215800], [1797517800,329.9,324.96,328.73,62507700],
    [1797604200,335.84,326.33,null,20282163],
  ];
  const res = { timestamp: AAPL_TAIL.map(x => x[0]), indicators: { quote: [{ high: AAPL_TAIL.map(x => x[1]),
    low: AAPL_TAIL.map(x => x[2]), close: AAPL_TAIL.map(x => x[3]), volume: AAPL_TAIL.map(x => x[4]) }] } };
  const aapl = W.channelBarsFromChart(res);
  row('AAPL tail: the parser keeps the null-close entry', `${aapl.length}/${aapl.at(-1).iso}/${aapl.at(-1).close}`, '41/2026-12-18/null');
  s = same('AAPL tail, last close null, 20:00 ET', aapl, 335.7, { ...CTX, today: '2026-12-18', etHour: 20 });
  row('  read through 2026-12-17, 40 sessions', `${s.c?.asOf}/${s.c?.bars}`, '2026-12-17/40');
  row('  droppedNoClose: the reading is behind the feed by 2026-12-18', JSON.stringify(s.c?.droppedNoClose), '["2026-12-18"]');
  nul('flat closes', W.channelRead(mk(Array(60).fill(50)), 50, CTX), /σ ≤ 0/);
  nul('no price', W.channelRead(F.range, null, CTX), /no live price/);
  nul('no clock', W.channelRead(F.range, 100, {}), /clock/);
  nul('no bars', W.channelRead([], 100, CTX), /no daily bars/);
  const a = W.channelRead(hole('volume', 5, F.breakVol), at(F.breakVol, -2), CTX).channel.breaking;
  row('null volume: the volume route does not fire', a.fired, false);
  row('  says why, naming the bar', a.volumeReason.startsWith(`no volume for ${F.breakVol.at(-5).iso}`), true); row('  ratio null, not 0', a.volumeRatio, null);
  row('null volume: two closes still break', W.channelRead(hole('volume', 5, F.break2), at(F.break2, -2), CTX).channel.breaking.via, 'two-closes');
  const raw = { timestamp: [1e9, 1e9 + 86400], indicators: { quote: [{ close: [1, null], high: [2, 3], low: [0, 1] }] } };
  row('chart parser keeps null bars; absent volume is null', JSON.stringify(W.channelBarsFromChart(raw)),
    '[{"iso":"2001-09-09","high":2,"low":0,"close":1,"volume":null},{"iso":"2001-09-10","high":3,"low":1,"close":null,"volume":null}]');
}

/* AMD, Yahoo daily bars 2026-09-18 … 2026-11-13 (2dp): closed 2.32σ above the line on
   12 Nov and 1.23σ above it on 13 Nov, by which time no stretch test still held. */
const AMD = [
  ['09-18',559.91,541.53,559.82,31867300], ['09-21',616.69,582.27,615.52,44494300], ['09-22',624.52,606.31,623.77,28282800],
  ['09-23',624.69,608.08,614.61,16338200], ['09-24',630.8,599.24,629.26,25318900], ['09-25',639,625.52,630.63,17632100],
  ['09-28',629.75,596.07,607.87,22124100], ['09-29',624.13,605.25,607.57,16513900], ['09-30',615.17,600.1,611.76,16749100],
  ['10-01',619.3,601.5,615.73,17134500], ['10-02',645.46,628.55,633.91,19865300], ['10-05',633.5,619.99,631.75,13717500],
  ['10-06',658.52,628,649.42,24245900], ['10-07',648.48,633.16,645.86,18561100], ['10-08',643.85,613.34,620.68,23488200],
  ['10-09',627.37,606,608.1,13733300], ['10-12',601.77,586.54,594.24,15379900], ['10-13',606.2,570.6,605.53,17932700],
  ['10-14',591.88,567,570.82,22319500], ['10-15',568.62,530.09,562.23,28834600], ['10-16',550.96,526.83,528.75,22575500],
  ['10-19',554.41,535.67,538.05,20199700], ['10-20',548.11,524.6,534.74,15187000], ['10-21',556.79,537.3,552.72,17998600],
  ['10-22',529.98,502.6,507.93,28007400], ['10-23',523.92,508.36,516.79,15177900], ['10-26',533.5,514.01,531.28,16796800],
  ['10-27',563.92,538.5,560.26,20599900], ['10-28',579.18,560.52,578.44,18848600], ['10-29',575.1,560.57,566.42,16873300],
  ['10-30',520.4,492.21,504.8,39697500], ['11-02',512.82,466.07,466.84,32141000], ['11-03',497.4,473.54,483.9,35255100],
  ['11-04',514.61,476.5,488.78,50984800], ['11-05',456.2,402.1,404.4,71237400], ['11-06',459.8,433.3,449.04,45759800],
  ['11-09',515.18,468.21,508.58,51261000], ['11-10',539.25,495,515.21,47159100], ['11-11',567.65,522.65,552.9,45872800],
  ['11-12',594,554.9,585.3,55411500], ['11-13',571.14,520.01,534.06,49387600],
].map(([d, high, low, close, volume]) => ({ iso: `2026-${d}`, high, low, close, volume }));

console.log('\n§7  THE RAIL-CLOSE BAR');
{
  const residuals = b => { const f = fit(b); return b.slice(-30).map((x, i) => r2((x.close - f.c - f.m * i) / f.s)); };
  /* Append a last close that itself sits at `z` on the line fitted through it. */
  const closeAt = (closes, z) => {
    let lo = 60, hi = 140;
    for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2, b = mk([...closes, m]), f = fit(b); (m - f.c - f.m * 29) / f.s < z ? lo = m : hi = m; }
    return mk([...closes, (lo + hi) / 2]);
  };
  // After the close: the live price IS the last completed close.
  const settled = (b, ctx = {}) => W.channelRead(b, b[b.length - 1].close,
    { today: b[b.length - 1].iso, etHour: 17, daysToEarnings: 60, rating: 'BUY', ...ctx }).channel;
  const drop = bottom => tail(53, 4, 0, 0, bottom);
  /* The middle close was 93.5 until the chart settings (2026-12-18): there the slow %K
     has not crossed by the last bar, so only back-inside fired. At 94 it has. */
  const G = { twoAgo: closeAt([...drop(92), 94], -1.2), shallow: closeAt([...drop(92), 94], -0.8),
    threeAgo: closeAt([...drop(91), 94, 94], -1.2), fourAgo: closeAt([...drop(91), 94, 94, 94], -1.2) };
  const say = (name, b) => { const c = settled(b);
    console.log(`  ${name}: last closes at z ${residuals(b).slice(-5).join(', ')} · ${c.state} · ${c.side} · stretch ${c.stretch.count} read on ${c.stretch.asOf} (${c.stretch.barsAgo} ago) · signals [${c.turn.signals}]`); return c; };

  let c = say('rail close 2 bars ago, price at -1.2σ', G.twoAgo);
  row('confirmed after the close', `${c.state}/${c.side}/${c.z}/${c.call}/${c.confidence}`, 'turn_confirmed/lower/-1.2/BUY/high');
  row('  signals, against the second implementation', c.turn.signals.join(), signals2(G.twoAgo, 1));
  const railBar = G.twoAgo.slice(0, -2), rc = railBar.map(x => x.close), e = railBar.length - 1;
  row('  stretch is read 2 bars back, and dated', `${c.stretch.barsAgo}/${c.stretch.asOf}`, `2/${railBar[e].iso}`);
  row('  its values are that bar\'s', `${c.stretch.rsi}/${c.stretch.stochK}/${c.stretch.stochD}/${c.stretch.cci}`,
    `${Math.round(rsi2(rc) * 10) / 10}/${r2(sk2(railBar, e))}/${r2(sd2(railBar, e))}/${r2(cci2(railBar))}`);
  const px = G.twoAgo.at(-1).close, rail = r2(at(G.twoAgo, -1.5, 29));
  row('  extended past the entry zone, as a % of price', `${c.plan.extended}/${c.plan.extendedPct}`, `true/${r2((px - rail) / px * 100)}`);
  const ar = read(F.atRail, -1.7).channel.plan;
  row('  at the rail: not extended, no percentage', `${ar.extended}/${'extendedPct' in ar}`, 'false/false');
  c = say('the same, price at -0.8σ', G.shallow);
  row('too far back inside: mid', `${c.state}/${c.side}/${c.z}/${c.call}`, 'mid/mid/-0.8/null');
  row('  and no stretch is read', `${c.stretch.count}/${c.stretch.asOf}`, 'null/null');
  c = say('upper mirror at +1.2σ', mirror(G.twoAgo));
  row('upper mirror: confirmed', `${c.state}/${c.side}/${c.z}/${c.call}`, 'turn_confirmed/upper/1.2/SELL');
  c = say('upper mirror at +0.8σ', mirror(G.shallow));
  row('upper mirror, too far back inside: mid', `${c.state}/${c.side}/${c.z}/${c.call}`, 'mid/mid/0.8/null');
  c = say('rail close exactly 3 bars ago', G.threeAgo);
  row('3 bars: side set and back-inside fires', `${c.side}/${c.stretch.barsAgo}/${c.turn.signals.includes('back-inside')}`, 'lower/3/true');
  /* Was one signal and mid under the fast stochastic. The slow %K crosses here, so two
     signals confirm it: the 3-bar boundary is asserted by the row above, not by the state. */
  const s3 = signals2(G.threeAgo, 1);
  row('  signals, against the second implementation', c.turn.signals.join(), s3);
  row('  two signals with a stretch of 2: confirmed', `${c.turn.signals.length}/${c.state}`, `${s3.split(',').length}/turn_confirmed`);
  c = say('rail close exactly 4 bars ago', G.fourAgo);
  row('4 bars: neither', `${c.side}/${c.stretch.barsAgo}/${c.turn.signals.includes('back-inside')}`, 'mid/null/false');
  c = read(F.range, -1.7).channel;
  row('live price at the rail, no recent rail close: at_rail, nothing read', `${c.state}/${c.side}/${c.stretch.count}/${c.stretch.asOf}`, 'at_rail/lower/null/null');

  c = say('AMD on 2026-11-13', AMD);
  console.log(`     stretch on the rail bar: RSI ${c.stretch.rsi} · %K ${c.stretch.stochK} · %D ${c.stretch.stochD} · CCI ${c.stretch.cci}`);
  const prev = AMD.slice(0, -1);
  /* Under the old fast stochastic AMD confirmed a SELL here (stoch-cross + back-inside).
     The slow %K has not crossed, so one signal: the side stays upper inside the turn
     zone, and at 1.23σ, short of the rail, the state is mid. */
  row('AMD: no longer confirmed, mid on the upper side', `${c.state}/${c.side}/${c.z}/${c.call}`, 'mid/upper/1.23/null');
  row('AMD: stretch read on 12 Nov', `${c.stretch.count}/${c.stretch.barsAgo}/${c.stretch.asOf}`, '2/1/2026-11-12');
  row('AMD: its values', `${c.stretch.rsi}/${c.stretch.stochK}/${c.stretch.cci}`,
    `${Math.round(rsi2(prev.map(x => x.close)) * 10) / 10}/${r2(sk2(prev, prev.length - 1))}/${r2(cci2(prev))}`);
  row('AMD: signals, against the second implementation', c.turn.signals.join(), signals2(AMD, -1));

  console.log('  side · bar · back-inside · date, against a second derivation:');
  const agree = (name, b) => {
    const zs = residuals(b), z = zs[29], ago = d => [0, 1, 2, 3].find(i => zs[29 - i] * d <= -1.5);
    const d = [1, -1].find(s => z * s <= -1.5 || (z * s <= -1 && ago(s) != null));
    const want = d && ago(d), x = settled(b);
    row(name, `${x.side}/${x.stretch.barsAgo}/${x.turn.signals.includes('back-inside')}/${x.stretch.asOf}`,
      `${d ? (d > 0 ? 'lower' : 'upper') : 'mid'}/${want ?? null}/${want >= 1}/${want == null ? null : b[b.length - 1 - want].iso}`);
  };
  for (const [name, b] of [...Object.entries(F).filter(([n]) => n !== 'short'), ...Object.entries(G)]) {
    agree(name, b); agree(`${name}, mirrored`, mirror(b));
  }
  agree('AMD', AMD);
}

console.log('\n§8  THE REAL BATCH HANDLER, stubbed I/O');
{
  /* Bars end two days ago so the line is read at x = 30 on any clock. */
  const day = 86400, end = Math.floor(Date.now() / 86_400_000) * day - 2 * day + 52_200;
  const chart = b => ({ chart: { result: [{ meta: { regularMarketPrice: 1 }, timestamp: b.map((_, i) => end - (b.length - 1 - i) * day),
    indicators: { quote: [{ close: b.map(x => x.close), high: b.map(x => x.high), low: b.map(x => x.low), volume: b.map(x => x.volume) }] } }] } });
  const names = ['TURN', 'OLD', 'SHORT', ...Array.from({ length: 12 }, (_, i) => `F${String.fromCharCode(65 + i)}`)];
  const turned = s => ['TURN', 'OLD', 'FUND', 'STOCK'].includes(s);
  /* NULLC: the blackout shape, a trailing entry with a high and low but no close. */
  const NULLC = [...F.range, { iso: 'x', high: 101, low: 99, close: null, volume: 1000 }];
  const barsOf = s => s === 'SHORT' ? F.short : s === 'NULLC' ? NULLC : turned(s) ? F.turn : F.range;
  const priceOf = s => s === 'SHORT' || s === 'NULLC' ? 100 : at(barsOf(s), turned(s) ? -1.7 : 0.3);
  respond = u => {
    const s = u.match(/(?:chart|quoteSummary)\/([A-Z]+)/)?.[1];
    if (!s || s === 'GONE') return new Response('{}', { status: 404 });
    return Response.json(u.includes('/chart/') ? chart(barsOf(s)) : { quoteSummary: { result: [{
      price: { regularMarketPrice: { raw: priceOf(s) }, quoteType: s === 'FUND' ? 'ETF' : 'EQUITY' },
      calendarEvents: s === 'FUND' || s === 'STOCK' ? undefined : { earnings: { earningsDate: [{ raw: Math.floor(Date.now() / 1000) + 60 * day }] } } }] } });
  };
  const rec = (rating, age) => ({ rating, confidence: 60, recommendation: 'x', drivers: ['a'], summary: 's', ts: Date.now() - age });
  const store = { 'yahoo:crumb': { crumb: 'c', cookie: '', ts: Date.now() }, 'analysis:OLD': rec('BUY', 49 * 3600e3) };
  for (const s of [...names, 'FUND', 'STOCK', 'NULLC']) store[`analysis:${s}`] ??= rec('BUY', 3600e3);
  const ops = [];
  const env = { AI_GATE_SECRET: 's', REC_LOG: {
    async get(k) { ops.push(k); return store[k] ?? null; }, async put(k) { ops.push(`put ${k}`); },
    async delete(k) { ops.push(`delete ${k}`); }, async list() { return { keys: [], list_complete: true }; } } };
  const batch = async list => (await W.default.fetch(new Request(`https://w.dev/api/watchlist/batch?symbols=${list}`,
    { headers: { Origin: 'http://localhost:8123' } }), env, { waitUntil() {} })).json();

  ext = 0;
  const body = await batch(names.join(','));
  const S = body.stocks;
  console.log(`     15 symbols: ${ext} external calls, ${ops.length} KV calls (${ops.filter(o => !/^(analysis|plan):/.test(o)).join(', ')})`);
  row('external calls = 2N + ceil(N/20)', ext, 31);
  row('KV calls = 2N + 1', ops.length, 31);
  row('no macro or mood key is read', ops.some(o => /macro|mood/.test(o)), false);
  row('every row carries channel and channelReason', names.every(s => 'channel' in S[s] && 'channelReason' in S[s]), true);
  row('every resolved row: channel.z === swingZ', names.filter(s => S[s].channel).every(s => S[s].channel.z === S[s].swingZ), true);
  row('  rows resolved', names.filter(s => S[s].channel).length, 14);
  row('TURN: state, call, grade', `${S.TURN.channel?.state}/${S.TURN.channel?.call}/${S.TURN.channel?.confidence}`, 'turn_confirmed/BUY/high');
  row('OLD: a 49-hour-old rating counts as none', `${S.OLD.channel?.verdictRating}/${kinds(S.OLD.channel?.confidenceMissing)}`, 'null/verdict');
  row('SHORT: null with a reason', `${S.SHORT.channel}/${S.SHORT.channelReason?.slice(0, 17)}`, 'null/20 completed bars');
  const pairs = S.TURN && chart(F.turn).chart.result[0].timestamp.map((x, i) => ({ iso: new Date(x * 1000).toISOString().slice(0, 10), close: F.turn[i].close }));
  const sw = W.swingChannel(pairs, priceOf('TURN'), CTX.today > pairs.at(-1).iso ? CTX.today : '9999-12-31', 10);
  row('TURN: the six swing fields match swingChannel called directly', JSON.stringify(Object.keys(sw).map(k => S.TURN[k])), JSON.stringify(Object.values(sw)));
  const P = { regBars: 30, railZ: 1.5, bandZ: 2, voidZ: 2.5, adxMax: 25, minWidthAtr: 3, trendDrift: 1.5, flatDrift: 0.5,
    minTouches: 2, highMinTouches: 3, turnZoneZ: 1, turnLookback: 3, earningsVetoDays: 14, breakVolMult: 1.5, period: 14, bandBars: 20,
    rsiLow: 35, stochLow: 20, cciAbs: 100, minVotes: 2, minBars: 36,
    stochMode: 'slow', stochSmooth: 3, stochD: 3, cciPeriod: 14, macdFast: 9, macdSlow: 21, macdSignal: 9, rsiPeriod: 14, nearZ: 1.2,
    // BARFIX (2026-12-24), on the same envelope object after the detector's own params.
    barfixMinHourlyBars: 6, barfixTolPct: 0.25, barfixSelfCheckDates: 3, barfixStopBandPct: 2, barfixMaxRange: '3mo' };
  row('envelope channelParams', JSON.stringify(body.channelParams), JSON.stringify(P));
  row('envelope swing fields unchanged', `${body.swingThreshold}/${body.swingBars}`, '1.5/30');
  const pair = (await batch('FUND,STOCK')).stocks;
  row('no earnings date: the ETF row is not vetoed, the stock row is', ['FUND', 'STOCK'].map(s =>
    `${pair[s].channel?.confidence}:${kinds(pair[s].channel?.vetoes)}`).join(' '), 'high:news moderate:earnings,news');
  const nc = (await batch('NULLC')).stocks.NULLC, ncAsOf = new Date((end - day) * 1000).toISOString().slice(0, 10);
  console.log(`     NULLC: ${nc.channel ? `${nc.channel.state} · z ${nc.channel.z} · asOf ${nc.channel.asOf}` : `null · ${nc.channelReason}`} · swingZ ${nc.swingZ} · swingAsOf ${nc.swingAsOf}`);
  row('trailing no-close entry, real handler: resolves, z === swingZ', `${nc.channel != null}/${nc.channel?.z === nc.swingZ}`, 'true/true');
  row('  channel and swing read through the same last session', `${nc.channel?.asOf}/${nc.swingAsOf}`, `${ncAsOf}/${ncAsOf}`);
  const ncDrop = new Date(end * 1000).toISOString().slice(0, 10);
  console.log(`     NULLC droppedNoClose ${JSON.stringify(nc.channel?.droppedNoClose)}`);
  row('  the shipped row reports the dropped trailing date', JSON.stringify(nc.channel?.droppedNoClose), JSON.stringify([ncDrop]));
  row('quoteType ships on the row, as the price module gave it', `${pair.FUND.quoteType}/${pair.STOCK.quoteType}/${S.TURN.quoteType}`, 'ETF/EQUITY/EQUITY');
  const gone = (await batch('GONE')).stocks.GONE;
  console.log(`     GONE: ${gone.channelReason}`);
  row('  no price module: quoteType is null, and the key is present', `${gone.quoteType}/${'quoteType' in gone}`, 'null/true');
  row('chart fetch failed: null, and the reason says so', `${gone.channel}/${/chart/.test(gone.channelReason)}`, 'null/true');
}
console.log('\n§9  BARFIX ON THE REAL BATCH HANDLER: the 2026-12-22 all-null entry, real fixtures');
{
  /* The measured shape: fixtures/barfix-{AAPL,AMZN,AVGO}-2026-12-23.* (captured 17:41Z
     2026-12-23) — a 3mo/1d response whose 12-22 entry is all null, today's forming 12-23
     bar, the 5d/1h response and the price module. A FROZEN clock (Date replaced for this
     section only) so the result does not depend on the day the check runs. Variants marked
     SYNTHETIC alter a real file in memory, and say how. */
  const FX = n => JSON.parse(fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
  const D1 = s => FX(`barfix-${s}-2026-12-23.1d.json`), H1 = s => FX(`barfix-${s}-2026-12-23.1h.json`);
  const PX = s => FX(`barfix-${s}-2026-12-23.price.json`).quoteSummary.result[0].price;
  const ET = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }), etOf = t => ET.format(new Date(t * 1000));
  const RealDate = Date;
  const freeze = ms => { globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [ms])); } static now() { return ms; } }; };
  const MID = RealDate.parse('2026-12-23T17:41:00Z'), EVE = RealDate.parse('2026-12-23T22:30:00Z');   // 12:41 ET · 17:30 ET
  /* Entries kept where keep(etDate) — a REMOVAL of whole entries, nothing written. */
  const keepOnly = (j, keep) => { const r = structuredClone(j), res = r.chart.result[0], k = res.timestamp.map(t => keep(etOf(t)));
    res.timestamp = res.timestamp.filter((_, i) => k[i]);
    for (const f of Object.keys(res.indicators.quote[0])) res.indicators.quote[0][f] = res.indicators.quote[0][f].filter((_, i) => k[i]);
    if (res.indicators.adjclose) res.indicators.adjclose[0].adjclose = res.indicators.adjclose[0].adjclose.filter((_, i) => k[i]);
    return r; };
  /* SYNTHETIC: one session's entry set all-null, the 12-22 shape on another date. */
  const blank = (j, d) => { const r = structuredClone(j), res = r.chart.result[0], q = res.indicators.quote[0];
    res.timestamp.forEach((t, i) => { if (etOf(t) === d) for (const f of Object.keys(q)) q[f][i] = null; }); return r; };
  let world = {}, hourlyUrls = [];
  respond = u => {
    const s = u.match(/(?:chart|quoteSummary)\/([A-Z0-9]+)/)?.[1];
    if (u.includes('/chart/') && u.includes('interval=1h')) {
      hourlyUrls.push(u);
      const h = world.hourly?.[s];
      return typeof h === 'number' ? new Response('{}', { status: h }) : h ? Response.json(h) : new Response('{}', { status: 404 });
    }
    if (u.includes('/chart/')) return world.daily?.[s] ? Response.json(world.daily[s]) : new Response('{}', { status: 404 });
    if (u.includes('quoteSummary')) return Response.json({ quoteSummary: { result: [{ price: world.price?.[s] ?? { quoteType: 'EQUITY' } }] } });
    return new Response('{}', { status: 404 });
  };
  const run = async (w, clock) => {
    world = w; hourlyUrls = []; freeze(clock);
    try {
      const store = { 'yahoo:crumb': { crumb: 'c', cookie: '', ts: Date.now() } }, ops = [];
      for (const s of Object.keys(w.daily)) store[`analysis:${s}`] = { rating: 'BUY', confidence: 60, recommendation: 'x', drivers: ['a'], summary: 's', ts: Date.now() - 3600e3 };
      const env = { AI_GATE_SECRET: 's', REC_LOG: { async get(k) { ops.push(k); return store[k] ?? null; }, async put(k) { ops.push(`put ${k}`); },
        async delete(k) { ops.push(`delete ${k}`); }, async list() { return { keys: [], list_complete: true }; } } };
      ext = 0;
      const body = await (await W.default.fetch(new Request(`https://w.dev/api/watchlist/batch?symbols=${Object.keys(w.daily).join(',')}`,
        { headers: { Origin: 'http://localhost:8123' } }), env, { waitUntil() {} })).json();
      return { S: body.stocks, ext, kv: ops.length, hourly: [...hourlyUrls] };
    } finally { globalThis.Date = RealDate; }
  };
  /* The channel bars and swing pairs built HERE from the raw file, with the expected
     rebuilt values written by this code (not barfixApply), then read by the same pure
     functions: the batch row must equal them byte for byte. */
  const direct = (j, put, ctx, px) => {
    const res = structuredClone(j.chart.result[0]);
    const bars = W.channelBarsFromChart(res).map(b => put[b.iso] ? { ...b, ...put[b.iso], volume: null } : b);
    const pairs = bars.filter(b => Number.isFinite(b.close)).map(({ iso: i, close }) => ({ iso: i, close }));
    return { ch: W.channelRead(bars, px, ctx), sw: W.swingChannel(pairs, px, ctx.today, ctx.etHour) };
  };
  const midCtx = (r, rebuilt, failed = []) => ({ today: '2026-12-23', etHour: 12, daysToEarnings: r.daysToEarnings, quoteType: r.quoteType, rating: 'BUY',
    barfix: { rebuilt, failed } });
  const show = (lbl, r) => console.log(`     ${lbl}: ${r.channel ? `${r.channel.state} · z ${r.channel.z} · swingZ ${r.swingZ} · asOf ${r.channel.asOf} · bars ${r.channel.bars}` : `null · ${r.channelReason}`}`
    + `\n       repairedBars ${JSON.stringify((r.channel?.repairedBars || []).map(p => `${p.date}/${p.closeSource}/${p.bars}of${p.expectedBars}/${p.sessionRule}/checked ${p.checked}`))}`
    + ` · droppedNoClose ${JSON.stringify(r.channel?.droppedNoClose)} · dropReasons ${JSON.stringify(r.channel?.dropReasons)}`);
  const REB = { o: 345.025, h: 345.6, l: 340.72 };   // §31 of plan.check.mjs, worked by hand from the 1h file

  // A. The measured shape.
  {
    const raw = D1('AAPL'), { S, ext: e, hourly } = await run({ daily: { AAPL: raw }, hourly: { AAPL: H1('AAPL') }, price: { AAPL: PX('AAPL') } }, MID);
    const r = S.AAPL, p = r.channel?.repairedBars?.[0];
    show('A  AAPL, 12:41 ET 2026-12-23', r);
    row('A: rebuilt, one provenance block for 2026-12-22', `${r.channel?.repairedBars?.length}/${p?.date}/${p?.source}`, '1/2026-12-22/hourly');
    row('  closeSource previousClose (12-22 is the latest completed session)', p?.closeSource, 'previousClose');
    row('  droppedNoClose and dropReasons empty', `${JSON.stringify(r.channel?.droppedNoClose)}/${JSON.stringify(r.channel?.dropReasons)}`, '[]/[]');
    row('  asOf = the rebuilt date, swingAsOf the same', `${r.channel?.asOf}/${r.swingAsOf}`, '2026-12-22/2026-12-22');
    row('  channel.z === swingZ', r.channel?.z === r.swingZ && r.swingZ != null, true);
    const want = direct(raw, { '2026-12-22': { high: REB.h, low: REB.l, close: 341.54 } }, midCtx(r, [{ d: '2026-12-22', provenance: p }]), r.price);
    row('  channel block byte-identical to channelRead on bars written by this check', JSON.stringify(r.channel) === JSON.stringify(want.ch.channel), true);
    row('  swingZ / swingAsOf equal swingChannel on pairs carrying close 341.54', `${r.swingZ}/${r.swingAsOf}`, `${want.sw.swingZ}/${want.sw.swingAsOf}`);
    row('  the rebuilt bar is the last completed: no volume test, reason names it', `${r.channel?.breaking?.volumeRatio}/${r.channel?.breaking?.volumeReason}`,
      'null/the 2026-12-22 bar was rebuilt from hourly bars and carries no volume, so the one-close-on-volume test did not run');
    row('  one hourly fetch, range=5d&interval=1h&includePrePost=false', `${hourly.length}/${/range=5d&interval=1h&includePrePost=false/.test(hourly[0])}`, '1/true');
    row('  external calls 2N + ceil(N/20) + R = 2 + 1 + 1', e, 4);
  }
  // B. Previous close absent → the hourly close.
  {
    const raw = D1('AAPL'), px = { ...PX('AAPL') }; delete px.regularMarketPreviousClose;
    const { S } = await run({ daily: { AAPL: raw }, hourly: { AAPL: H1('AAPL') }, price: { AAPL: px } }, MID);
    const r = S.AAPL, p = r.channel?.repairedBars?.[0];
    show('B  previous close absent', r);
    row('B: closeSource hourly', p?.closeSource, 'hourly');
    const want = direct(raw, { '2026-12-22': { high: REB.h, low: REB.l, close: 341.6 } }, midCtx(r, [{ d: '2026-12-22', provenance: p }]), r.price);
    row('  the close is the last hourly bar\'s 341.60: swingZ and block match', `${r.swingZ}/${JSON.stringify(r.channel) === JSON.stringify(want.ch.channel)}`, `${want.sw.swingZ}/true`);
    row('  channel.z === swingZ', r.channel?.z === r.swingZ, true);
  }
  // C. Previous close outside tolerance (SYNTHETIC: 345.00 for the real 341.54).
  {
    const px = { ...PX('AAPL'), regularMarketPreviousClose: { raw: 345, fmt: '345.00' } };
    const { S } = await run({ daily: { AAPL: D1('AAPL') }, hourly: { AAPL: H1('AAPL') }, price: { AAPL: px } }, MID);
    const p = S.AAPL.channel?.repairedBars?.[0];
    console.log(`     C  closeNote: ${p?.closeNote}`);
    row('C (SYNTHETIC prev 345.00): hourly close, and the note says why', `${p?.closeSource}/${/outside 0\.25%/.test(p?.closeNote || '')}`, 'hourly/true');
    row('  channel.z === swingZ', S.AAPL.channel?.z === S.AAPL.swingZ, true);
  }
  // D. Two empty entries, one the fifth from the end (SYNTHETIC: 12-17 blanked as well).
  {
    const raw0 = D1('AAPL'), raw = blank(raw0, '2026-12-17');
    const real17 = W.channelBarsFromChart(raw0.chart.result[0]).find(b => b.iso === '2026-12-17');
    const { S, hourly } = await run({ daily: { AAPL: raw }, hourly: { AAPL: H1('AAPL') }, price: { AAPL: PX('AAPL') } }, MID);
    const r = S.AAPL, rb = r.channel?.repairedBars || [];
    show('D  12-17 (SYNTHETIC) and 12-22 empty', r);
    row('D: both rebuilt, oldest first; nothing dropped', `${rb.map(p => p.date).join(',')}/${JSON.stringify(r.channel?.droppedNoClose)}`, '2026-12-17,2026-12-22/[]');
    row('  one fetch, range 1mo (oldest + one session = 6 entries; the 5d file is served)', `${hourly.length}/${/range=1mo&interval=1h/.test(hourly[0])}`, '1/true');
    const p17 = rb[0];
    const rows17 = W.barfixRebuild(H1('AAPL').chart.result[0], raw.chart.result[0], ['2026-12-17', '2026-12-22'], { todayEt: '2026-12-23', etHour: 12, prevClose: W.barfixPrevClose(PX('AAPL'), raw.chart.result[0]) }).rebuilt.find(x => x.d === '2026-12-17');
    const pct = (a, b) => Math.abs(a / b - 1) * 100;
    console.log(`       rebuilt 12-17 h ${rows17?.h} l ${rows17?.l} c ${rows17?.c} · deleted daily h ${real17.high} l ${real17.low} c ${real17.close} · diffs ${[pct(rows17?.h, real17.high), pct(rows17?.l, real17.low), pct(rows17?.c, real17.close)].map(x => x.toFixed(3)).join(' / ')}%`);
    row('  the rebuilt 12-17 reproduces the deleted real daily bar within 0.25% (h, l, c)', [pct(rows17?.h, real17.high), pct(rows17?.l, real17.low), pct(rows17?.c, real17.close)].every(x => x <= 0.25), true);
    row('  self-checked against the intact 12-18 and 12-21 only', JSON.stringify(p17?.checkedAgainst), JSON.stringify(['2026-12-18', '2026-12-21']));
    row('  channel.z === swingZ', r.channel?.z === r.swingZ && r.swingZ != null, true);
  }
  // E. The self-check fails (SYNTHETIC low reject): dropped with a reason, the row renders.
  {
    const raw = D1('AAPL');
    const { S } = await run({ daily: { AAPL: raw }, hourly: { AAPL: FX('barfix-SYNTHETIC-AAPL-low-reject.1h.json') }, price: { AAPL: PX('AAPL') } }, MID);
    const r = S.AAPL;
    show('E  SYNTHETIC low reject', r);
    row('E: not rebuilt; 12-22 dropped; reason is the self-check\'s', `${r.channel?.repairedBars?.length}/${JSON.stringify(r.channel?.droppedNoClose)}/${/^the hourly bars do not reproduce the intact daily bars within 0\.25% \(low 1\.5%/.test(r.channel?.dropReasons?.[0] || '')}`, '0/["2026-12-22"]/true');
    const old = direct(raw, {}, { ...midCtx(r, []), barfix: null }, r.price);
    const bare = c => JSON.stringify({ ...c, dropReasons: undefined });
    row('  the row still renders: the block is the unrepaired reading, dropReasons aside', bare(r.channel) === bare(old.ch.channel), true);
    row('  channel.z === swingZ', r.channel?.z === r.swingZ, true);
  }
  // F. The hourly fetch fails, is refused, or is short.
  {
    const short = structuredClone(H1('AAPL')), res = short.chart.result[0], q = res.indicators.quote[0];
    const drop = res.timestamp.findIndex(t => etOf(t) === '2026-12-22' && new Date(t * 1000).toISOString().endsWith('20:30:00.000Z'));
    res.timestamp.splice(drop, 1); for (const f of Object.keys(q)) q[f].splice(drop, 1);   // SYNTHETIC: the 15:30 ET bar removed, 6 of 7 left
    for (const [lbl, h, re] of [['500', 500, /^the hourly chart fetch failed \(Yahoo 500\); one attempt, not retried$/],
      ['429', 429, /^the hourly chart fetch failed \(Yahoo 429\); one attempt, not retried$/], ['6 of 7 bars (SYNTHETIC)', short, /^6 of the 7 hourly bars of the 2026-12-22 regular session Yahoo published are present and non-null; all 7 are required$/]]) {
      const { S, hourly } = await run({ daily: { AAPL: D1('AAPL') }, hourly: { AAPL: h }, price: { AAPL: PX('AAPL') } }, MID);
      const r = S.AAPL;
      console.log(`     F  ${lbl}: ${r.channel?.dropReasons?.[0]}`);
      row(`F ${lbl}: dropped with the reason; one attempt; the row renders`, `${JSON.stringify(r.channel?.droppedNoClose)}/${re.test(r.channel?.dropReasons?.[0] || '')}/${hourly.length}/${r.channel != null && r.channel.z === r.swingZ}`, '["2026-12-22"]/true/1/true');
    }
  }
  // G. After the close: the rebuilt 12-22 sits inside the volume average and is skipped.
  {
    const raw = D1('AAPL'), { S } = await run({ daily: { AAPL: raw }, hourly: { AAPL: H1('AAPL') }, price: { AAPL: PX('AAPL') } }, EVE);
    const r = S.AAPL, p = r.channel?.repairedBars?.[0];
    const res = raw.chart.result[0], vol = res.indicators.quote[0].volume, dates = res.timestamp.map(etOf);
    const i23 = dates.indexOf('2026-12-23'), base = dates.slice(i23 - 20, i23).map((d, k) => ({ d, v: vol[i23 - 20 + k] })).filter(x => x.d !== '2026-12-22');
    const avg = base.reduce((a, x) => a + x.v, 0) / base.length, want = Math.round(vol[i23] / avg * 100) / 100;
    show('G  AAPL, 17:30 ET 2026-12-23', r);
    console.log(`       volume: 12-23 ${vol[i23]} / mean of ${base.length} real bars ${avg.toFixed(1)} = ${want} (12-22 left out) · shipped ${r.channel?.breaking?.volumeRatio}`);
    row('G: the average skips the rebuilt bar (19 real bars)', `${base.length}/${r.channel?.breaking?.volumeRatio}`, `19/${want}`);
    row('  12-23 is the last completed; 12-22 keeps the hourly close (its previous close belongs to the 12-23 quote, not the latest completed)', `${r.channel?.asOf}/${p?.closeSource}`, '2026-12-23/hourly');
    row('  channel.z === swingZ', r.channel?.z === r.swingZ, true);
  }
  // H. No empty entry: zero extra fetches and the very reading the pure functions give.
  {
    const daily = Object.fromEntries(['AAPL', 'AMZN', 'AVGO'].map(s => [s, keepOnly(D1(s), d => d <= '2026-12-21')]));
    const { S, ext: e, kv, hourly } = await run({ daily, hourly: {}, price: { AAPL: PX('AAPL'), AMZN: PX('AMZN'), AVGO: PX('AVGO') } }, MID);
    console.log(`     H  AAPL, AMZN, AVGO, entries after 12-21 removed: ${e} external calls, ${hourly.length} hourly, ${kv} KV calls`);
    row('H: external calls 2N + ceil(N/20) = 7, hourly 0; KV 2N (analysis: + plan:) = 6', `${e}/${hourly.length}/${kv}`, '7/0/6');
    for (const s of ['AAPL', 'AMZN', 'AVGO']) {
      const r = S[s], want = direct(daily[s], {}, { ...midCtx(r, []), barfix: null }, r.price);
      row(`  ${s}: block and swing fields byte-identical to the pure functions; new keys []`,
        `${JSON.stringify(r.channel) === JSON.stringify(want.ch.channel)}/${Object.keys(want.sw).every(k => JSON.stringify(r[k]) === JSON.stringify(want.sw[k]))}/${JSON.stringify(r.channel?.repairedBars)}${JSON.stringify(r.channel?.dropReasons)}`, 'true/true/[][]');
    }
  }
  // I. Cost: 15 symbols, none and all rebuilt.
  {
    const names = Array.from({ length: 15 }, (_, i) => `R${String(i + 1).padStart(2, '0')}`);
    const all = (d, h) => ({ daily: Object.fromEntries(names.map(s => [s, d])), hourly: Object.fromEntries(names.map(s => [s, h])), price: Object.fromEntries(names.map(s => [s, PX('AAPL')])) });
    const none = await run(all(keepOnly(D1('AAPL'), d => d <= '2026-12-21'), H1('AAPL')), MID);
    const each = await run(all(D1('AAPL'), H1('AAPL')), MID);
    console.log(`     I  15 symbols: no empty entry ${none.ext} ext / ${none.kv} KV · all 15 rebuilt ${each.ext} ext / ${each.kv} KV, ${each.hourly.length} hourly`);
    row('I: 15, normal day: 2N + ceil(N/20) = 31 ext, KV 2N = 30', `${none.ext}/${none.kv}`, '31/30');
    row('  15, all rebuilt: 31 + 15 = 46 ext; the rebuild adds no KV call', `${each.ext}/${each.kv}`, '46/30');
    row('  every row rebuilt, channel.z === swingZ', names.every(s => each.S[s].channel?.repairedBars?.length === 1 && each.S[s].channel.z === each.S[s].swingZ), true);
  }
}

/* ── What the Channels board draws from (2026-12-31) ──────────────────────── */
const ALL = Object.entries(F).filter(([n]) => n !== 'short');
console.log('\n§10 SERIES AND evalX: the bars the line was fitted on');
{
  const seriesRow = (label, b, r, evalX) => {
    const c = r.channel, s = c.series, f = fit(b), L = x => f.c + f.m * x;
    const line = x => c.mid + c.slopePerBar * (x - c.evalX);
    console.log(`     ${label}: ${c.state} · ${s.dates[0]} … ${s.dates.at(-1)} · evalX ${c.evalX} · line at x=29 ${line(29).toFixed(4)} against ${L(29).toFixed(4)}`);
    row(`${label}: three arrays of regBars; x 0…29; asOf last; evalX`, `${s.dates.length}/${s.closes.length}/${s.x.join()}/${s.dates.at(-1) === c.asOf}/${c.evalX}`,
      `30/30/${Array.from({ length: 30 }, (_, i) => i).join()}/true/${evalX}`);
    row('  dates strictly increasing', s.dates.every((d, i) => !i || d > s.dates[i - 1]), true);
    row('  dates and closes are the last 30 bars\'', JSON.stringify([s.dates, s.closes]), JSON.stringify([b.slice(-30).map(x => x.iso), b.slice(-30).map(x => r2(x.close))]));
    row('  line at the last bar, from the shipped numbers', line(29), L(29), 0.01);
    row('  line at evalX', line(c.evalX), L(evalX), 0.01);
    row('  lower rail = line at evalX − railZ·σ', c.rails.lower, line(c.evalX) - 1.5 * c.sigma, 0.01 + 1e-9);
    row('  upper rail = line at evalX + railZ·σ', c.rails.upper, line(c.evalX) + 1.5 * c.sigma, 0.01 + 1e-9);
  };
  for (const [name, b] of ALL) seriesRow(name, b, read(b, -1.7), 30);
  { const b = F.range, today = b.at(-1).iso;
    seriesRow('settled today: read at the last bar', b, W.channelRead(b, 101, { ...CTX, today, etHour: 17 }), 29);
    seriesRow('forming today: the bar is not in the series', b.slice(0, -1), W.channelRead(b, 101, { ...CTX, today, etHour: 10 }), 30); }
  row('evalX is the swing column\'s swingEvalX', ALL.every(([, b]) => read(b, -1.7).channel.evalX === swingOf(b, -1.7).swingEvalX), true);
  row('series keys: no highs, lows or volume', Object.keys(read(F.range).channel.series).join(), 'dates,closes,x');
  row('a not_channel row ships it', `${read(F.uptrend).channel.state}/${read(F.uptrend).channel.series.dates.length}`, 'not_channel/30');
  row('a null channel does not', read(F.short).channel, null);
  // Dropped: absent, and the window reaches one session further back.
  const gapDate = F.range.at(-10).iso, holed = F.range.map(x => x.iso === gapDate ? { ...x, close: null } : x);
  const h = W.channelRead(holed, 100, CTX).channel;
  row('dropped bar: absent, length still 30, starts one bar earlier', `${h.series.dates.includes(gapDate)}/${h.series.dates.length}/${h.series.dates[0]}`, `false/30/${F.range.at(-31).iso}`);
  // Rebuilt: present at its rebuilt close.
  const reb = F.range.map(x => x.iso === gapDate ? { ...x, close: 101.234, volume: null } : x);
  const g = W.channelRead(reb, 100, { ...CTX, barfix: { rebuilt: [{ d: gapDate, provenance: { date: gapDate } }], failed: [] } }).channel;
  row('rebuilt bar: present at its rebuilt close, length 30', `${g.series.closes[g.series.dates.indexOf(gapDate)]}/${g.series.dates.length}/${g.repairedBars.length}`, '101.23/30/1');
}
console.log('\n§11 near: display-only, on mid rows whose gate passed');
/* The new keys, for "nothing else moved" comparisons; a near row's plan is new too. */
const bareOf = r => JSON.stringify({ ...r, channel: r.channel && { ...r.channel, near: 0, checks: 0, checksPassed: 0, plan: r.channel.near ? 0 : r.channel.plan } });
{
  const n = (b, z, ctx) => { const c = read(b, z, ctx).channel; return `${c.z}/${c.state}/${c.near}`; };
  for (const [z, state, near] of [[1.19, 'mid', false], [1.2, 'mid', true], [1.49, 'mid', true], [1.5, 'at_rail', false]]) {
    row(`range at −${z}`, n(F.range, -z), `${-z}/${state}/${near ? 'lower' : null}`);
    row(`  and at +${z}`, n(F.range, z), `${z}/${state}/${near ? 'upper' : null}`);
  }
  for (const z of [-1.3, 1.3]) row(`gate failed at ${z}`, n(F.uptrend, z), `${z}/not_channel/null`);
  row('breaking at −1.3', n(F.break2, -1.3), '-1.3/breaking/null');
  row('confirmed turn at −1.3 (inside the turn zone)', n(F.turn, -1.3), '-1.3/turn_confirmed/null');
  /* nearZ 99 switches `near` off through the research argument: every other field must be
     the same bytes, over every fixture, both mirrors and a sweep of z. */
  let same = 0, total = 0, on = 0;
  for (const [, b0] of ALL) for (const b of [b0, mirror(b0)]) for (let z = -2.8; z <= 2.8; z += 0.1) for (const rating of ['BUY', 'SELL', null]) {
    const px = at(b, z), a = W.channelRead(b, px, { ...CTX, rating }), off = W.channelRead(b, px, { ...CTX, rating }, { nearZ: 99 });
    total++; if (a.channel.near) on++;
    if (off.channel.near === null && a.channel.state === off.channel.state && a.channel.confidence === off.channel.confidence
      && bareOf(a) === bareOf({ ...off, channel: { ...off.channel, plan: a.channel.near ? 0 : off.channel.plan } })) same++;
  }
  console.log(`     ${total} readings, near set on ${on}`);
  row('state, confidence and the rest are byte-identical with near off', `${same}/${total}`, `${total}/${total}`);
  row('  and the sweep did reach near rows', on > 0, true);
}
console.log('\n§12 THE PLAN ON near ROWS: the at_rail plan on that side');
for (const [name, b, d] of [['lower', F.range, 1], ['upper', mirror(F.range), -1]]) {
  const px = at(b, -1.3 * d), c = read(b, -1.3 * d).channel, p = c.plan, rail = read(b, -1.6 * d).channel, L = k => r2(at(b, k));
  console.log(`     ${name}: near ${c.near} · side ${c.side} · plan ${JSON.stringify(p)}`);
  row(`${name}: near, side mid, plan shipped, no call or grade`, `${c.near}/${c.side}/${p != null}/${c.call}/${c.confidence}`, `${name}/mid/true/null/null`);
  const fixed = q => JSON.stringify([q.entryLow, q.entryHigh, q.targetMid, q.targetFar, q.voidClose, q.againstTilt, q.targetMidDriftPerBar]);
  row('  levels and tilt equal the at_rail plan on the same bars', `${rail.state}/${fixed(p) === fixed(rail.plan)}`, 'at_rail/true');
  row('  levels, from the second regression', `${p.entryLow}/${p.entryHigh}/${p.targetMid}/${p.targetFar}/${p.voidClose}`,
    (d > 0 ? [L(-2), L(-1.5)] : [L(1.5), L(2)]).concat(L(0), L(2 * d), L(-2.5 * d)).join('/'));
  row('  rrMid / rrFar / rrReason', `${p.rrMid}/${p.rrFar}/${p.rrReason}`, `${r2((L(0) - px) * d / ((px - L(-2.5 * d)) * d))}/${r2((L(2 * d) - px) * d / ((px - L(-2.5 * d)) * d))}/null`);
  row('  extended, and by how much', `${p.extended}/${p.extendedPct}`, `true/${r2((px - L(-1.5 * d)) * d / px * 100)}`);
}
row('mid but not near: still no plan', read(F.range, -1.19).channel.plan, null);
console.log('\n§13 checks: five entries, each read from the grade\'s own input');
{
  const ORDER = 'at_edge,tilt_ok,touched,earnings_ok,turned';
  const lean = (b, k) => b.map((x, i) => ({ ...x, high: x.high + k * i, low: x.low + k * i, close: x.close + k * i }));
  /* What each entry must equal, from the block's OTHER shipped fields. */
  const expected = c => [c.state === 'at_rail' || c.state === 'turn_confirmed', c.plan?.againstTilt === false,
    c.touches.lower + c.touches.upper >= 3, !c.vetoes.some(v => v.kind === 'earnings'), c.turn.confirmed].join();
  const flags = c => c.checks?.map(x => x.pass).join() ?? null;
  const pool = [...ALL, ['falling', lean(F.turn, -0.2)], ['rising', lean(mk(tail(50, 4, 3, 0.8, 86)), 0.7)]];
  for (const [name, b] of pool) for (const [lbl, x, z] of [['at −1.7', b, -1.7], ['at −1.3', b, -1.3], ['mirror at +1.3', mirror(b), 1.3]]) {
    const c = read(x, z).channel, on = c.state === 'at_rail' || c.state === 'turn_confirmed' || c.near != null;
    row(`${name} ${lbl}: ${c.state}${c.near ? `, near ${c.near}` : ''}`, `${flags(c)}/${c.checksPassed}`,
      on ? `${expected(c)}/${expected(c).split(',').filter(v => v === 'true').length}` : 'null/null');
  }
  // The sweep: agreement on every row, and the grade against the checks.
  let n = 0, agree = 0, high = 0, highFive = 0, five = 0, missAgree = 0, graded = 0, shape = 0;
  for (const [, b0] of pool) for (const b of [b0, mirror(b0)]) for (let z = -2.8; z <= 2.8; z += 0.1)
    for (const [rating, daysToEarnings, quoteType] of [['BUY', 60, null], ['SELL', 60, null], ['BUY', 5, null], ['SELL', null, 'EQUITY'], ['BUY', null, 'ETF'], [null, -3, null]]) {
      const c = W.channelRead(b, at(b, z), { ...CTX, rating, daysToEarnings, quoteType }).channel;
      if (!c.checks) continue;
      n++; if (flags(c) === expected(c)) agree++;
      if (c.checks.map(x => x.key).join() === ORDER && c.checks.every(x => Object.keys(x).join() === 'key,pass,detail' && typeof x.pass === 'boolean' && x.detail)) shape++;
      if (c.checksPassed === 5) five++;
      if (c.confidence === 'high') { high++; if (c.checksPassed === 5) highFive++; }
      if (c.confidence) { graded++; const m = kinds(c.confidenceMissing).split(','), p = Object.fromEntries(c.checks.map(x => [x.key, x.pass]));
        if (p.touched === !m.includes('touches') && p.tilt_ok === !m.includes('tilt') && p.earnings_ok === !m.includes('earnings') && p.at_edge && p.turned) missAgree++; }
    }
  console.log(`     ${n} rows with checks · graded ${graded} · high ${high} · five of five ${five}`);
  row('every pass equals the grade\'s own input', `${agree}/${n}`, `${n}/${n}`);
  row('fixed order, { key, pass, detail }, never empty', `${shape}/${n}`, `${n}/${n}`);
  row('on graded rows, a failed check is exactly a confidenceMissing entry', `${missAgree}/${graded}`, `${graded}/${graded}`);
  row('every High row passes all five', `${highFive}/${high}`, `${high}/${high}`);
  row('  and the sweep reached High rows and rows with checks', `${high > 0}/${n > 0}`, 'true/true');
  const five5 = (label, ctx, z, want) => { const c = read(F.turn, z, ctx).channel; row(label, `${c.checksPassed}/${c.confidence}/[${kinds(c.confidenceMissing)}]`, want); };
  five5('5 of 5 and rated BUY: high', { rating: 'BUY' }, -1.7, '5/high/[]');
  five5('5 of 5 and rated SELL: NOT high', { rating: 'SELL' }, -1.7, '5/moderate/[verdict]');
  five5('5 of 5 and no rating: NOT high', {}, -1.7, '5/moderate/[verdict]');
  five5('5 of 5 past the void level: NOT high', { rating: 'BUY' }, -2.7, '5/moderate/[void]');
  const pass = (ctx) => { const x = read(F.turn, -1.7, ctx).channel.checks[3]; return `${x.pass}: ${x.detail}`; };
  row('ETF with no earnings date passes', pass({ daysToEarnings: null, quoteType: 'ETF' }), 'true: a fund reports no earnings');
  row('stock with no earnings date fails', pass({ daysToEarnings: null, quoteType: 'EQUITY' }), 'false: no earnings date available, so the earnings veto could not be tested');
  row('14 days fails / 15 passes', `${pass({ daysToEarnings: 14 })} / ${pass({ daysToEarnings: 15 })}`, 'false: earnings in 14 days, within 14 / true: earnings in 15 days, outside 14');
  row('a past date passes', pass({ daysToEarnings: -3 }), 'true: the earnings date on file has passed');
  for (const x of [read(F.turn, -1.7), read(F.range, -1.3)]) for (const k of x.channel.checks) console.log(`     ${k.key} ${k.pass}: ${k.detail}`);
}
console.log('\n§14 DISTANCES TO THE RAILS, AND rrMid, worked by hand');
{
  /* F.range, line read at x = 30: rails 95.45 / 104.04, midline 99.74, void 92.58 (§4's
     second regression gives the same). Its mirror: 95.96 / 104.55, 100.26, 107.42.
       94.50        floor 0.95/94.50 = 1.005    ceiling 9.54/94.50 = 10.095   rr 5.24/1.92 = 2.729
       96.00        floor −0.55/96.00 = −0.573  ceiling 8.04/96.00 = 8.375    rr 3.74/3.42 = 1.094
       105, mirror  floor −9.04/105 = −8.610    ceiling −0.45/105 = −0.429    rr 4.74/2.42 = 1.959 */
  const seen = (b, px) => { const c = W.channelRead(b, px, CTX).channel;
    return `${c.state}/${c.near}/${c.rails.lower}/${c.rails.upper}/${c.pctToFloor}/${c.pctToCeiling}/${c.plan?.rrMid ?? null}/${c.distanceReason}`; };
  row('94.50, past the lower rail', seen(F.range, 94.5), 'at_rail/null/95.45/104.04/1/10.1/2.73/null');
  row('96.00, near the lower rail', seen(F.range, 96), 'mid/lower/95.45/104.04/-0.6/8.4/1.09/null');
  row('105.00 on the mirror, past the upper rail', seen(mirror(F.range), 105), 'at_rail/null/95.96/104.55/-8.6/-0.4/1.96/null');
  row('97.00, mid-channel: distances, no plan', seen(F.range, 97), 'mid/null/95.45/104.04/-1.6/7.3/null/null');
  const up = read(F.uptrend).channel;
  row('gate failed: both null, with a reason', `${up.pctToFloor}/${up.pctToCeiling}/${up.distanceReason}`, 'null/null/the gate failed, so there is no channel to measure to');
  const zero = W.channelRead(F.range, 0, CTX).channel;
  row('a price of 0: both null, with a reason, never Infinity', `${zero.pctToFloor}/${zero.pctToCeiling}/${zero.distanceReason}`, 'null/null/the live price 0 is not positive');
  const none = W.channelRead(F.range, null, CTX);
  row('no live price: the block itself is null, and says so', `${none.channel}/${none.channelReason}`, 'null/no live price');
}
console.log('\n§15 WHAT THE NEW KEYS COST ON THE WIRE');
{
  const NEW = ['series', 'evalX', 'near', 'checks', 'checksPassed', 'pctToFloor', 'pctToCeiling', 'distanceReason'];
  const bytes = x => Buffer.byteLength(JSON.stringify(x));
  const bare = c => { const o = { ...c }; for (const k of NEW) delete o[k]; if (c.near) o.plan = null; return o; };
  const by = {}, blocks = [];
  for (const [, b0] of ALL) for (const b of [b0, mirror(b0)]) for (const z of [-1.7, -1.3, 0.3, 1.3]) {
    const c = read(b, z, { rating: 'BUY' }).channel, k = c.near ? 'mid, near' : c.state;
    blocks.push(c); (by[k] ??= []).push([bytes(bare(c)), bytes(c)]);
  }
  const avg = (a, i) => Math.round(mean(a.map(x => x[i])));
  for (const [k, a] of Object.entries(by)) console.log(`     ${k.padEnd(15)} n ${String(a.length).padEnd(3)} before ${avg(a, 0)} · after ${avg(a, 1)} · added ${avg(a, 1) - avg(a, 0)} bytes per row`);
  const rows41 = Array.from({ length: 41 }, (_, i) => blocks[i % blocks.length]), zip = x => gzipSync(JSON.stringify(x)).length;
  const was = rows41.map(bare);
  console.log(`     41 rows, all states mixed: ${bytes(was)} → ${bytes(rows41)}, added ${bytes(rows41) - bytes(was)} bytes · gzipped ${zip(was)} → ${zip(rows41)}`);
  row('every block carries all eight new keys', blocks.every(c => NEW.every(k => k in c)), true);
  row('41 rows add under 64 KB before compression', bytes(rows41) - bytes(was) < 65536, true);
}
globalThis.fetch = realFetch;

if (process.argv[2] && process.argv[3] === '--old-vs-new') {
  /* The 2026-12-18 settings change on saved responses: each name's state on its LATEST
     COMPLETED day, read after that day's close on its last 64 sessions (the live 3mo
     chart's length), under the old settings (by research param) and the new defaults.
     A response fetched before 21:00 UTC carries a forming bar for its fetch date; that
     entry and any later are dropped. Prints only; adds no comparisons. */
  const dir = process.argv[2], OLD = { stochMode: 'fast', cciPeriod: 20, macdFast: 12, macdSlow: 26, macdSignal: 9 };
  let manifest = {}; try { manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')).symbols || {}; } catch (_) {}
  console.log(`\n§10 OLD SETTINGS AGAINST NEW, latest completed day, ${dir}`);
  const tally2 = { old: {}, new: {} }, changed = [];
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.json')).sort()) {
    let res; try { res = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).chart?.result?.[0]; } catch (_) { continue; }
    const sym = f.slice(0, -5);
    if (!res || sym === 'SPY') continue;
    const at_ = manifest[sym]?.fetchedAt, fd = at_?.slice(0, 10), early = at_ && new Date(at_).getUTCHours() < 21;
    const bars = W.channelBarsFromChart(res).filter(b => Number.isFinite(b.close) && !(early && b.iso >= fd)).slice(-64);
    const last = bars.at(-1), ctx = { today: last?.iso, etHour: 17 };
    const o = last ? W.channelRead(bars, last.close, ctx, OLD) : { channel: null, channelReason: 'no bars' };
    const n = last ? W.channelRead(bars, last.close, ctx) : o;
    const so = o.channel?.state ?? 'null', sn = n.channel?.state ?? 'null';
    tally2.old[so] = (tally2.old[so] || 0) + 1; tally2.new[sn] = (tally2.new[sn] || 0) + 1;
    const sig = r => r.channel ? `[${r.channel.turn.signals}]` : `(${r.channelReason})`;
    console.log(`  ${sym.padEnd(6)} ${String(last?.iso).padEnd(10)} old ${so.padEnd(14)} ${sig(o).padEnd(36)} new ${sn.padEnd(14)} ${sig(n)}${so !== sn ? '   ← CHANGED' : ''}`);
    if (so !== sn) changed.push(`${sym} ${so} → ${sn}`);
  }
  const states = [...new Set([...Object.keys(tally2.old), ...Object.keys(tally2.new)])];
  console.log(`  state counts (old · new): ${states.map(s => `${s} ${tally2.old[s] || 0} · ${tally2.new[s] || 0}`).join('  |  ')}`);
  console.log(`  names whose state changed: ${changed.length ? changed.join(', ') : 'none'}`);
} else if (process.argv[2]) {
  console.log(`\n§9  SAVED YAHOO RESPONSES in ${process.argv[2]} (no earnings date or rating supplied)`);
  const now = new Date(), et = o => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', ...o }).format(now);
  const clock = { today: et({}), etHour: Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(now)) };
  for (const f of fs.readdirSync(process.argv[2]).filter(x => x.endsWith('.json'))) {
    const res = JSON.parse(fs.readFileSync(path.join(process.argv[2], f), 'utf8')).chart.result[0];
    const r = W.channelRead(W.channelBarsFromChart(res), res.meta.regularMarketPrice, clock);
    console.log(`\n${f.slice(0, -5)} at ${res.meta.regularMarketPrice}\n${JSON.stringify(r, null, 1)}`);
  }
}

/* Offline on fixed inputs, so the floor IS the fixed count. §9 prints and adds none. */
process.exit(reportVerdict({ label: 'channel detector', comparisons: t.comparisons, failures: t.failures, minComparisons: 511 }));
