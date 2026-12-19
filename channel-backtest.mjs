/* channel-backtest.mjs — RESEARCH. SHIPS NOTHING.
 *
 * Replays two years of daily bars through the channel detector (`channelRead` in
 * worker.js, imported exactly as channel.check.mjs imports it) and scores it and six
 * variants. Nothing here is read by the Worker or either page, and no result from it
 * changes a production default: that is a decision for a person, not this script.
 *
 *   node channel-backtest.mjs --fetch --dir <folder> --tickers AAPL,AMD,…   (or --tickers-file f)
 *        Yahoo /v8/finance/chart/{SYM}?range=2y&interval=1d, SPY added, SEQUENTIAL with a
 *        pause. Saved raw to <folder>/{SYM}.json with a manifest. A file already there is
 *        kept (pass --refetch to replace it), so a rerun is offline and reproducible.
 *   node channel-backtest.mjs --run <folder> [--results <file>]
 *        Offline replay (fetch is stubbed to throw). Results to the console and to
 *        <folder>/results-<run date>.txt, every event to <folder>/events-<run date>.json.
 *   node channel-backtest.mjs --selftest
 *        Synthetic series with known answers, through the same functions --run uses.
 *
 * NO LOOKAHEAD: day t's reading is `channelRead(bars[0..t], close[t], {today: date[t],
 * etHour: 17})`, i.e. bar t is the latest completed bar and the live price is its close.
 * Outcomes are read from bars t+1 … t+HORIZON only.
 *
 * BLIND SPOTS (also printed in the HONESTY section on every run): no earnings dates, no
 * verdict ratings, events that are not independent, an in-sample watchlist, no costs, and
 * one market regime. The live detector reads a 3mo chart; this replay hands it the whole
 * prefix unless --window N is given (63 ≈ 3mo), so Wilder/EMA-seeded indicators can differ
 * slightly from what the batch would have shipped on that day.
 */
import fs from 'fs';
import path from 'path';

const HORIZON = 20;          // sessions an event may stay open
const MIN_SERIES = 150;      // bars; a shorter series is skipped and named
const PAUSE_MS = 1500;       // between sequential Yahoo fetches
const ETHOUR_AFTER_CLOSE = 17;
const SINE_PERIOD = 24;   // selftest §1: wide enough (12, 20 and 28 confirm no turn) that the bar after a trough is still inside the turn zone

const argv = process.argv.slice(2);
const flag = k => argv.includes(k);
const opt = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };

/* ── fetch mode: no worker.js import, real network ───────────────────────── */
if (flag('--fetch')) {
  const dir = opt('--dir');
  if (!dir) throw new Error('--fetch needs --dir <folder>');
  let list = opt('--tickers') ? opt('--tickers').split(',')
    : opt('--tickers-file') ? (t => { try { return JSON.parse(t); } catch { return t.split(/[\s,]+/); } })(fs.readFileSync(opt('--tickers-file'), 'utf8'))
    : null;
  if (!list) throw new Error('--fetch needs --tickers A,B,C or --tickers-file <file>');
  list = [...new Set([...list.map(s => String(s).trim().toUpperCase()).filter(Boolean), 'SPY'])];
  const bad = list.filter(s => !/^[A-Z0-9.^=-]{1,12}$/.test(s));
  if (bad.length) throw new Error(`not ticker-shaped: ${bad.join(', ')}`);
  fs.mkdirSync(dir, { recursive: true });
  const manPath = path.join(dir, 'manifest.json');
  const man = fs.existsSync(manPath) ? JSON.parse(fs.readFileSync(manPath, 'utf8')) : { range: '2y', interval: '1d', symbols: {} };
  for (const [i, sym] of list.entries()) {
    const file = path.join(dir, `${sym}.json`);
    if (fs.existsSync(file) && !flag('--refetch')) { console.log(`${sym.padEnd(6)} kept (already saved)`); continue; }
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=2y&interval=1d`;
    let status = 'no-status', entries = null, note = null;
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
      status = r.status;
      const text = await r.text();
      if (r.ok) {
        const j = JSON.parse(text);
        entries = j?.chart?.result?.[0]?.timestamp?.length ?? 0;
        fs.writeFileSync(file, text);
      } else note = text.slice(0, 160);
    } catch (e) { note = e.message; }
    man.symbols[sym] = { status, entries, note, fetchedAt: new Date().toISOString() };
    console.log(`${sym.padEnd(6)} HTTP ${status} · ${entries ?? '-'} entries${note ? ` · ${note}` : ''}`);
    fs.writeFileSync(manPath, JSON.stringify(man, null, 1));
    if (i < list.length - 1) await new Promise(res => setTimeout(res, PAUSE_MS));
  }
  console.log(`\nsaved to ${dir}`);
  process.exit(0);
}

/* ── everything else is offline: stub fetch BEFORE the import (INSTR captures it) ── */
globalThis.fetch = async u => { throw new Error(`offline: the backtest makes no fetch (${u})`); };
const W = await import('./worker.js');
const DEF = W.channelParamDefaults();

/* The variants' parameter sets. V2 is the user's chart settings; everything not named
   is the shipped default. */
const CHART = { stochMode: 'slow', period: 14, stochSmooth: 3, stochD: 3, cciPeriod: 14,
  macdFast: 9, macdSlow: 21, macdSignal: 9, atrPeriod: 14, rsiPeriod: 14, rsiLow: 35 };
/* LEGACY: the shipped settings before 2026-12-18 (fast stochastic 14/3, CCI 20, MACD
   12/26/9). Named explicitly so V1 keeps reading them after the defaults became the
   chart settings, and the 2026-12-18 tables stay reproducible. */
const LEGACY = { stochMode: 'fast', stochD: 3, cciPeriod: 20, macdFast: 12, macdSlow: 26, macdSignal: 9 };
const PARAM_SETS = {
  default:  null,           // the CURRENT defaults: the chart settings since 2026-12-18
  legacy:   LEGACY,
  chart:    CHART,
  allThree: { ...CHART, turnRule: 'all-three' },
  priorBar: { ...CHART, turnRule: 'prior-bar' },
  eachRail: { ...CHART, touchRule: 'each-rail' },
};
const VARIANTS = [
  { id: 'V0', set: 'default',  entry: 'at_rail', label: 'at-rail entry, no turn required' },
  { id: 'V1', set: 'legacy',   entry: 'turn',    label: 'turn_confirmed, the pre-2026-12-18 settings (fast stoch 14/3 · CCI 20 · MACD 12/26/9)' },
  { id: 'V2', set: 'chart',    entry: 'turn',    label: 'V1 with the chart settings (slow stoch 14,3,3 · CCI 14 · MACD 9/21/9), the defaults since 2026-12-18' },
  { id: 'V3', set: 'allThree', entry: 'turn',    label: 'V2, turn needs %K cross AND MACD turn AND back-inside' },
  { id: 'V4', set: 'priorBar', entry: 'turn',    label: 'V2, plus a close beyond the prior bar\'s high (BUY) / low (SELL)' },
  { id: 'V5', set: 'eachRail', entry: 'turn',    label: 'V2, gate needs a touch on EACH rail' },
  { id: 'V6', set: 'default',  entry: 'fade',    label: 'fade an extended trend: not_channel AND swingSignal' },
];

const r2 = v => Math.round(v * 100) / 100;
const median = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const pct = (x, d = 1) => x == null ? 'n/a' : (x * 100).toFixed(d);
const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;

/** A saved v8 response → sessions `{iso, open, high, low, close, volume}`, oldest first.
 *  The detector's own parser, plus the open it does not keep, then the detector's own
 *  rule: an entry with no finite close is not a session and is dropped. */
function seriesFrom(res) {
  const parsed = W.channelBarsFromChart(res);
  const ts = res.timestamp || [], q = res.indicators?.quote?.[0] || {};
  const opens = ts.flatMap((t, i) => Number.isFinite(t) ? [num(q.open?.[i])] : []);
  const all = parsed.map((b, i) => ({ ...b, open: opens[i] ?? null }));
  const bars = all.filter(b => Number.isFinite(b.close));
  const dupes = bars.filter((b, i) => i && b.iso === bars[i - 1].iso).length;
  return { bars, droppedNoClose: all.length - bars.length, dupes,
    nullHL: bars.filter(b => b.high == null || b.low == null).length, nullOpen: bars.filter(b => b.open == null).length };
}

/** The compact per-day reading the scorer needs. */
function compact(r) {
  const c = r.channel;
  if (!c) return { state: null, reason: r.channelReason };
  return { state: c.state, side: c.side, call: c.call, z: c.z, mid: c.mid, sigma: c.sigma, tilt: c.tilt,
    tl: c.touches.lower, tu: c.touches.upper,
    plan: c.plan && { targetMid: c.plan.targetMid, targetFar: c.plan.targetFar, voidClose: c.plan.voidClose, againstTilt: c.plan.againstTilt, rrMid: c.plan.rrMid } };
}

/** NO LOOKAHEAD. Every param set read on bars[0..t] (or its last `window`), clock set so
 *  bar t is the latest completed bar and the price is its close. `guard` counts the
 *  assertion that no input bar is dated after t. */
function replay(bars, sets, { window = null, guard = { checked: 0, violations: 0 }, only = null } = {}) {
  const start = DEF.minBars - 1, days = new Array(bars.length).fill(null);
  for (let t = start; t < bars.length; t++) {
    if (only && !only.has(t)) continue;       // the selftest's per-event trap reads one day
    const from = window ? Math.max(0, t + 1 - window) : 0;
    const input = bars.slice(from, t + 1), asOf = bars[t].iso;
    const ctx = { today: asOf, etHour: ETHOUR_AFTER_CLOSE };
    const day = { t };
    for (const [name, params] of Object.entries(sets)) day[name] = compact(W.channelRead(input, bars[t].close, ctx, params));
    day.swingSignal = W.swingChannel(input.map(b => ({ iso: b.iso, close: b.close })), bars[t].close, asOf, ETHOUR_AFTER_CLOSE).swingSignal;
    guard.checked++;
    if (input.some(b => b.iso > asOf) || input[input.length - 1] !== bars[t]) guard.violations++;
    days[t] = day;
  }
  return { days, start, guard };
}

/** One event's outcome, from bars after t only, with its levels held fixed.
 *  hitMid: a later high (BUY) / low (SELL) reaches targetMid before a later CLOSE is
 *  beyond voidClose. hitVoid: such a close first. A bar that does both is hitVoid
 *  (sameBar). timeout: neither inside the horizon; truncated: the data ends first. */
function resolve(bars, t, dir, lv, H = HORIZON) {
  const n = bars.length, last = Math.min(t + H, n - 1);
  const reach = (b, x) => x != null && (dir > 0 ? b.high != null && b.high >= x : b.low != null && b.low <= x);
  let outcome = null, j0 = null, sameBar = false, farJ = null, voidJ = null;
  for (let j = t + 1; j <= last; j++) {
    const b = bars[j], beyond = dir > 0 ? b.close < lv.voidClose : b.close > lv.voidClose;
    if (farJ == null && reach(b, lv.targetFar)) farJ = j;
    if (beyond) voidJ = j;
    if (outcome == null) {
      if (beyond) { outcome = 'hitVoid'; j0 = j; sameBar = reach(b, lv.targetMid); }
      else if (reach(b, lv.targetMid)) { outcome = 'hitMid'; j0 = j; }
    }
    if (voidJ != null) break;                 // nothing after the void counts
  }
  if (outcome == null) { if (t + H <= n - 1) { outcome = 'timeout'; j0 = t + H; } else { outcome = 'truncated'; j0 = n - 1; } }
  const farBeforeVoid = lv.targetFar == null ? null : farJ != null && (voidJ == null || farJ < voidJ);
  /* Return: in at the NEXT session's open; out at the target (or that bar's open if it
     opened past the target, the price a resting order fills at), at the CLOSE that
     voided, or at the close on the timeout bar. Signed for the trade's direction. */
  const entry = bars[t + 1]?.open ?? null;
  let exit = null;
  if (outcome === 'hitMid') { const o = bars[j0].open; exit = o != null && dir * (o - lv.targetMid) >= 0 ? o : lv.targetMid; }
  else if (outcome === 'hitVoid' || outcome === 'timeout') exit = bars[j0].close;
  const ret = entry != null && exit != null && outcome !== 'truncated' ? dir * (exit - entry) / entry * 100 : null;
  const gapTarget = entry != null && dir * (entry - lv.targetMid) >= 0;
  const gapVoid = entry != null && dir * (entry - lv.voidClose) < 0;
  /* On a void: how far the exit close landed BEYOND the void level, as a % of the entry
     price (positive = past it), and whether the voiding bar OPENED beyond the level (a
     gap through it) rather than crossing it during a normal session. */
  const voidPast = outcome === 'hitVoid' && entry != null ? dir * (lv.voidClose - exit) / entry * 100 : null;
  const voidBarGap = outcome === 'hitVoid' ? bars[j0].open != null && dir * (bars[j0].open - lv.voidClose) < 0 : null;
  return { outcome, j0, sessions: j0 - t, sameBar, farBeforeVoid, entry, exit, ret, gapTarget, gapVoid, voidPast, voidBarGap,
    endT: outcome === 'timeout' ? t + H : j0 };
}

/** Episodes, not days: an event opens on a day the entry holds for a (side) with no
 *  event open on it, and that side stays closed through the event's resolution bar
 *  (or its horizon). */
function collectEvents(n, start, entryAt, resolveAt) {
  const openUntil = { 1: -1, [-1]: -1 }, events = [];
  for (let t = start; t < n; t++) {
    const e = entryAt(t);
    if (!e || t <= openUntil[e.dir]) continue;
    const out = resolveAt(t, e);
    events.push({ t, ...e, ...out });
    openUntil[e.dir] = out.endT;
  }
  return events;
}

/** The entry condition of variant `v` on day `d`, with the levels it would be scored on. */
function entryOf(v, d, close) {
  const rd = d?.[v.set];
  if (!rd?.state) return null;
  if (v.entry === 'at_rail' && rd.state === 'at_rail' && rd.plan) return { dir: rd.side === 'lower' ? 1 : -1, lv: rd.plan, rd };
  if (v.entry === 'turn' && rd.state === 'turn_confirmed' && rd.plan) return { dir: rd.call === 'BUY' ? 1 : -1, lv: rd.plan, rd };
  if (v.entry === 'fade' && rd.state === 'not_channel' && d.swingSignal) {
    const dir = d.swingSignal === 'BUY' ? 1 : -1;
    return { dir, lv: { targetMid: rd.mid, targetFar: null, voidClose: r2(close - dir * rd.sigma) }, rd };
  }
  return null;
}

/** Base rate: the variant's median target and void distances for this ticker and side,
 *  applied from EVERY day's close in the same direction. Each entry's return is taken by
 *  `resolve`, exactly as an event's is (next open in; target / voiding close / 20th close
 *  out, the same gap handling). */
function baseRate(bars, start, dir, dT, dV) {
  let hit = 0, n = 0;
  const rets = [];
  for (let k = start; k < bars.length; k++) {
    const c = bars[k].close;
    const r = resolve(bars, k, dir, { targetMid: c * (1 + dir * dT), targetFar: null, voidClose: c * (1 - dir * dV) });
    if (r.outcome === 'truncated') continue;
    n++; if (r.outcome === 'hitMid') hit++;
    if (r.ret != null) rets.push(r.ret);
  }
  return n ? { rate: hit / n, n, rets } : null;
}

/** Event-weighted pool of base-rate entries: each (ticker, side) group counts as many
 *  times as the variant has events in it, matching how the base RATE is weighted. Mean is
 *  Σ k·μ / Σ k; its SE treats the entries in a group as independent, which overlapping
 *  20-session windows are not. Median is the weighted median (weight k / n per entry). */
function pooledBase(groups) {
  const gs = groups.filter(g => g.rets.length);
  const K = gs.reduce((a, g) => a + g.k, 0);
  if (!K) return { n: 0, mean: null, median: null, se: null };
  let m = 0, v = 0;
  for (const g of gs) {
    const mu = mean(g.rets), sd2 = g.rets.length > 1 ? g.rets.reduce((a, x) => a + (x - mu) ** 2, 0) / (g.rets.length - 1) : 0;
    m += g.k * mu; v += g.k ** 2 * sd2 / g.rets.length;
  }
  const w = gs.flatMap(g => g.rets.map(x => [x, g.k / g.rets.length])).sort((a, b) => a[0] - b[0]);
  const half = w.reduce((a, x) => a + x[1], 0) / 2;
  let acc = 0, med = null;
  for (const [x, wt] of w) { acc += wt; if (acc >= half) { med = x; break; } }
  return { n: w.length, mean: m / K, median: med, se: Math.sqrt(v) / K };
}
const sdOf = a => { if (a.length < 2) return null; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const quantile = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]; };   // nearest rank

/* Tickers left out of every pooled figure, each with its reason. Still replayed, so the
   sensitivity section can show what including it would change. */
const EXCLUDE = { SNDK: 'price history unexplained: 6.38 on 2025-09-02 against 88.03 at the end, and the response carries no split events' };

/* ── selftest ─────────────────────────────────────────────────────────────── */
if (flag('--selftest')) {
  let pass = 0, fail = 0;
  const row = (label, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); ok ? pass++ : fail++;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label.padEnd(66)} got ${JSON.stringify(got).padEnd(14)} want ${JSON.stringify(want)}`); };
  const isoOf = i => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
  const bar = (i, c, half) => ({ iso: isoOf(i), open: c, high: c + half, low: c - half, close: c, volume: 1000 });
  const cubed = (i, period, amp, level) => level + amp * Math.sin(2 * Math.PI * i / period) ** 3;
  const run = (bars, ids) => {
    const { days, start } = replay(bars, PARAM_SETS);
    return Object.fromEntries(ids.map(id => { const v = VARIANTS.find(x => x.id === id);
      return [id, collectEvents(bars.length, start, t => entryOf(v, days[t], bars[t].close), (t, e) => resolve(bars, t, e.dir, e.lv))
        .filter(e => e.outcome !== 'truncated')]; }));
  };
  const share = (ev, o) => ev.length ? `${ev.filter(e => e.outcome === o).length}/${ev.length}` : '0 events';

  console.log('\n§1  A CLEAN RANGE: every rail event reaches the midline');
  const sine = Array.from({ length: 400 }, (_, i) => bar(i, cubed(i, SINE_PERIOD, 5, 100), 0.6));
  let E = run(sine, ['V0', 'V1', 'V2']);
  for (const id of ['V0', 'V1', 'V2']) console.log(`     ${id}: ${E[id].length} events · ${E[id].filter(e => e.dir > 0).length} BUY / ${E[id].filter(e => e.dir < 0).length} SELL`);
  {
    const st = {}, diag = [];
    for (let t = DEF.minBars - 1; t < sine.length; t++) {
      const c = W.channelRead(sine.slice(0, t + 1), sine[t].close, { today: sine[t].iso, etHour: 17 }).channel;
      st[c?.state ?? 'null'] = (st[c?.state ?? 'null'] || 0) + 1;
      if (c && c.side !== 'mid' && diag.length < 6) diag.push(`t${t} ${c.state} ${c.side} z ${c.z} stretch ${c.stretch.count}@${c.stretch.barsAgo} [${c.turn.signals}]`);
    }
    console.log(`     default states: ${JSON.stringify(st)}\n     first rail-side days: ${diag.join(' | ')}`);
  }
  row('V1 has events on the range', E.V1.length > 0, true);
  row('V1 hitMid', share(E.V1, 'hitMid'), `${E.V1.length}/${E.V1.length}`);
  row('V0 hitMid', share(E.V0, 'hitMid'), `${E.V0.length}/${E.V0.length}`);
  row('V2 hitMid', share(E.V2, 'hitMid'), `${E.V2.length}/${E.V2.length}`);

  console.log('\n§2  A RANGE THAT BREAKS DOWN THROUGH THE LOWER RAIL EVERY TIME');
  /* Built ADAPTIVELY and without lookahead: one bar at a time, EVERY bar read by the
     detector (default, legacy and chart sets) as it is appended. Whenever either reads the
     lower rail, the next 8 bars fall 4% each (restarting if a crash bar still reads the
     lower rail); then a range re-forms at the lower level. */
  const brk = [];
  let level = 100, phase = 0, crashes = 0, crashLeft = 0;
  const lowerRail = c => c && (c.state === 'at_rail' || c.state === 'turn_confirmed') && c.side === 'lower';
  while (brk.length < 700) {
    if (crashLeft > 0) { const p = brk.at(-1).close * 0.96; brk.push(bar(brk.length, p, p * 0.006)); if (--crashLeft === 0) { level = p; phase = 0; } }
    else brk.push(bar(brk.length, cubed(phase++, SINE_PERIOD, level * 0.05, level), level * 0.006));
    if (brk.length < DEF.minBars) continue;
    const ctx = { today: brk.at(-1).iso, etHour: 17 };
    if ([PARAM_SETS.default, PARAM_SETS.legacy, PARAM_SETS.chart].some(p => lowerRail(W.channelRead(brk, brk.at(-1).close, ctx, p).channel))) {
      if (crashLeft === 0) crashes++;
      crashLeft = 8;
    }
  }
  /* §2b: the same, but the crash waits for a CONFIRMED lower-rail turn, so the turn
     variants have breakdown events of their own. */
  const brkTurn = [];
  level = 100; phase = 0; crashLeft = 0;
  let turnCrashes = 0;
  const lowerTurn = c => c && c.state === 'turn_confirmed' && c.side === 'lower';
  while (brkTurn.length < 700) {
    if (crashLeft > 0) { const p = brkTurn.at(-1).close * 0.96; brkTurn.push(bar(brkTurn.length, p, p * 0.006)); if (--crashLeft === 0) { level = p; phase = 0; } }
    else brkTurn.push(bar(brkTurn.length, cubed(phase++, SINE_PERIOD, level * 0.05, level), level * 0.006));
    if (brkTurn.length < DEF.minBars) continue;
    const ctx = { today: brkTurn.at(-1).iso, etHour: 17 }, px = brkTurn.at(-1).close;
    if ([PARAM_SETS.default, PARAM_SETS.legacy, PARAM_SETS.chart].some(p => lowerTurn(W.channelRead(brkTurn, px, ctx, p).channel))) {
      if (crashLeft === 0) turnCrashes++;
      crashLeft = 8;
    }
  }
  const ET = run(brkTurn, ['V1', 'V2']);
  const tbuys = id => ET[id].filter(e => e.dir > 0);
  console.log(`     §2b: ${turnCrashes} crashes after a confirmed turn over ${brkTurn.length} bars · BUY events: V1 ${tbuys('V1').length} · V2 ${tbuys('V2').length}`);
  for (const id of ['V1', 'V2']) {
    row(`§2b ${id} has BUY events`, tbuys(id).length > 0, true);
    row(`§2b ${id} BUY hitVoid`, share(tbuys(id), 'hitVoid'), `${tbuys(id).length}/${tbuys(id).length}`);
  }

  E = run(brk, ['V0', 'V1', 'V2']);
  const buys = id => E[id].filter(e => e.dir > 0);
  console.log(`     ${crashes} crashes over ${brk.length} bars · BUY events: V0 ${buys('V0').length} · V1 ${buys('V1').length} · V2 ${buys('V2').length}`);
  row('V0 has BUY events', buys('V0').length > 0, true);
  for (const id of ['V0', 'V1', 'V2']) row(`${id} BUY hitVoid${id === 'V0' ? '' : ' (0 events is reported, not scored)'}`, share(buys(id), 'hitVoid'),
    buys(id).length ? `${buys(id).length}/${buys(id).length}` : '0 events');

  console.log('\n§3  LOOKAHEAD TRAP: the bar after each event is an extreme outlier (one trap per event)');
  const evs = run(sine, ['V0', 'V1', 'V2']);
  const evDays = [...new Set([...evs.V0, ...evs.V1, ...evs.V2].map(e => e.t))].filter(t => t + 1 < sine.length).sort((a, b) => a - b);
  const A = replay(sine, PARAM_SETS).days;
  const lv = (d, set) => JSON.stringify(d?.[set]);
  let sameDay = Object.fromEntries(Object.keys(PARAM_SETS).map(k => [k, 0])), live = 0;
  for (const t of evDays) {
    const trap = sine.map((b, i) => i === t + 1 ? { ...b, open: b.close * 3, high: b.close * 3.1, low: b.close * 2.9, close: b.close * 3 } : b);
    const B = replay(trap, PARAM_SETS, { only: new Set([t, t + 1]) }).days;
    for (const k of Object.keys(sameDay)) if (lv(A[t], k) === lv(B[t], k)) sameDay[k]++;
    if (lv(A[t + 1], 'default') !== lv(B[t + 1], 'default')) live++;
  }
  console.log(`     ${evDays.length} event days, each re-read with only its own next bar replaced by a 3× outlier`);
  for (const k of Object.keys(sameDay)) row(`event-day reading identical with and without the outlier (${k})`, sameDay[k], evDays.length);
  row('the trap is live: the reading ON the outlier day differs', live, evDays.length);

  console.log('\n§4  EPISODES: 5 consecutive entry days are 1 event');
  const flat = Array.from({ length: 80 }, (_, i) => bar(i, 100, 0.5));
  const lvF = { targetMid: 110, targetFar: 120, voidClose: 90 };
  let ev = collectEvents(flat.length, 0, t => t >= 10 && t <= 14 ? { dir: 1, lv: lvF } : null, (t, e) => resolve(flat, t, e.dir, e.lv));
  row('days 10-14 entry, never resolves: events', ev.length, 1);
  row('  that event is a timeout opened on day 10', `${ev[0]?.t}/${ev[0]?.outcome}`, '10/timeout');
  ev = collectEvents(flat.length, 0, t => (t >= 10 && t <= 14) || (t >= 40 && t <= 44) ? { dir: 1, lv: lvF } : null, (t, e) => resolve(flat, t, e.dir, e.lv));
  row('two runs 30 days apart: events', ev.map(e => e.t), [10, 40]);
  ev = collectEvents(flat.length, 0, t => t >= 10 && t <= 14 ? { dir: t % 2 ? 1 : -1, lv: t % 2 ? lvF : { targetMid: 90, targetFar: 80, voidClose: 110 } } : null, (t, e) => resolve(flat, t, e.dir, e.lv));
  row('alternating sides: one event per side', ev.map(e => `${e.t}:${e.dir}`), ['10:-1', '11:1']);

  console.log('\n§5  A BAR THAT REACHES THE TARGET AND CLOSES BEYOND THE VOID IS hitVoid');
  const both = [bar(0, 100, 0.5), { iso: isoOf(1), open: 100, high: 112, low: 84, close: 85, volume: 1 }, bar(2, 100, 0.5)];
  let r = resolve(both, 0, 1, { targetMid: 110, targetFar: 115, voidClose: 90 });
  row('BUY: outcome / sameBar / far before void', `${r.outcome}/${r.sameBar}/${r.farBeforeVoid}`, 'hitVoid/true/false');
  r = resolve(both.map(b => ({ ...b, high: 200 - b.low, low: 200 - b.high, close: 200 - b.close, open: 200 - b.open })), 0, -1, { targetMid: 90, targetFar: 85, voidClose: 110 });
  row('SELL mirror: outcome / sameBar', `${r.outcome}/${r.sameBar}`, 'hitVoid/true');
  r = resolve(both, 0, 1, { targetMid: 111, targetFar: null, voidClose: 80 });
  row('target only (close above the void): hitMid, 1 session', `${r.outcome}/${r.sessions}`, 'hitMid/1');
  const gap = [bar(0, 100, 0.5), { iso: isoOf(1), open: 112, high: 113, low: 111, close: 112, volume: 1 }];
  r = resolve(gap, 0, 1, { targetMid: 110, targetFar: null, voidClose: 90 });
  row('next open gapped past the target: flagged, exit at that open, return 0', `${r.gapTarget}/${r.exit}/${r.ret}`, 'true/112/0');

  console.log('\n§6  BASE-RATE RETURNS AND EXIT DISTANCE, worked by hand');
  /* BUY, target +10%, void −10%, from every close.
       k0 close 100: target 110, void 90. Bar 1 high 112 ≥ 110, close 105 not < 90 → hitMid.
          In at bar 1's open 101; bar 1 opened under 110, so out at 110: +9/101 = +8.9109%.
       k1 close 105: target 115.5, void 94.5. Bar 2 close 85 < 94.5 → hitVoid.
          In at bar 2's open 104, out at the voiding close 85: −19/104 = −18.2692%.
          Past the void: (94.5 − 85) / 104 = 9.1346% of entry; bar 2 opened at 104, above
          the void, so it crossed in session: no gap.
       k2 close 85: target 93.5, void 76.5. Bar 3 neither, data ends → truncated, excluded.
       k3: no later bar → truncated.  n 2 · rate 1/2 · returns +8.9109, −18.2692. */
  const hb = [{ iso: isoOf(0), open: 100, high: 100, low: 100, close: 100 }, { iso: isoOf(1), open: 101, high: 112, low: 100, close: 105 },
    { iso: isoOf(2), open: 104, high: 104, low: 80, close: 85 }, { iso: isoOf(3), open: 86, high: 87, low: 85, close: 86 }];
  const br = baseRate(hb, 0, 1, 0.1, 0.1), f4 = x => Math.round(x * 1e4) / 1e4;
  row('base entries scored / hit rate', `${br.n}/${br.rate}`, '2/0.5');
  row('base returns, %', br.rets.map(f4), [8.9109, -18.2692]);
  row('base mean and median return, %', [f4(mean(br.rets)), f4(median(br.rets))], [-4.6792, -4.6792]);
  r = resolve(hb, 1, 1, { targetMid: 115.5, targetFar: null, voidClose: 94.5 });
  row('k1: void exit distance past the level, % of entry / bar opened beyond it', [f4(r.voidPast), r.voidBarGap], [9.1346, false]);
  const gapThrough = [...hb.slice(0, 2), { iso: isoOf(2), open: 90, high: 91, low: 84, close: 85 }];
  r = resolve(gapThrough, 1, 1, { targetMid: 115.5, targetFar: null, voidClose: 94.5 });
  row('same void, bar opened at 90 (below 94.5): a gap through it', r.voidBarGap, true);
  /* Two groups: A has 1 event, returns [1, 3] (mean 2, var 2); B has 3 events, returns
     [10] (mean 10, var 0). Event-weighted mean (1·2 + 3·10) / 4 = 8. SE = √(1²·2/2) / 4
     = 0.25. Weighted median: weights 0.5, 0.5, 3 → the 50% point falls on 10. */
  const pb = pooledBase([{ k: 1, rets: [1, 3] }, { k: 3, rets: [10] }]);
  row('pooled base: entries / weighted mean / SE / weighted median', [pb.n, pb.mean, pb.se, pb.median], [3, 8, 0.25, 10]);

  console.log(`\nSELFTEST: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

/* ── run mode ─────────────────────────────────────────────────────────────── */
const dir = opt('--run');
if (!dir) {
  console.log('usage: --fetch --dir <folder> --tickers A,B | --run <folder> [--results f] [--window N] | --selftest');
  process.exit(2);
}
if (!fs.existsSync(dir) || !fs.readdirSync(dir).some(f => f.endsWith('.json') && f !== 'manifest.json')) {
  console.log(`no saved responses in ${path.resolve(dir)} — run --fetch --dir "${dir}" --tickers-file <file> first`);
  process.exit(2);
}
const window = opt('--window') ? Number(opt('--window')) : null;
if (opt('--window') && !(Number.isInteger(window) && window >= DEF.minBars)) throw new Error(`--window must be an integer ≥ ${DEF.minBars}`);
const runDate = new Date().toISOString().slice(0, 10);
const resultsPath = opt('--results') || path.join(dir, `results-${runDate}.txt`);
const lines = [];
const say = (s = '') => { lines.push(s); console.log(s); };
const manifest = fs.existsSync(path.join(dir, 'manifest.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) : null;

say(`CHANNEL DETECTOR BACKTEST — research only, ships nothing · run ${new Date().toISOString()}`);
say(`data: ${path.resolve(dir)}${manifest ? ` · fetched ${Object.values(manifest.symbols).map(s => s.fetchedAt?.slice(0, 10)).filter(Boolean).sort()[0] ?? '?'}` : ''}`);
say(`horizon ${HORIZON} sessions · min series ${MIN_SERIES} bars · clock: bar t settled (etHour ${ETHOUR_AFTER_CLOSE}), price = close[t] · input ${window ? `last ${window} bars` : 'bars[0..t]'}`);
say('');
say('PARAMETER SETS (only keys that differ from the shipped defaults):');
for (const [name, p] of Object.entries(PARAM_SETS)) {
  const d = p ? Object.entries(p).filter(([k, v]) => DEF[k] !== v).map(([k, v]) => `${k} ${DEF[k]} → ${v}`) : [];
  say(`  ${name.padEnd(9)} ${d.length ? d.join(' · ') : '(shipped defaults)'}`);
}
for (const v of VARIANTS) say(`  ${v.id}  [${v.set}] ${v.label}`);
say('  V0 and V6 read the CURRENT defaults (the chart settings since 2026-12-18); V1 reads legacy, the pre-2026-12-18 settings.');
say('  Results before 2026-12-18 ran V0 and V6 on the legacy settings, so their V0 and V6 rows are not comparable with this run\'s.');
say('');

const files = fs.readdirSync(dir).filter(f => f.endsWith('.json') && f !== 'manifest.json' && !f.startsWith('events-'));
const load = f => { const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); return j?.chart?.result?.[0] ?? null; };
const spyRes = files.includes('SPY.json') ? load('SPY.json') : null;
const spy = spyRes ? seriesFrom(spyRes).bars : [];
const spyPct = new Map(spy.map((b, i) => [b.iso, i ? (b.close - spy[i - 1].close) / spy[i - 1].close : null]));

say('BARS PER TICKER (entries with no close dropped exactly as the detector drops them)');
const guard = { checked: 0, violations: 0 };
const tickers = [], skipped = [];
const stateCounts = Object.fromEntries(Object.keys(PARAM_SETS).map(k => [k, {}]));
const all = Object.fromEntries(VARIANTS.map(v => [v.id, []]));
const baseCache = new Map();
let totalDays = 0;
for (const f of files.filter(f => f !== 'SPY.json').sort()) {
  const sym = f.slice(0, -5), res = load(f);
  if (!res) { skipped.push(`${sym} (no chart result)`); say(`  ${sym.padEnd(6)} no chart result — skipped`); continue; }
  const s = seriesFrom(res), bars = s.bars;
  /* A bar dated the fetch day and fetched before 21:00 UTC (4pm ET in winter; an hour
     late in summer, which only ever drops a settled bar) is a FORMING bar: its close is
     an intraday print. Dropped and named. */
  const fAt = manifest?.symbols?.[sym]?.fetchedAt;
  if (fAt && bars.length && bars.at(-1).iso >= fAt.slice(0, 10) && fAt.slice(11, 13) < '21') {
    s.forming = bars.pop().iso;
  }
  const extra = [s.droppedNoClose && `${s.droppedNoClose} no-close dropped`, s.dupes && `${s.dupes} duplicate dates`,
    s.nullHL && `${s.nullHL} with no high/low`, s.nullOpen && `${s.nullOpen} with no open`,
    s.forming && `forming bar ${s.forming} dropped (fetched ${fAt})`].filter(Boolean).join(' · ');
  if (bars.length < MIN_SERIES) { skipped.push(`${sym} (${bars.length} bars)`); say(`  ${sym.padEnd(6)} ${String(bars.length).padStart(4)} bars — SKIPPED, under ${MIN_SERIES}`); continue; }
  say(`  ${sym.padEnd(6)} ${String(bars.length).padStart(4)} bars  ${bars[0].iso} … ${bars.at(-1).iso}${extra ? ` · ${extra}` : ''}`);
  tickers.push(sym);
  const { days, start } = replay(bars, PARAM_SETS, { window, guard });
  totalDays += bars.length - start;
  const excluded = sym in EXCLUDE;
  if (!excluded) for (const d of days) if (d) for (const k of Object.keys(PARAM_SETS)) { const st = d[k].state ?? 'null'; stateCounts[k][st] = (stateCounts[k][st] || 0) + 1; }
  const atr = t => W.planAtr(bars.slice(window ? Math.max(0, t + 1 - window) : 0, t + 1).map(b => ({ d: b.iso, h: b.high, l: b.low, c: b.close })), DEF.atrPeriod).atr;
  for (const v of VARIANTS) {
    const ev = collectEvents(bars.length, start, t => entryOf(v, days[t], bars[t].close), (t, e) => resolve(bars, t, e.dir, e.lv));
    for (const e of ev) {
      const t = e.t, c = bars[t].close, a = atr(t), move = t ? c - bars[t - 1].close : null;
      const sp = spyPct.get(bars[t].iso);
      e.ticker = sym; e.date = bars[t].iso; e.side = e.dir > 0 ? 'BUY' : 'SELL'; e.close = c;
      e.targetDist = e.dir * (e.lv.targetMid - c) / c; e.voidDist = e.dir * (c - e.lv.voidClose) / c;
      e.entryBeyondVoid = e.voidDist < 0;
      e.tilt = e.rd.tilt; e.touches = e.rd.tl + e.rd.tu; e.againstTilt = e.lv.againstTilt ?? null;
      e.structuralHigh = e.touches >= DEF.highMinTouches && e.againstTilt === false && !e.entryBeyondVoid;
      e.moveAtr = a > 0 && move != null ? Math.abs(move) / a : null;
      e.spyRelAtr = a > 0 && move != null && sp != null ? Math.abs(move - bars[t - 1].close * sp) / a : null;
      e.outcomeDate = bars[e.j0]?.iso;
      e.excluded = excluded;
      /* Planned reward:risk to the midline: the detector's own plan.rrMid where it
         published one (V0–V5); for V6, the same formula on its levels. */
      const risk = e.dir * (c - e.lv.voidClose);
      e.rrPlanned = e.lv.rrMid !== undefined ? e.lv.rrMid : risk > 0 ? r2(e.dir * (e.lv.targetMid - c) / risk) : null;
      delete e.rd;
    }
    /* Base rate per (ticker, side), from that variant's own events on that ticker. */
    for (const side of [1, -1]) {
      const mine = ev.filter(e => e.dir === side && e.outcome !== 'truncated');
      if (!mine.length) continue;
      const br = baseRate(bars, start, side, median(mine.map(e => e.targetDist)), median(mine.map(e => e.voidDist)));
      baseCache.set(`${v.id}|${sym}|${side}`, br);
      for (const e of mine) { e.base = br?.rate ?? null; e.baseKey = `${v.id}|${sym}|${side}`; }
    }
    all[v.id].push(...ev);
  }
}
say(`  ${tickers.length} tickers replayed${skipped.length ? ` · skipped: ${skipped.join(', ')}` : ''} · SPY ${spy.length ? `${spy.length} bars` : 'MISSING — the SPY breakdown cannot run'}`);
say(`  ticker-days replayed: ${totalDays}`);
for (const [sym, why] of Object.entries(EXCLUDE)) say(`  EXCLUDED from every pooled figure (still replayed, see the sensitivity section): ${sym} — ${why}${tickers.includes(sym) ? '' : ' (not in this data)'}`);
say('');
say(`LOOKAHEAD ASSERTION: ${guard.checked} calls checked, ${guard.violations} saw a bar dated after its day t`);
say('');

/* ── tables ─────────────────────────────────────────────────────────────── */
const scoredAll = id => all[id].filter(e => e.outcome !== 'truncated');
const scored = id => scoredAll(id).filter(e => !e.excluded);       // every POOLED figure
function stats(ev) {
  const n = ev.length, k = o => ev.filter(e => e.outcome === o).length;
  const p = n ? k('hitMid') / n : null, bases = ev.map(e => e.base).filter(x => x != null);
  const base = bases.length ? mean(bases) : null, rets = ev.map(e => e.ret).filter(x => x != null);
  const fars = ev.filter(e => e.farBeforeVoid != null);
  return { n, tickers: new Set(ev.map(e => e.ticker)).size, hitMid: p, hitVoid: n ? k('hitVoid') / n : null, timeout: n ? k('timeout') / n : null,
    base, edge: p != null && base != null ? p - base : null, se: n ? Math.sqrt(p * (1 - p) / n) : null,
    far: fars.length ? fars.filter(e => e.farBeforeVoid).length / fars.length : null,
    medSess: median(ev.filter(e => e.outcome === 'hitMid').map(e => e.sessions)),
    meanRet: mean(rets), medRet: median(rets), retN: rets.length, retSE: rets.length > 1 ? sdOf(rets) / Math.sqrt(rets.length) : null,
    gapT: n ? ev.filter(e => e.gapTarget).length / n : null, gapV: n ? ev.filter(e => e.gapVoid).length / n : null,
    sameBar: ev.filter(e => e.sameBar).length, beyondVoid: ev.filter(e => e.entryBeyondVoid).length };
}
const f2 = x => x == null ? 'n/a' : x.toFixed(2);
const HEAD = 'events n · tick · hitMid% · hitVoid% · timeout% · base% · edge pts · SE pts · far% · med sess→mid · mean ret% · med ret% · gapT% · gapV%';
const fmtRow = (label, s) => s.n === 0 ? `${label.padEnd(16)} n 0 — no events` :
  `${label.padEnd(16)} ${String(s.n).padStart(5)} · ${String(s.tickers).padStart(3)} · ${pct(s.hitMid).padStart(5)} · ${pct(s.hitVoid).padStart(5)} · ${pct(s.timeout).padStart(5)} · ${pct(s.base).padStart(5)} · ${(s.edge == null ? 'n/a' : (s.edge * 100).toFixed(1)).padStart(6)} · ${pct(s.se).padStart(4)} · ${pct(s.far).padStart(5)} · ${String(s.medSess ?? 'n/a').padStart(4)} · ${f2(s.meanRet).padStart(6)} · ${f2(s.medRet).padStart(6)} · ${pct(s.gapT).padStart(5)} · ${pct(s.gapV).padStart(5)}`;
const GAP_NOTE = '  gapT% / gapV% = share of events whose NEXT open (the entry) was already at or past the target / beyond the void.';

say('POOLED — V0 to V5 (channel setups)');
say(`  ${''.padEnd(16)} ${HEAD}`);
const S = Object.fromEntries(VARIANTS.map(v => [v.id, stats(scored(v.id))]));
for (const v of VARIANTS.filter(v => v.id !== 'V6')) say(`  ${v.id.padEnd(16)} ${fmtRow('', S[v.id]).trim()}`);
say('');
say('V6 — A DIFFERENT SETUP (fade an extended trend), never pooled with V0–V5');
say(`  ${''.padEnd(16)} ${HEAD}`);
say(`  ${'V6'.padEnd(16)} ${fmtRow('', S.V6).trim()}`);
say('  V6 levels: target = the regression line on the event day; void = a close 1σ beyond the entry close; there is no far target.');
say('');
say(GAP_NOTE);
say('  counts per variant: truncated (data ended inside the horizon, excluded) · same bar reached target AND closed beyond void (counted hitVoid) · entry close already beyond the void');
for (const v of VARIANTS) say(`    ${v.id}: truncated ${all[v.id].filter(e => !e.excluded).length - scored(v.id).length} · same-bar-both ${S[v.id].sameBar} · entry beyond void ${S[v.id].beyondVoid}`);
say('');

say('RETURNS — events against their base-rate entries (% per trade, signed for direction, next open → exit; the same exit rules for both)');
say('  base entries: every day\'s close on the same ticker and side, at that variant\'s median distances; pooled event-weighted (each ticker-side group weighted by its event count).');
say('  The base entries overlap (a new 20-session window every day), so their SE is far too small; the difference test leans almost entirely on the events\' own SE.');
say(`  ${''.padEnd(4)} events: n · mean · median · SE  ||  base: entries · mean · median · SE  ||  mean difference · 2 SE · verdict`);
for (const v of VARIANTS) {
  const s = S[v.id];
  const groups = new Map();
  for (const e of scored(v.id)) { const g = groups.get(e.baseKey) || { k: 0, rets: baseCache.get(e.baseKey)?.rets || [] }; g.k++; groups.set(e.baseKey, g); }
  const b = pooledBase([...groups.values()]);
  if (!s.retN || b.mean == null) { say(`  ${v.id}: no events with a return`); continue; }
  const d = s.meanRet - b.mean, se2 = 2 * Math.sqrt((s.retSE ?? 0) ** 2 + (b.se ?? 0) ** 2);
  say(`  ${v.id}  ${String(s.retN).padStart(5)} · ${f2(s.meanRet).padStart(6)} · ${f2(s.medRet).padStart(6)} · ${f2(s.retSE).padStart(5)}  ||  ${String(b.n).padStart(6)} · ${f2(b.mean).padStart(6)} · ${f2(b.median).padStart(6)} · ${f2(b.se).padStart(5)}  ||  ${f2(d).padStart(6)} · ${f2(se2).padStart(5)} · ${Math.abs(d) > se2 ? `clears 2 SE (events ${d > 0 ? 'above' : 'below'} base)` : 'not distinguishable at this sample size'}`);
}
say('');

say('EXIT DISTANCE PAST THE VOID — hitVoid events only: how far the voiding close landed beyond voidClose, % of the entry price');
say('  "bar gapped" = the voiding bar OPENED beyond the level (a gap through it), as opposed to crossing it during the session. p75 is nearest-rank.');
say(`  ${''.padEnd(4)} hitVoid n · median · p75 · worst · bar gapped (count)`);
for (const v of VARIANTS) {
  const hv = scored(v.id).filter(e => e.outcome === 'hitVoid' && e.voidPast != null), d = hv.map(e => e.voidPast);
  say(hv.length ? `  ${v.id}  ${String(hv.length).padStart(5)} · ${f2(median(d)).padStart(6)} · ${f2(quantile(d, 0.75)).padStart(6)} · ${f2(Math.max(...d)).padStart(6)} · ${hv.filter(e => e.voidBarGap).length}` : `  ${v.id}  no hitVoid events`);
}
say('');

say('REALISED REWARD:RISK — planned rrMid against what the trades paid');
say('  planned = median event-day rrMid (the detector\'s plan; for V6 the same formula on its levels). realised = mean return of hitMid events ÷ |mean return of hitVoid events|.');
say('  break-even hit rate = 1 ÷ (1 + realised), to compare with hitMid as a share of (hitMid + hitVoid); timeouts are left out of both.');
say(`  ${''.padEnd(4)} planned rrMid (n) · mean gain hitMid (n) · mean loss hitVoid (n) · realised · break-even · actual hitMid/(hitMid+hitVoid) · hitMid% of all`);
for (const v of VARIANTS) {
  const ev = scored(v.id), rr = ev.map(e => e.rrPlanned).filter(x => x != null);
  const g = ev.filter(e => e.outcome === 'hitMid' && e.ret != null).map(e => e.ret), l = ev.filter(e => e.outcome === 'hitVoid' && e.ret != null).map(e => e.ret);
  if (!g.length || !l.length) { say(`  ${v.id}  too few resolved events`); continue; }
  const G = mean(g), L = -mean(l), R = G / L, be = 1 / (1 + R), act = g.length / (g.length + l.length);
  say(`  ${v.id}  ${f2(median(rr))} (${rr.length}) · ${f2(G)}% (${g.length}) · ${f2(L)}% (${l.length}) · ${f2(R)} · ${pct(be)}% · ${pct(act)}% · ${pct(S[v.id].hitMid)}%`);
}
say('');

say(`SENSITIVITY — pooled V1 and V2 with and without the excluded tickers (${Object.keys(EXCLUDE).join(', ')})`);
say(`  ${''.padEnd(16)} ${HEAD}`);
for (const id of ['V1', 'V2']) {
  say(`  ${fmtRow(`${id} excluded`, stats(scored(id)))}`);
  say(`  ${fmtRow(`${id} included`, stats(scoredAll(id)))}`);
}
say('');

say('COMPARISONS (difference in hitMid against 2 combined standard errors, treating the samples as independent, which they are not)');
const cmp = (a, b) => {
  const x = S[a], y = S[b];
  if (!x.n || !y.n) return say(`  ${a} vs ${b}: one side has no events`);
  const d = x.hitMid - y.hitMid, se2 = 2 * Math.sqrt(x.se ** 2 + y.se ** 2);
  say(`  ${a} vs ${b}: hitMid ${pct(x.hitMid)}% (n ${x.n}) vs ${pct(y.hitMid)}% (n ${y.n}) · difference ${(d * 100).toFixed(1)} pts · 2 SE ${(se2 * 100).toFixed(1)} pts · ${Math.abs(d) > se2 ? `exceeds 2 SE (${a} ${d > 0 ? 'higher' : 'lower'})` : 'not distinguishable at this sample size'}`);
};
for (const [a, b] of [['V1', 'V0'], ['V2', 'V1'], ['V3', 'V2'], ['V4', 'V2'], ['V5', 'V2']]) cmp(a, b);
say('  edge against the base rate (hitMid − base, against 2 SE of hitMid):');
for (const v of VARIANTS) {
  const s = S[v.id];
  if (!s.n || s.edge == null) { say(`    ${v.id}: no events`); continue; }
  say(`    ${v.id}: edge ${(s.edge * 100).toFixed(1)} pts · 2 SE ${(2 * s.se * 100).toFixed(1)} pts · ${Math.abs(s.edge) > 2 * s.se ? `exceeds 2 SE (${s.edge > 0 ? 'above' : 'below'} base)` : 'not distinguishable at this sample size'}`);
}
say('');

say('V2 BREAKDOWNS (subsets of V2\'s events; base rate = the mean of those events\' own base rates)');
say(`  ${''.padEnd(16)} ${HEAD}`);
const v2 = scored('V2');
const groups = [
  ['tilt: with', e => e.tilt !== 'flat' && e.againstTilt === false], ['tilt: against', e => e.againstTilt === true], ['tilt: flat', e => e.tilt === 'flat'],
  ['touches: 2', e => e.touches === 2], ['touches: 3+', e => e.touches >= 3],
  ['struct high', e => e.structuralHigh], ['not struct high', e => !e.structuralHigh],
  ['move < 2 ATR', e => e.moveAtr != null && e.moveAtr < 2], ['move ≥ 2 ATR', e => e.moveAtr != null && e.moveAtr >= 2],
  ['≤1 ATR of SPY', e => e.spyRelAtr != null && e.spyRelAtr <= 1], ['>1 ATR of SPY', e => e.spyRelAtr != null && e.spyRelAtr > 1],
  ['side: BUY', e => e.dir > 0], ['side: SELL', e => e.dir < 0],
];
let rated = 0, cleared = 0;
for (const [label, fn] of groups) {
  const s = stats(v2.filter(fn));
  let tag = '';
  if (s.n && s.n < 5) tag = '   ← under 5 events: too few to rate';
  else if (s.n && !(s.se > 0)) tag = '   ← hitMid is 0% or 100%: the binomial SE is 0, so no 2-SE test is possible';
  else if (s.n) { rated++; const c = s.edge != null && Math.abs(s.edge) > 2 * s.se; if (c) cleared++; tag = `   edge ${c ? 'CLEARS' : 'within'} 2 SE`; }
  say(`  ${fmtRow(label, s)}${tag}`);
}
say(`  ${groups.length} breakdown rows · ${rated} with 5+ events tested (edge against 2 SE) · ${cleared} clear it · expected by chance alone at 2 SE (≈4.6% per test): ${(rated * 0.0455).toFixed(1)}. The rows overlap and the events are correlated, so the tests are not independent.`);
say(GAP_NOTE);
say(`  (structural high = touches ≥ ${DEF.highMinTouches}, not against the tilt, entry close inside the void. SPY-implied move = the prior close × SPY's same-day % move, i.e. beta 1.)`);
{
  const b = stats(v2.filter(e => e.dir > 0)), s = stats(v2.filter(e => e.dir < 0));
  if (b.n && s.n) {
    const d = s.hitMid - b.hitMid, se2 = 2 * Math.sqrt(b.se ** 2 + s.se ** 2);
    const de = s.edge - b.edge;
    say(`  SELL vs BUY: hitMid ${pct(s.hitMid)}% (n ${s.n}) vs ${pct(b.hitMid)}% (n ${b.n}) · difference ${(d * 100).toFixed(1)} pts · 2 SE ${(se2 * 100).toFixed(1)} pts · ${Math.abs(d) > se2 ? 'exceeds 2 SE' : 'not distinguishable at this sample size'} · in edge (net of each side's base rate) ${(de * 100).toFixed(1)} pts · ${Math.abs(de) > se2 ? 'exceeds 2 SE' : 'not distinguishable at this sample size'}`);
  }
}
const noSpy = v2.filter(e => e.spyRelAtr == null).length;
if (noSpy) say(`  ${noSpy} V2 events had no SPY bar or ATR for their date and are in neither SPY group.`);
say('');

say('PER TICKER — V1 and V2 (under 5 events: counts only, too few to rate)');
for (const id of ['V1', 'V2']) {
  say(`  ${id}`);
  for (const sym of tickers) {
    const ev = scoredAll(id).filter(e => e.ticker === sym), h = ev.filter(e => e.outcome === 'hitMid').length;
    const bases = ev.map(e => e.base).filter(x => x != null), ex = sym in EXCLUDE ? ' · EXCLUDED from pooled figures' : '';
    say(ev.length < 5 ? `    ${sym.padEnd(6)} n ${ev.length} · hitMid ${h} · too few to rate${ex}`
      : `    ${sym.padEnd(6)} n ${String(ev.length).padStart(3)} · hitMid ${pct(h / ev.length).padStart(5)}% · base ${pct(mean(bases)).padStart(5)}%${ex}`);
  }
}
say('');

say('STATE COUNTS across all ticker-days, per parameter set (V0 and V6 read default, the current defaults; V1 reads legacy)');
for (const [k, c] of Object.entries(stateCounts)) {
  const tot = Object.values(c).reduce((a, b) => a + b, 0);
  say(`  ${k.padEnd(9)} ${Object.entries(c).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n} (${pct(n / tot)}%)`).join(' · ')}`);
}
say('');

const losers = v2.filter(e => e.ret != null && e.ret < 0);
say(`THE 10 LARGEST LOSING V2 EVENTS (by signed return, next open → exit; ${losers.length} V2 events lost money)`);
for (const e of losers.sort((a, b) => a.ret - b.ret).slice(0, 10)) {
  say(`  ${e.ticker.padEnd(6)} ${e.date} ${e.side.padEnd(4)} close ${e.close.toFixed(2)} · target ${e.lv.targetMid} · void ${e.lv.voidClose} → ${e.outcome} on ${e.outcomeDate} after ${e.sessions} sessions · in ${e.entry?.toFixed(2)} out ${e.exit?.toFixed(2)} · ${e.ret.toFixed(2)}%${e.gapVoid ? ' · next open already beyond the void' : ''}`);
}
say('');

say('HONESTY — what these numbers cannot tell you');
for (const s of [
  'No earnings dates are in the history. Some events ran straight through an earnings report, and the live earnings veto (14 days) would have blocked them; their outcomes are in these rates.',
  'No verdict rating is in the history. The live "verdict agrees" condition, part of the high grade, is not tested here at all.',
  'Events are not independent. Many names turn on the same market days, so the standard errors above are too small and the 2-SE test is generous. Treat "exceeds 2 SE" as necessary, not sufficient.',
  'The thresholds were chosen before this test, but the watchlist was chosen with hindsight (names that are on it today). Both are in-sample: nothing here is an out-of-sample result.',
  'Costs, slippage, borrow and option pricing are not modelled. Returns are for the stock, in at the next open.',
  'Two years is one market regime. A rule that worked in it may not work in the next.',
  `The live batch hands the detector a 3mo chart; this run handed it ${window ? `the last ${window} bars` : 'every bar from the start of the 2y series'}, so the seeded indicators (ADX, RSI, ATR, EMA) can differ slightly from what shipped on a given day.`,
  'The base rate uses this variant\'s own median distances on the same ticker, so it is also in-sample, and it scores every day, including days the detector called a trend.',
]) say(`  - ${s}`);

fs.writeFileSync(resultsPath, lines.join('\n') + '\n');
const evPath = path.join(path.dirname(resultsPath), `events-${path.basename(resultsPath).replace(/\.[^.]*$/, '')}.json`);
fs.writeFileSync(evPath, JSON.stringify(all, null, 0));
console.log(`\nresults → ${resultsPath}\nevents  → ${evPath}`);
