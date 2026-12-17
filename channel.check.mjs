/* The channel detector — `channel` on every /api/watchlist/batch row.
 *
 *   node channel.check.mjs              offline, deterministic
 *   node channel.check.mjs <directory>  also prints the full block for every saved
 *                                       Yahoo v8 chart response (*.json) in it
 *
 * WHAT THIS CHECKS:
 *   1. Every indicator against a SECOND implementation written here, unrounded.
 *   2. The states: synthetic series with known answers, each rail and its mirror.
 *   3. `channel.z === swingZ` on every fixture.
 *   4. The plan levels and reward:risk, recomputed from a second regression.
 *   5. Grades: high, moderate with each single missing condition, and conflict.
 *   6. Missing measurements: null with a reason, never a zero.
 *   7. The REAL batch handler on stubbed I/O: the wiring, the envelope, and the
 *      calls it makes.
 *
 * BLIND SPOTS:
 *   - §7 stubs Yahoo and KV. It proves the handler's wiring, not a deployed one.
 *   - Saved responses exercise `channelRead` on live bars, not the batch path, and
 *     carry no earnings date or rating, so those print as unchecked / not agreed.
 *   - A fixture proves the rules do what they say. Nothing here measures whether the
 *     thresholds are any good: none has been scored against forward returns.
 */
import fs from 'fs';
import path from 'path';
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
  atRail:   mk(tail(57, 6, 0, 0)),
  turn:     mk(tail(57, 6, 2, 0.15)),
  backIn:   mk(tail(53, 4, 1, 0.4)),
  twoTouch: mk(tail(56, 8, 2, 0.15)),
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
const d2 = (bars, end) => (k2(bars, end) + k2(bars, end - 1) + k2(bars, end - 2)) / 3;
function cci2(bars) {
  const tp = bars.slice(-20).map(typical), m = mean(tp);
  return (tp[19] - m) / mean(tp.map(v => Math.abs(v - m))) / 0.015;
}
/* EMA as an explicit weighted sum of the whole history, not a recursion. */
const ema2 = (v, p, end) => {
  const q = 1 - 2 / (p + 1);
  let s = mean(v.slice(0, p)) * q ** (end - p + 1);
  for (let i = p; i <= end; i++) s += (1 - q) * v[i] * q ** (end - i);
  return s;
};
function hist2(closes) {
  const macd = [];
  for (let i = 25; i < closes.length; i++) macd.push(ema2(closes, 12, i) - ema2(closes, 26, i));
  return [3, 2, 1].map(b => macd[macd.length - b] - ema2(macd, 9, macd.length - b));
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
  const st = W.channelStoch(b), h = W.channelMacdHist(c), h2 = hist2(c);
  for (let i = 0; i < 3; i++) {
    row(`Stochastic %K, ${2 - i} bars back`, st.k[i], k2(b, n - 2 + i), 1e-9);
    row(`Stochastic %D, ${2 - i} bars back`, st.d[i], d2(b, n - 2 + i), 1e-9);
    row(`MACD histogram, ${2 - i} bars back`, h[i], h2[i], 1e-9);
  }
  row('CCI(20)', W.channelCci(b), cci2(b), 1e-9);
  row('Bollinger %B', W.channelPctB(c), pctB2(c), 1e-9);
  const ch = read(b).channel;
  row('shipped RSI(14), 1dp', ch.stretch.rsi, Math.round(rsi2(c) * 10) / 10);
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
  row('  signals', c.turn.signals.join(), 'stoch-cross,macd-hist');

  c = show('lower rail, closed back inside', read(F.backIn, -1.7));
  row('the third signal fires', c.turn.signals.join(), 'stoch-cross,back-inside');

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
  grade('two touches', F.twoTouch, -1.7, { rating: 'BUY' }, 'moderate', 'touches');
  grade('price beyond the void level', F.turn, -2.7, { rating: 'BUY' }, 'moderate', 'rrFar');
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
  const v = read(F.range).channel.vetoes;
  row('news is always listed as unchecked', v.map(x => `${x.kind}:${x.checked}`).join(), 'news:false');
}

console.log('\n§6  MISSING MEASUREMENTS');
{
  const nul = (label, r, re) => { console.log(`     ${r.channelReason}`); row(`${label}: channel is null`, r.channel, null); row('  reason', re.test(r.channelReason), true); };
  nul('20 bars', read(F.short), /^20 completed bars; the longest lookback needs 36/);
  const hole = (f, back, bars = F.range) => bars.map((b, i) => i === bars.length - back ? { ...b, [f]: null } : b);
  for (const f of ['high', 'low', 'close']) nul(`null ${f} 10 bars back`, W.channelRead(hole(f, 10), 100, CTX), new RegExp(`^no ${f} for `));
  row('a null 40 bars back only shortens the history', W.channelRead(hole('low', 40), 100, CTX).channel?.bars, 39);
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

console.log('\n§7  THE REAL BATCH HANDLER, stubbed I/O');
{
  /* Bars end two days ago so the line is read at x = 30 on any clock. */
  const day = 86400, end = Math.floor(Date.now() / 86_400_000) * day - 2 * day + 52_200;
  const chart = b => ({ chart: { result: [{ meta: { regularMarketPrice: 1 }, timestamp: b.map((_, i) => end - (b.length - 1 - i) * day),
    indicators: { quote: [{ close: b.map(x => x.close), high: b.map(x => x.high), low: b.map(x => x.low), volume: b.map(x => x.volume) }] } }] } });
  const names = ['TURN', 'OLD', 'SHORT', ...Array.from({ length: 12 }, (_, i) => `F${String.fromCharCode(65 + i)}`)];
  const barsOf = s => s === 'SHORT' ? F.short : s === 'TURN' || s === 'OLD' ? F.turn : F.range;
  const priceOf = s => s === 'SHORT' ? 100 : at(barsOf(s), s === 'TURN' || s === 'OLD' ? -1.7 : 0.3);
  respond = u => {
    const s = u.match(/(?:chart|quoteSummary)\/([A-Z]+)/)?.[1];
    if (!s || s === 'GONE') return new Response('{}', { status: 404 });
    return Response.json(u.includes('/chart/') ? chart(barsOf(s)) : { quoteSummary: { result: [{
      price: { regularMarketPrice: { raw: priceOf(s) } },
      calendarEvents: { earnings: { earningsDate: [{ raw: Math.floor(Date.now() / 1000) + 60 * day }] } } }] } });
  };
  const rec = (rating, age) => ({ rating, confidence: 60, recommendation: 'x', drivers: ['a'], summary: 's', ts: Date.now() - age });
  const store = { 'yahoo:crumb': { crumb: 'c', cookie: '', ts: Date.now() }, 'analysis:OLD': rec('BUY', 49 * 3600e3) };
  for (const s of names) store[`analysis:${s}`] ??= rec('BUY', 3600e3);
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
    minTouches: 2, highMinTouches: 3, highMinRrFar: 2, earningsVetoDays: 14, breakVolMult: 1.5, period: 14, bandBars: 20,
    rsiLow: 35, stochLow: 20, cciAbs: 100, minVotes: 2, minBars: 36 };
  row('envelope channelParams', JSON.stringify(body.channelParams), JSON.stringify(P));
  row('envelope swing fields unchanged', `${body.swingThreshold}/${body.swingBars}`, '1.5/30');
  const gone = (await batch('GONE')).stocks.GONE;
  console.log(`     GONE: ${gone.channelReason}`);
  row('chart fetch failed: null, and the reason says so', `${gone.channel}/${/chart/.test(gone.channelReason)}`, 'null/true');
}
globalThis.fetch = realFetch;

if (process.argv[2]) {
  console.log(`\n§8  SAVED YAHOO RESPONSES in ${process.argv[2]} (no earnings date or rating supplied)`);
  const now = new Date(), et = o => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', ...o }).format(now);
  const clock = { today: et({}), etHour: Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' }).format(now)) };
  for (const f of fs.readdirSync(process.argv[2]).filter(x => x.endsWith('.json'))) {
    const res = JSON.parse(fs.readFileSync(path.join(process.argv[2], f), 'utf8')).chart.result[0];
    const r = W.channelRead(W.channelBarsFromChart(res), res.meta.regularMarketPrice, clock);
    console.log(`\n${f.slice(0, -5)} at ${res.meta.regularMarketPrice}\n${JSON.stringify(r, null, 1)}`);
  }
}

/* Offline on fixed inputs, so the floor IS the fixed count. §8 prints and adds none. */
process.exit(reportVerdict({ label: 'channel detector', comparisons: t.comparisons, failures: t.failures, minComparisons: 177 }));
