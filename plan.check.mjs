/* The plan engine — `plan:{TICKER}` — and the two analysis prompts that read it.
 *
 * WHY THIS EXISTS. Measured 2026-12-15 on NVDA: the verdict read "BUY … stop below
 * 124" on Dec 14 and "BUY … stop below 118" on Dec 15. The Dec 14 session traded to
 * 123.54 and closed 123.62 — the stop was HIT — and the next pass reissued BUY with
 * a lower stop instead of saying so. The plan engine decides plan state in code
 * (open / stopped / closed / unknown, the stop, the breach); the rating stays the
 * model's. This script drives the engine over REAL Yahoo daily bars saved to
 * fixtures/ on 2026-12-15 (NVDA, AAPL, MSFT; the last bar of each is the PARTIAL
 * Dec 15 session at fetch time), and prints computed beside expected.
 *
 * OFFLINE AND ON A FIXED CLOCK: every engine call is handed its clock; nothing
 * here reads the time or the network.
 *
 * Sections (Task 1):
 *   1. ATR14 against an independent implementation (closed-form weighted sum over an
 *      explicit true-range array, not the running recursion), three tickers, 6dp.
 *   2. The NVDA incident: a BUY plan with the stop the Dec 14 pass gave goes
 *      STOPPED on the Dec 14 session — and the ATR stop the engine would issue.
 *   3. The ratchet never loosens over a falling series; tightens over a rising one.
 *   4. SELL mirror of 2 and 3 (bars reflected through a constant).
 *   5. Friday issue, Monday evaluation.
 *   6. Same-day double write is idempotent.
 *   7. Missing bars → unknown, never open.
 *   8. Re-entry after a stop-out: reentry true, priorStop populated, stop fresh.
 *   9. HOLD after a stop-out keeps the stop-out visible.
 *  10. Rating change while open → closed (not a stop-out), plus the forming bar.
 * Sections (Task 2) follow under "== 11".
 */
import fs from 'fs';
import { tally, record, reportVerdict, populated } from './check-harness.mjs';
import * as W from './worker.js';

const src = fs.readFileSync('worker.js', 'utf8');
const t = tally();
const pad = (s, n) => String(s).padEnd(n);
const j = v => JSON.stringify(v);
function row(label, got, want, ok = Object.is(got, want)) {
  record(t, ok);
  console.log(`  ${pad(label, 58)} got ${pad(j(got), 24)} want ${pad(j(want), 24)} ${ok ? 'ok' : '<<< MISMATCH'}`);
}
function near(label, got, want, tol) {
  const ok = Number.isFinite(got) && Number.isFinite(want) && Math.abs(got - want) <= tol;
  record(t, ok);
  console.log(`  ${pad(label, 58)} got ${pad(Number.isFinite(got) ? got.toFixed(6) : got, 24)} want ${pad(Number.isFinite(want) ? want.toFixed(6) : want, 24)} ${ok ? 'ok' : '<<< MISMATCH'} (|d| ${Number.isFinite(got) && Number.isFinite(want) ? Math.abs(got - want).toExponential(2) : 'n/a'})`);
}

const load = s => JSON.parse(fs.readFileSync(`fixtures/plan-${s}-2026-12-15.chart.json`, 'utf8')).chart.result[0];
const BARS = Object.fromEntries(['NVDA', 'AAPL', 'MSFT'].map(s => [s, W.planBarsFromChart(load(s))]));
const upTo = (bars, d) => bars.filter(b => b.d <= d);
/* Clocks. 06:00 PT = 09:00 ET, before the bell: the nightly pass. */
const preOpen  = d => ({ todayPt: d, todayEt: d, etHour: 9,  nowMs: Date.parse(`${d}T14:00:00Z`) });
const afterBell = d => ({ todayPt: d, todayEt: d, etHour: 17, nowMs: Date.parse(`${d}T22:00:00Z`) });
const midSession = d => ({ todayPt: d, todayEt: d, etHour: 11, nowMs: Date.parse(`${d}T16:00:00Z`) });

/* A plan record as the engine would have stored it — used to seed the incident
   with the stop the Dec 14 MODEL gave (124), which no engine would have issued. */
const seed = (o) => ({
  schema: 1, side: 'BUY', state: 'open', issuedPt: '2026-12-14', refPt: '2026-12-11', refClose: 127.53,
  atr14: null, stop: 124, stopBasis: 'seeded: the Dec 14 model text "stop below 124"', stopReason: null,
  checkedThrough: '2026-12-11', ratchetPt: '2026-12-14', stopHistory: [], reentry: false, priorStop: null,
  superseded: null, breachPt: null, breachExtreme: null, breachClose: null, breachPartial: null,
  closedThrough: null, closedReason: null, closedPt: null, unknownReason: null, updatedTs: 0, ...o,
});

console.log('\n== 0. Fixture bars ==========================================================\n');
for (const [s, b] of Object.entries(BARS)) {
  console.log(`     ${s}: ${b.length} bars ${b[0].d} → ${b[b.length - 1].d}; nulls h/l: ${b.filter(x => x.h == null || x.l == null).length}`);
  row(`${s} bars index-aligned (every bar has d and c)`, b.every(x => x.d && Number.isFinite(x.c)), true);
}
{
  const n = BARS.NVDA;
  const bar = d => n.find(b => b.d === d);
  // The figures the prompt quoted, re-read from the bars (not taken from the prompt).
  row('NVDA 2026-11-20 low',  bar('2026-11-20')?.l?.toFixed(2), '124.50');
  row('NVDA 2026-12-11 low',  bar('2026-12-11')?.l?.toFixed(2), '123.88');
  row('NVDA 2026-12-14 low',  bar('2026-12-14')?.l?.toFixed(2), '123.54');
  row('NVDA 2026-12-14 close', bar('2026-12-14')?.c?.toFixed(2), '123.62');
  // What the 20-session low actually was at each morning pass (computeSR window).
  const lowAt = d => { const w = n.filter(b => b.d < d).slice(-20); return Math.min(...w.map(b => b.l)).toFixed(2); };
  console.log(`     20-session low seen by the 06:00 pass: Dec 11 ${lowAt('2026-12-11')} · Dec 14 ${lowAt('2026-12-14')} · Dec 15 ${lowAt('2026-12-15')}`);
  row('20-session low at the Dec 14 pass (Dec 11 low, not Nov 20)', lowAt('2026-12-14'), '123.88');
  row('20-session low at the Dec 15 pass (moved down by construction)', lowAt('2026-12-15'), '123.54');
}

console.log('\n== 1. ATR14 against an independent implementation ===========================\n');
/* Independent: build the true-range array explicitly, then evaluate Wilder's
   recursion in CLOSED FORM — ATR_n = a^(n-p)·seed + Σ (1/p)·a^(n-k)·TR_k, a = (p-1)/p —
   rather than iterating it. Same definition, different arithmetic path. */
function atrClosedForm(bars, p = 14) {
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const { h, l } = bars[i], pc = bars[i - 1].c;
    trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  if (trs.length < p) return null;
  const seed = trs.slice(0, p).reduce((a, b) => a + b, 0) / p;
  const a = (p - 1) / p, n = trs.length - 1;               // index of the last TR
  let s = Math.pow(a, n - (p - 1)) * seed;
  for (let k = p; k <= n; k++) s += (1 / p) * Math.pow(a, n - k) * trs[k];
  return s;
}
for (const s of ['NVDA', 'AAPL', 'MSFT']) {
  const { completed } = W.planSplitBars(BARS[s], midSession('2026-12-15'));
  const got = W.planAtr(completed);
  const want = atrClosedForm(completed);
  console.log(`     ${s}: ${got.bars} completed bars ${got.from} → ${got.through}`);
  near(`${s} ATR14 engine vs closed form`, got.atr, want, 1e-9);
  // And over a short window, where the seed still dominates.
  const short = completed.slice(-20);
  near(`${s} ATR14 over the last 20 bars`, W.planAtr(short).atr, atrClosedForm(short), 1e-9);
}
{
  const c = W.planSplitBars(BARS.NVDA, preOpen('2026-12-15')).completed;
  const r14 = W.planAtr(c.slice(-14));
  row('14 completed bars -> atr null', r14.atr, null);
  row('  ... with a reason', typeof r14.reason === 'string' && /needs 15/.test(r14.reason), true);
  row('15 completed bars -> atr present', Number.isFinite(W.planAtr(c.slice(-15)).atr), true);
  const gap = c.slice(-40).map((b, i) => i === 30 ? { ...b, l: null } : b);
  const g = W.planAtr(gap);
  row('a missing low is never bridged: runs over the tail after it', g.bars, 9);
  row('  ... so ATR is null with the gap named', g.atr === null && /after the gap/.test(g.reason), true);
}

console.log('\n== 2. The NVDA incident: the Dec 14 stop was traded through ================\n');
{
  const atDec15 = upTo(BARS.NVDA, '2026-12-14');          // the 06:00 PT Dec 15 pass: no Dec 15 bar yet
  const ev = W.planEvaluate(seed(), atDec15, preOpen('2026-12-15'));
  console.log(`     ${W.planSentence(ev)}`);
  row('state',           ev.state, 'stopped');
  row('breachPt',        ev.breachPt, '2026-12-14');
  row('breachExtreme (the Dec 14 low)', ev.breachExtreme, 123.54);
  row('breachClose',     ev.breachClose, 123.62);
  row('closedThrough',   ev.closedThrough, true);
  row('breachPartial',   ev.breachPartial, false);
  row('sentence names the stop-out',
    W.planSentence(ev), 'The BUY plan issued 2026-12-14 had a stop at 124.00. The 2026-12-14 session traded to 123.54 and closed at 123.62, below it. That entry is stopped out.');

  // The same plan evaluated on the Dec 14 morning (no Dec 14 bar yet) is still open.
  const dec14 = W.planEvaluate(seed(), upTo(BARS.NVDA, '2026-12-11'), preOpen('2026-12-14'));
  row('same plan at the Dec 14 06:00 pass: open', dec14.state, 'open');

  // What the ENGINE would have issued at the Dec 14 pass, from real bars.
  const issued = W.planApplyRating(null, 'BUY', upTo(BARS.NVDA, '2026-12-11'), preOpen('2026-12-14'));
  const atr = W.planAtr(upTo(BARS.NVDA, '2026-12-11')).atr;
  console.log(`     engine-issued at the Dec 14 pass: stop ${issued.stop} · ${issued.stopBasis}`);
  near('engine stop = refClose − 2 × ATR14', issued.stop, Math.round((127.53 - 2 * atr) * 100) / 100, 0.005);
  row('engine refClose = the Dec 11 close', issued.refClose, 127.53);
  row('engine refPt', issued.refPt, '2026-12-11');
  const ev2 = W.planEvaluate(issued, atDec15, preOpen('2026-12-15'));
  console.log(`     engine plan at the Dec 15 pass: ${W.planSentence(ev2)}`);
  row('the ATR stop was NOT hit by the Dec 14 low', ev2.state, 'open');
  row('  ... and the cursor advanced to Dec 14', ev2.checkedThrough, '2026-12-14');
}

/* Ratchet driver: open a plan on day 0, then for each following day evaluate +
   apply the same rating, returning the sequence of stops. */
function drive(bars, side, days, clock = preOpen) {
  let p = W.planApplyRating(null, side, bars.filter(b => b.d < days[0]), clock(days[0]));
  const seq = [{ d: days[0], stop: p.stop, state: p.state, issuedPt: p.issuedPt, evState: null }];
  for (const d of days.slice(1)) {
    const view = bars.filter(b => b.d < d);
    const ev = W.planEvaluate(p, view, clock(d));
    p = W.planApplyRating(ev, side, view, clock(d));
    seq.push({ d, stop: p.stop, state: p.state, issuedPt: p.issuedPt, evState: ev.state,
               breachPt: ev.breachPt, cand: W.planStopFor(side, view).stop });
  }
  return { p, seq };
}
/* The ratchet is a property of ONE plan. A stop-out followed by a same-side
   re-entry issues a NEW plan with a fresh stop (§8), which may sit lower — that is
   not the ratchet loosening, and the first run of this script counted it as such.
   So monotonicity is asserted within each issuedPt run. */
const byPlan = seq => Object.values(seq.reduce((m, s) => ((m[s.issuedPt] ||= []).push(s), m), {}));
const monotone = (seq, side) => byPlan(seq).every(run => run.every((s, i) => i === 0
  || (side === 'BUY' ? s.stop >= run[i - 1].stop : s.stop <= run[i - 1].stop)));
const stopOuts = seq => seq.filter(s => s.evState === 'stopped').map(s => s.breachPt);
/* Synthetic series — linear, constant range — so the direction is unambiguous. */
function line(n, start, step, range = 2, from = '2026-01-05') {
  const out = []; let dt = new Date(from + 'T12:00:00Z');
  for (let i = 0; i < n; i++) {
    while ([0, 6].includes(dt.getUTCDay())) dt = new Date(dt.getTime() + 86400000);
    const c = start + step * i;
    out.push({ d: dt.toISOString().slice(0, 10), o: c, h: c + range / 2, l: c - range / 2, c, v: 1 });
    dt = new Date(dt.getTime() + 86400000);
  }
  return out;
}

console.log('\n== 3. The ratchet: never loosens on a fall, tightens on a rise ===============\n');
{
  // A BUY over a falling series with a wide range so the stop is not hit for a while.
  // A gentle fall with a wide range: candidates fall daily, the stop is never hit.
  const fall = line(60, 200, -0.1, 3);
  const days = fall.slice(30, 40).map(b => b.d);
  const { seq } = drive(fall, 'BUY', days);
  row('falling: no stop-out in the window (so this IS one plan)', stopOuts(seq).length, 0);
  console.log('     falling (BUY): ' + seq.map(s => `${s.d.slice(5)} ${s.stop}${s.cand != null ? `(c${s.cand})` : ''} ${s.state}`).join(' · '));
  const open = seq.filter(s => s.state === 'open');
  row('falling: stop never decreases (BUY)', open.every((s, i) => i === 0 || s.stop >= open[i - 1].stop), true);
  row('falling: candidates DID fall below the stop', seq.slice(1).some(s => s.cand != null && s.cand < seq[0].stop), true);
  row('falling: stop stays at issue', open[open.length - 1].stop, seq[0].stop);

  const rise = line(60, 100, 0.5, 1.5);
  const rdays = rise.slice(30, 40).map(b => b.d);
  const r = drive(rise, 'BUY', rdays);
  console.log('     rising  (BUY): ' + r.seq.map(s => `${s.d.slice(5)} ${s.stop}`).join(' · '));
  row('rising: stop strictly increases every pass', r.seq.every((s, i) => i === 0 || s.stop > r.seq[i - 1].stop), true);
  row('rising: history records each change', r.p.stopHistory.length, Math.min(10, r.seq.length));
  row('rising: history capped at 10', r.p.stopHistory.length <= 10, true);
  row('rising: last history entry is a ratchet with its basis',
    r.p.stopHistory.at(-1).kind === 'ratchet' && /ATR14/.test(r.p.stopHistory.at(-1).basis), true);

  // Real bars: NVDA's Nov 23 → Dec 10 fall, a BUY issued Nov 24 (a stop far below).
  const nv = BARS.NVDA;
  const ndays = nv.filter(b => b.d >= '2026-11-24' && b.d <= '2026-12-10').map(b => b.d);
  const n = drive(nv, 'BUY', ndays);
  console.log('     NVDA BUY from 11-24: ' + n.seq.map(s => `${s.d.slice(5)} ${s.stop} ${s.state}`).join(' · '));
  console.log(`     NVDA stop-outs in the window: ${j(stopOuts(n.seq))} (Dec 4 low 136.51 < 138.60)`);
  if (populated('NVDA plans', byPlan(n.seq).length)) {
    row('NVDA real fall: stop never decreases within a plan', monotone(n.seq, 'BUY'), true);
    row('NVDA real fall: the 138.60 stop was hit on 2026-12-04', stopOuts(n.seq)[0], '2026-12-04');
    row('NVDA real fall: re-entry issued a fresh plan', byPlan(n.seq).length, 2);
  }
  // Real bars: the strongest 10-session rise in AAPL's year.
  const ap = BARS.AAPL;
  let best = 30;
  for (let i = 30; i < ap.length - 11; i++) if (ap[i + 10].c - ap[i].c > ap[best + 10].c - ap[best].c) best = i;
  const adays = ap.slice(best, best + 10).map(b => b.d);
  const a = drive(ap, 'BUY', adays);
  console.log(`     AAPL BUY over its strongest 10-session rise (${adays[0]} → ${adays.at(-1)}): ` + a.seq.map(s => s.stop).join(' · '));
  console.log(`     AAPL stop-outs in the window: ${j(stopOuts(a.seq))}`);
  row('AAPL real rise: stop never decreases within a plan', monotone(a.seq, 'BUY'), true);
  const lastRun = byPlan(a.seq).at(-1);
  row('AAPL real rise: the last plan tightened at least once', lastRun.at(-1).stop > lastRun[0].stop, true);
}

console.log('\n== 4. SELL mirror ===========================================================\n');
const K = 300;
const mirror = bars => bars.map(b => ({ d: b.d, o: K - b.o, h: K - b.l, l: K - b.h, c: K - b.c, v: b.v }));
{
  const m = mirror(BARS.NVDA);
  const ev = W.planEvaluate(seed({ side: 'SELL', stop: K - 124, refClose: K - 127.53 }), upTo(m, '2026-12-14'), preOpen('2026-12-15'));
  console.log(`     ${W.planSentence(ev)}`);
  row('mirror: state', ev.state, 'stopped');
  row('mirror: breachPt', ev.breachPt, '2026-12-14');
  near('mirror: breachExtreme = K − 123.54 (the HIGH)', ev.breachExtreme, K - 123.54, 0.005);
  near('mirror: breachClose = K − 123.62', ev.breachClose, K - 123.62, 0.005);
  row('mirror: closedThrough', ev.closedThrough, true);
  row('mirror: sentence says above', /closed at 176\.38, above it\. That entry is stopped out\./.test(W.planSentence(ev)), true);

  const buy  = W.planApplyRating(null, 'BUY',  upTo(BARS.NVDA, '2026-12-11'), preOpen('2026-12-14'));
  const sell = W.planApplyRating(null, 'SELL', upTo(m, '2026-12-11'), preOpen('2026-12-14'));
  near('mirror: SELL ATR equals BUY ATR', sell.atr14, buy.atr14, 1e-4);
  near('mirror: SELL stop = K − BUY stop', sell.stop, K - buy.stop, 0.011);
  row('mirror: SELL basis says +', /\+ 2 × ATR14/.test(sell.stopBasis), true);

  const rise = line(60, 100, 0.1, 3);                       // a gentle rise: SELL candidates rise
  const { seq } = drive(rise, 'SELL', rise.slice(30, 40).map(b => b.d));
  console.log('     rising (SELL): ' + seq.map(s => `${s.stop} ${s.state}`).join(' · '));
  row('rising: no SELL stop-out (one plan)', stopOuts(seq).length, 0);
  row('rising: SELL stop never increases', monotone(seq, 'SELL'), true);
  row('rising: SELL stop stays at issue', seq.at(-1).stop, seq[0].stop);
  // The mirrored NVDA fall is a SELL rise: same stop-out on the mirrored Dec 4 high.
  const mn = drive(m, 'SELL', m.filter(b => b.d >= '2026-11-24' && b.d <= '2026-12-10').map(b => b.d));
  row('mirror NVDA: SELL stop never increases within a plan', monotone(mn.seq, 'SELL'), true);
  row('mirror NVDA: stopped on the same session', stopOuts(mn.seq)[0], '2026-12-04');
  const fall = line(60, 200, -0.5, 1.5);
  const f = drive(fall, 'SELL', fall.slice(30, 40).map(b => b.d));
  console.log('     falling (SELL): ' + f.seq.map(s => s.stop).join(' · '));
  row('falling: SELL stop strictly decreases every pass', f.seq.every((s, i) => i === 0 || s.stop < f.seq[i - 1].stop), true);
}

console.log('\n== 5. Friday issue, Monday evaluation =======================================\n');
{
  const nv = BARS.NVDA;
  const fri = W.planApplyRating(null, 'BUY', upTo(nv, '2026-12-10'), preOpen('2026-12-11'));   // Fri 06:00
  const mon = W.planEvaluate(fri, upTo(nv, '2026-12-11'), preOpen('2026-12-14'));             // Mon 06:00
  console.log(`     Fri: ${W.planSentence(fri)}`);
  console.log(`     Mon: ${W.planSentence(mon)}`);
  row('Friday plan survives to Monday: open', mon.state, 'open');
  row('Monday tested the Friday session', mon.checkedThrough, '2026-12-11');
  row('issue date unchanged', mon.issuedPt, '2026-12-11');
  const ttl = Number((src.match(/const PLAN_TTL\s*=\s*([\d_ *]+);/) || [])[1]?.replace(/_/g, '').split('*').reduce((a, b) => a * Number(b), 1));
  row('PLAN_TTL >= 90 days (a weekend cannot expire it)', ttl >= 90 * 86400, true);
  console.log(`     PLAN_TTL = ${ttl}s = ${ttl / 86400}d; analysis: TTL is 172800s = 2d`);
  // Friday AFTER the bell: the Friday bar is the reference, and Monday must not re-test it.
  const friPm = W.planApplyRating(null, 'BUY', upTo(nv, '2026-12-11'), afterBell('2026-12-11'));
  row('Friday after-bell plan: refPt is Friday', friPm.refPt, '2026-12-11');
  const monPm = W.planEvaluate(friPm, upTo(nv, '2026-12-11'), preOpen('2026-12-14'));
  row('Monday pre-open: nothing new to test, still open', monPm.state, 'open');
}

console.log('\n== 6. Same-day double write is idempotent ===================================\n');
{
  const nv = BARS.NVDA;
  const night = W.planApplyRating(null, 'BUY', upTo(nv, '2026-12-11'), preOpen('2026-12-14'));
  // The ticker-page button at 2pm PT: the Dec 14 bar is now settled.
  const view = upTo(nv, '2026-12-14');
  const btn = W.planApplyRating(W.planEvaluate(night, view, afterBell('2026-12-14')), 'BUY', view, afterBell('2026-12-14'));
  row('issue date unchanged',   btn.issuedPt, night.issuedPt);
  row('reference close unchanged', btn.refClose, night.refClose);
  row('stop unchanged',         btn.stop, night.stop);
  row('history unchanged',      btn.stopHistory.length, night.stopHistory.length);
  // A ratchet day written twice: the second write does not move the stop again.
  const rise = line(60, 100, 0.5, 1.5);
  const d0 = rise[30].d, d1 = rise[31].d;
  const p0 = W.planApplyRating(null, 'BUY', rise.filter(b => b.d < d0), preOpen(d0));
  const v1 = rise.filter(b => b.d < d1);
  const p1 = W.planApplyRating(W.planEvaluate(p0, v1, preOpen(d1)), 'BUY', v1, preOpen(d1));
  const v1b = rise.filter(b => b.d <= d1);
  const p1b = W.planApplyRating(W.planEvaluate(p1, v1b, afterBell(d1)), 'BUY', v1b, afterBell(d1));
  console.log(`     ratchet day: ${p0.stop} → ${p1.stop}; second write same day → ${p1b.stop}`);
  row('ratchet applied once', p1.stop > p0.stop, true);
  row('second write the same day does not move it', p1b.stop, p1.stop);
}

console.log('\n== 7. Missing bars → unknown, never open ====================================\n');
{
  const base = seed();
  const none = W.planEvaluate(base, [], preOpen('2026-12-15'));
  row('no bars: unknown', none.state, 'unknown');
  row('  ... with a reason', none.unknownReason, 'no daily bars available');
  const late = W.planEvaluate(base, BARS.NVDA.filter(b => b.d >= '2026-12-14'), preOpen('2026-12-15'));
  row('bars start after the cursor: unknown', late.state, 'unknown');
  row('  ... naming both dates', /2026-12-14.*2026-12-11/.test(late.unknownReason), true);
  const holed = upTo(BARS.NVDA, '2026-12-14').map(b => b.d === '2026-12-14' ? { ...b, l: null } : b);
  const hole = W.planEvaluate(base, holed, preOpen('2026-12-15'));
  row('a null low on a session to test: unknown', hole.state, 'unknown');
  const after = W.planApplyRating(none, 'BUY', [], preOpen('2026-12-15'));
  row('unknown + same-side rating stays unknown (not open)', after.state, 'unknown');
  row('sentence says do not assume intact', /Do not assume it is intact/.test(W.planSentence(none)), true);
  // Next day, bars back: the unknown plan is re-tested and the breach found.
  const back = W.planEvaluate(after, upTo(BARS.NVDA, '2026-12-14'), preOpen('2026-12-16'));
  row('unknown re-tested when bars return: stopped', back.state, 'stopped');
  row('  ... on the true breach session', back.breachPt, '2026-12-14');
  row('schema mismatch reads as absent', W.planEvaluate({ ...base, schema: 0 }, BARS.NVDA, preOpen('2026-12-15')), null);
  const fresh = W.planApplyRating(null, 'BUY', [], preOpen('2026-12-15'));
  row('new plan with no bars: stop null, not invented', fresh.stop, null);
  row('  ... with stopReason', typeof fresh.stopReason === 'string', true);
}

console.log('\n== 8. Re-entry after a stop-out =============================================\n');
{
  const view = upTo(BARS.NVDA, '2026-12-14');
  const stopped = W.planEvaluate(seed(), view, preOpen('2026-12-15'));
  const re = W.planApplyRating(stopped, 'BUY', view, preOpen('2026-12-15'));
  const fresh = W.planStopFor('BUY', view);
  console.log(`     ${W.planSentence(re)}`);
  row('state open',            re.state, 'open');
  row('reentry true',          re.reentry, true);
  row('issued today',          re.issuedPt, '2026-12-15');
  row('priorStop.stop',        re.priorStop?.stop, 124);
  row('priorStop.breachPt',    re.priorStop?.breachPt, '2026-12-14');
  row('priorStop.breachExtreme', re.priorStop?.breachExtreme, 123.54);
  row('stop computed fresh from today\'s bars', re.stop, fresh.stop);
  row('fresh refClose = Dec 14 close', re.refClose, 123.62);
  row('breach fields cleared on the new plan', re.breachPt, null);
  const sell = W.planApplyRating(stopped, 'SELL', view, preOpen('2026-12-15'));
  row('opposite side after a stop-out: reentry false', sell.reentry, false);
  row('  ... but the stop-out is carried', sell.priorStop?.breachPt, '2026-12-14');
}

console.log('\n== 9. HOLD after a stop-out keeps it visible =================================\n');
{
  const view = upTo(BARS.NVDA, '2026-12-14');
  const stopped = W.planEvaluate(seed(), view, preOpen('2026-12-15'));
  const hold = W.planApplyRating(stopped, 'HOLD', view, preOpen('2026-12-15'));
  row('state stays stopped', hold.state, 'stopped');
  row('old stop kept',       hold.stop, 124);
  row('breachPt kept',       hold.breachPt, '2026-12-14');
  row('breachExtreme kept',  hold.breachExtreme, 123.54);
  const nextDay = W.planApplyRating(W.planEvaluate(hold, BARS.NVDA, midSession('2026-12-16')), 'HOLD', BARS.NVDA, midSession('2026-12-16'));
  row('a day later, still stopped', nextDay.state, 'stopped');
  row('sentence still says stopped out', /stopped out/.test(W.planSentence(nextDay)), true);
  row('HOLD with no prior plan stores nothing', W.planApplyRating(null, 'HOLD', view, preOpen('2026-12-15')), null);
}

console.log('\n== 10. Rating change while open; the forming bar ============================\n');
{
  const nv = BARS.NVDA;
  const open = W.planApplyRating(null, 'BUY', upTo(nv, '2026-12-11'), preOpen('2026-12-14'));
  const view = upTo(nv, '2026-12-14');
  const ev = W.planEvaluate(open, view, preOpen('2026-12-15'));
  const hold = W.planApplyRating(ev, 'HOLD', view, preOpen('2026-12-15'));
  row('open + HOLD → closed', hold.state, 'closed');
  row('  ... closedReason says it is a rating change', /rating change, not a stop-out/.test(hold.closedReason), true);
  const flip = W.planApplyRating(ev, 'SELL', view, preOpen('2026-12-15'));
  row('open + SELL → new SELL plan', `${flip.side}/${flip.state}`, 'SELL/open');
  row('  ... superseded carries the closed BUY', flip.superseded?.side, 'BUY');
  row('  ... and is not a re-entry', flip.reentry, false);

  // The forming Dec 15 bar (low 119.77 at fetch): a stop at 120 is traded through
  // intraday — a traded low is a traded low — but the close is not yet a close.
  const p120 = seed({ stop: 120, issuedPt: '2026-12-15', refPt: '2026-12-14', refClose: 123.62, checkedThrough: '2026-12-14' });
  const intra = W.planEvaluate(p120, nv, midSession('2026-12-15'));
  console.log(`     ${W.planSentence(intra)}`);
  row('forming bar breach: stopped', intra.state, 'stopped');
  row('  ... breachPartial true', intra.breachPartial, true);
  row('  ... closedThrough unknown (null), not false', intra.closedThrough, null);
  const { completed, partial } = W.planSplitBars(nv, midSession('2026-12-15'));
  row('split: Dec 15 is the partial bar mid-session', partial?.d, '2026-12-15');
  row('split: after the bell it is completed', W.planSplitBars(nv, afterBell('2026-12-15')).partial, null);
  row('split: unknown hour reads as forming', W.planSplitBars(nv, { todayEt: '2026-12-15' }).partial?.d, '2026-12-15');
  row('split: 21:30 PT (00:30 ET next day) does not mark a settled bar forming',
    W.planSplitBars(upTo(nv, '2026-12-14'), { todayEt: '2026-12-15', etHour: 0 }).partial, null);
  const mid = W.planEvaluate(p120.stop ? { ...p120, stop: 100 } : p120, nv, midSession('2026-12-15'));
  row('a forming bar does not advance the cursor', mid.checkedThrough, '2026-12-14');
  row('ATR ignores the forming bar', W.planStopFor('BUY', completed).refPt, '2026-12-14');
}

/* §TASK2 */

process.exit(reportVerdict({
  label: 'plan engine', comparisons: t.comparisons, failures: t.failures, minComparisons: 117,
}));
