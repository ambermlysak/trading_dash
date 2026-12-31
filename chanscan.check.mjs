/* The off-watchlist channel scan — `collectChannelScan`, `chanscan:{PT-date}`,
 * GET /api/channel/scan.
 *
 *   node chanscan.check.mjs                      offline, deterministic, on a fixed clock
 *   node --max-http-header-size=262144 chanscan.check.mjs --dry-run <watchlist.json>
 *                                                the first 60 universe names against
 *                                                Yahoo's PUBLIC endpoints, stats and kept
 *                                                rows printed, NOTHING written to any KV
 *                                                (an in-memory map stands in for it)
 *
 * WHAT THIS CHECKS (offline):
 *   1. The universe: paging until exhausted, every gate's removal count (in the query
 *      and on the rows), the exchange term honoured / ignored / refused, market-cap order.
 *   2. Watchlist names are excluded, and the cap takes the first CHANSCAN_MAX_NAMES after.
 *   3. Only turn_confirmed is kept; the per-state counts.
 *   4. Enrichment turns the earnings veto from unchecked to tested; the options gate
 *      drops rows by reason; a quoteSummary failure keeps the row, unenriched, saying why.
 *   5. The 25-row enrichment cap and its ordering (fewest structural misses, ties by ticker).
 *   6. N consecutive chart failures stop the scan and publish complete:false.
 *   7. A zero-turn day stores rows: [] with its stats, complete, stamped.
 *   8. The dedup: a stamped day skips; an incomplete run is not stamped and retries.
 *   9. A missing watchlist refuses (rows: null), unstamped.
 *  10. GET /api/channel/scan: KV only, no outbound fetch; walk-back serves an older
 *      record under its own date (a Friday record read on the Tuesday after a Monday
 *      holiday, on a fixed clock); 5 days back is ok:false with a reason.
 *  11. The dispatch window equals the 2:00pm PT branch's on every quarter-hour.
 *  14. The cap read from the Worker's constant: a universe below it is scanned whole
 *      (unscanned 0, capped false), exactly at it too, and one name past it is capped.
 *  13. BARFIX per scanned name: stats.repaired / repairFailed, one hourly fetch per name
 *      with an empty entry and none otherwise, and the cost derivation (+R).
 *
 * BLIND SPOTS:
 *   - Yahoo is stubbed. Step 0 met a 429 on 2026-12-18 and 2026-12-19; the universe
 *     size (760 off-watchlist) and the 200-name cost (5.9 s, capCost 214, 0 failures)
 *     come from Amber's manual run of 2026-12-19 as she reported them, not from this
 *     script. The dry run (60 names) has not been run. No full-universe scan has run.
 *   - The scan is called directly, not through scheduled(), so `_instr.bindingOps` is 0
 *     here: the KV stub is not wrapped. It proves the job's logic, not a cron firing.
 *   - The fixtures prove the pipeline keeps what channelRead confirms. Nothing here says
 *     whether a confirmed turn is worth anything: the backtest found no edge.
 */
import fs from 'fs';
import { tally, record, reportVerdict } from './check-harness.mjs';

const DRY = process.argv.includes('--dry-run');

/* Installed before the import: INSTR captures globalThis.fetch at module load. */
const realFetch = globalThis.fetch;
let ext = 0, respond = () => new Response('{}', { status: 404 });
const fetched = [];
if (!DRY) globalThis.fetch = async (u, init) => { ext++; const url = String(u?.url ?? u); fetched.push(url); return respond(url, init); };
const W = await import('./worker.js');

/* ── KV stand-in ─────────────────────────────────────────────────────────── */
function kv(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const ops = { gets: [], puts: [] };
  return { store, ops, REC_LOG: {
    async get(k, type) { ops.gets.push(k); const v = store.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; },
    async put(k, v, o = {}) { ops.puts.push({ k, ttl: o.expirationTtl ?? null }); store.set(k, v); },
    async delete(k) { store.delete(k); },
    async list() { return { keys: [], list_complete: true }; },
  } };
}

if (DRY) {
  const file = process.argv[process.argv.indexOf('--dry-run') + 1];
  if (!file || !fs.existsSync(file)) {
    console.log('usage: node --max-http-header-size=262144 chanscan.check.mjs --dry-run <watchlist.json>');
    console.log('  <watchlist.json> is a JSON array of the watchlist tickers to exclude.');
    process.exit(2);
  }
  const watchlist = JSON.parse(fs.readFileSync(file, 'utf8'));
  const env = kv();                                   // in memory: nothing reaches any real KV
  const t0 = Date.now();
  const rec = await W.collectChannelScan(env, { dryRun: { maxNames: 60, watchlist } });
  console.log(`DRY RUN · ${new Date().toISOString()} · ${Date.now() - t0} ms · watchlist excluded from ${file} (${watchlist.length})`);
  console.log(`complete ${rec.complete} · capped ${rec.capped} · reason ${rec.reason ?? 'none'} · stoppedAt ${JSON.stringify(rec.stoppedAt)}`);
  console.log('STATS', JSON.stringify(rec.stats, null, 2));
  for (const r of rec.rows || []) {
    const c = r.channel;
    console.log(`  ${r.ticker.padEnd(6)} ${c.call} ${c.side} z ${c.z} · ${c.confidence} [${(c.confidenceMissing || []).map(x => x.kind)}] · `
      + `enriched ${r.enriched} · earnings ${r.earningsChecked ? `${r.daysToEarnings}d` : 'unchecked'} · OI ${r.chainOi} · ${r.sector ?? '-'} · ${r.name ?? ''}`);
  }
  console.log(`KV writes made by the job: ${env.ops.puts.filter(p => p.k.startsWith('chanscan')).length} (in-memory only)`);
  process.exit(0);
}

const t = tally();
function row(label, got, want) {
  const g = typeof got === 'object' ? JSON.stringify(got) : String(got);
  const w = typeof want === 'object' ? JSON.stringify(want) : String(want);
  const ok = record(t, g === w);
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label.padEnd(62)} got ${g.padEnd(24)} want ${w}`);
}
const kinds = a => (a || []).map(x => x.kind).join(',');

/* ── Bars (channel.check.mjs's shapes, rebuilt here) ────────────────────── */
const mk = (closes, half = 0.6) => closes.map(c => ({ high: c + half, low: c - half, close: c, volume: 1000 }));
const wave = (n, period, amp = 5) => Array.from({ length: n }, (_, i) => 100 + amp * Math.sin(2 * Math.PI * i / period) ** 3);
const tail = (n, run, ups, step, bottom = 93.5) => {
  const c = wave(n, 10), a = c[c.length - 1];
  for (let i = 1; i <= run; i++) c.push(a + (bottom - a) * i / run);
  for (let i = 0; i < ups; i++) c.push(c[c.length - 1] + step);
  return c;
};
const lean = (b, k) => b.map((x, i) => ({ ...x, high: x.high + k * i, low: x.low + k * i, close: x.close + k * i }));
function fit(bars) {
  const w = bars.slice(-30).map(b => b.close), xb = 14.5, yb = w.reduce((a, b) => a + b, 0) / 30;
  let xy = 0, xx = 0;
  w.forEach((y, i) => { xy += (i - xb) * (y - yb); xx += (i - xb) ** 2; });
  const m = xy / xx, c = yb - m * xb;
  return { m, c, s: Math.sqrt(w.reduce((a, y, i) => a + (y - c - m * i) ** 2, 0) / 28) };
}
const at = (bars, z) => { const f = fit(bars); return f.c + f.m * 30 + z * f.s; };
const TURN = mk(tail(50, 3, 3, 0.8, 90));
/* type → [bars, z of the live price, structural misses channel.check.mjs §5 established] */
const TYPES = {
  range:    [mk(wave(62, 12)), 0.3, null],
  turn:     [TURN, -1.7, 0],
  falling:  [lean(TURN, -0.2), -1.7, 1],            // [tilt]
  void:     [TURN, -2.7, 1],                        // [void]
  twoTouch: [mk(tail(53, 5, 2, 0.15, 90)), -1.7, 2], // [touches, tilt]
  short:    [mk(wave(20, 10)), 0, null],
};

/* THE CLOCK: 2026-12-17 14:00 PT (17:00 ET, after the close). Bars end two sessions
   earlier, so the line is read at x = 30 whatever the forming-bar rule decides. */
const NOW = Date.parse('2026-12-17T14:00:00-08:00');
const TODAY = '2026-12-17';
const END = Date.UTC(2026, 11, 15, 14, 30) / 1000;
const chartJson = (type) => {
  const [b, z] = TYPES[type];
  return { chart: { result: [{ meta: { regularMarketPrice: at(b, z) },
    timestamp: b.map((_, i) => END - (b.length - 1 - i) * 86400),
    indicators: { quote: [{ close: b.map(x => x.close), high: b.map(x => x.high), low: b.map(x => x.low), volume: b.map(x => x.volume) }] } }] } };
};

/* ── The screener world ─────────────────────────────────────────────────── */
const letters = i => { let s = ''; for (let k = 0; k < 3; k++) { s = String.fromCharCode(65 + (i % 26)) + s; i = Math.floor(i / 26); } return s; };
const nm = i => `Q${letters(i)}`;                       // generated, never a hand-typed ticker
function universe(good) {
  const R = (symbol, cap, o = {}) => ({ symbol, quoteType: 'EQUITY', exchange: o.exchange ?? 'NMS', longName: `${symbol} Corp`,
    marketCap: { raw: cap }, regularMarketPrice: { raw: o.price ?? 100 },
    ...(o.noAvg ? {} : { averageDailyVolume3Month: { raw: o.avg ?? 1_000_000 } }) });
  const step = Math.min(1e9, 8.5e11 / good);              // 1e9 up to 850 names: the old worlds unchanged
  const rows = Array.from({ length: good }, (_, i) => R(nm(i), 9e11 - i * step));
  const ex = { capLow: 7, priceLow: 5, otc: 6, shape: 2, dup: 1, lowDv: 3, noAvg: 2 };
  let j = 0; const cap = () => 8.995e11 - (j++) * 7.3e9;   // interleaved among the good rows
  for (let i = 0; i < ex.capLow; i++) rows.push(R(`XC${letters(i)}`, 5e9));
  for (let i = 0; i < ex.priceLow; i++) rows.push(R(`XP${letters(i)}`, cap(), { price: 10 }));
  for (let i = 0; i < ex.otc; i++) rows.push(R(`XO${letters(i)}`, cap(), { exchange: 'PNK' }));
  rows.push(R('XSA.WS', cap()), R('X1B', cap()));          // a warrant suffix, a digit
  rows.push(R(nm(10), 1.5e10));                              // a duplicate symbol, smaller cap
  for (let i = 0; i < ex.lowDv; i++) rows.push(R(`XL${letters(i)}`, cap(), { avg: 1000 }));
  for (let i = 0; i < ex.noAvg; i++) rows.push(R(`XN${letters(i)}`, cap(), { noAvg: true }));
  rows.sort((a, b) => b.marketCap.raw - a.marketCap.raw);
  return { rows, ex };
}

function install(w) {
  const { rows, exch = 'honour', types = {}, failCharts = new Set(), oi = {}, earnDays = {}, qsFail = new Set() } = w;
  w.screenerCalls = [];
  respond = (url, init) => {
    if (url.includes('/v1/finance/screener')) {
      const body = JSON.parse(init.body);
      const ops = body.query.operands;
      const has = f => ops.some(o => o.operands?.[0] === f);
      const exTerm = ops.find(o => o.operator === 'or');
      w.screenerCalls.push({ size: body.size, offset: body.offset, n: ops.length });
      if (exTerm && exch === 'reject') return new Response('{"finance":{"error":"bad field"}}', { status: 400 });
      const allowed = exTerm ? exTerm.operands.map(o => o.operands[1]) : null;
      const q = rows.filter(r => (!has('intradaymarketcap') || r.marketCap.raw > 1e10)
        && (!has('intradayprice') || r.regularMarketPrice.raw > 20)
        && (!allowed || exch === 'ignore' || allowed.includes(r.exchange)));
      return Response.json({ finance: { result: [{ total: q.length, quotes: q.slice(body.offset, body.offset + body.size) }] } });
    }
    const s = url.match(/\/(?:chart|quoteSummary|options)\/([A-Za-z.]+)/)?.[1];
    if (url.includes('/v8/finance/chart/')) {
      if (failCharts.has(s)) return new Response('{}', { status: 404 });
      return Response.json(chartJson(types[s] || 'range'));
    }
    if (url.includes('/v10/finance/quoteSummary/')) {
      if (qsFail.has(s)) return new Response('{}', { status: 500 });
      const d = earnDays[s] ?? 60;
      return Response.json({ quoteSummary: { result: [{ price: { quoteType: 'EQUITY', longName: `${s} Inc` },
        assetProfile: { sector: 'Industrials' },
        calendarEvents: { earnings: { earningsDate: [{ raw: Math.floor(NOW / 1000) + d * 86400 }] } } }] } });
    }
    if (url.includes('/v7/finance/options/')) {
      if (oi[s] === 'none') return Response.json({ optionChain: { result: [] } });
      const n = oi[s] ?? 5000;
      return Response.json({ optionChain: { result: [{ expirationDates: [1], options: [{ expirationDate: 1798000000,
        calls: [{ openInterest: { raw: n / 2 } }], puts: [{ openInterest: { raw: n / 2 } }] }] }] } });
    }
    return new Response('{}', { status: 404 });
  };
}
const CRUMB = { 'yahoo:crumb': { crumb: 'c', cookie: '', ts: Date.now() } };
const scan = (env, o = {}) => W.collectChannelScan(env, { nowMs: NOW, todayPt: TODAY, ...o });

/* ═══ The main world: CAP + 320 good names, 5 on the watchlist, 30 turned ═══
   THE CAP IS READ FROM THE WORKER'S SOURCE (`CHANSCAN_MAX_NAMES`, the way §10 reads the
   TTL: worker.js exports functions only), never typed, so this world stays ABOVE it
   whatever its value: 315 off-watchlist names go unscanned. */
const CAP = Number(fs.readFileSync(new URL('./worker.js', import.meta.url), 'utf8')
  .match(/const CHANSCAN_MAX_NAMES\s*=\s*(\d+);/)?.[1]);
if (!Number.isInteger(CAP) || CAP < 1) { console.log('FAIL CHANSCAN_MAX_NAMES not found in worker.js'); process.exit(1); }
const GOOD = CAP + 320;
const pagesFor = n => [...Array(Math.floor(n / 250)).fill(250), ...(n % 250 ? [n % 250] : [])];
const { rows: U, ex: EX } = universe(GOOD);
const WATCH = [0, 1, 2, 40, 41].map(nm);
const offList = Array.from({ length: GOOD }, (_, i) => nm(i)).filter(s => !WATCH.includes(s));   // market-cap order
const types = {};
const assign = (type, idxs) => idxs.forEach(i => { types[offList[i]] = type; });
assign('turn',     [3, 9, 15, 21, 27, 33, 39, 45, 51, 57, 63, 69]);         // 12 × 0 structural
assign('falling',  [5, 11, 17, 23, 29, 35, 41, 47]);                         //  8 × 1
assign('void',     [7, 13, 19, 25, 31, 37]);                                 //  6 × 1
assign('twoTouch', [77, 88, 99, 111]);                                       //  4 × 2
assign('short',    [150, 151]);
types[offList[CAP + 50]] = 'turn';                                           // past the cap: never scanned
const turnedNames = Object.keys(types).filter(s => ['turn', 'falling', 'void', 'twoTouch'].includes(types[s])
  && offList.indexOf(s) < CAP);
const W1 = { rows: U, types,
  oi: { [offList[9]]: 500, [offList[15]]: 'none' },                         // dropped: below OI, no chain
  earnDays: { [offList[21]]: 5 },                                            // inside the 14-day veto
  qsFail: new Set([offList[27]]) };
install(W1);
const env1 = kv({ ...CRUMB, 'watchlist:tickers': WATCH });
ext = 0; fetched.length = 0;
const R1 = await scan(env1);
const EXT1 = ext;
const fetchedMain = [...fetched];
const charts = fetched.filter(u => u.includes('/v8/finance/chart/')).map(u => u.match(/chart\/([A-Za-z.]+)/)[1]);
const S1 = R1.stats;

console.log('\n§1  THE UNIVERSE: paging and every gate');
{
  const u = S1.universe;
  const passQuery = U.filter(r => r.marketCap.raw > 1e10 && r.regularMarketPrice.raw > 20 && r.exchange !== 'PNK').length;
  console.log(`     screener rows ${U.length} · pass the query ${passQuery} · screener calls ${W1.screenerCalls.length}`);
  row('count queries: base / +market cap / +price', [u.counts.base, u.counts['market-cap'], u.counts.price],
      [U.length, U.length - EX.capLow, U.length - EX.capLow - EX.priceLow]);
  row('removed by market cap (in the query)', u.removed['market-cap'], EX.capLow);
  row('removed by price (in the query)', u.removed.price, EX.priceLow);
  row('removed by the exchange term (in the query)', u.removed['exchange-query'], EX.otc);
  row('paged until exhausted: page sizes', u.pages, pagesFor(passQuery));
  row('returned = the screener total', `${u.returned}/${u.screenerTotal}`, `${passQuery}/${passQuery}`);
  row('removed on the rows: shape / duplicate / exchange', [u.removed.shape, u.removed.duplicate, u.removed.exchange], [EX.shape, EX.dup, 0]);
  row('removed on the rows: no $-volume / under the floor', [u.removed['no-dollar-volume'], u.removed['dollar-volume']], [EX.noAvg, EX.lowDv]);
  row('eligible = the good names', u.eligible, GOOD);
  row('exchange term was in the query', u.exchangeInQuery, true);
  row('  and honoured (nothing removed on the rows)', u.exchangeHonoured, true);
  row('universe complete', u.complete, true);

  /* stats.rowFields: every field on any returned row, listed ONCE at the top of
     stats. The fixture's rows carry neither `sector` nor `shortName`, and two lack
     the 3-month average volume, so the missing counts are known in advance. */
  console.log(`     rowFields: ${JSON.stringify(S1.rowFields)}`);
  row('rowFields: the fixture row shape, sorted', S1.rowFields,
      ['averageDailyVolume3Month', 'exchange', 'longName', 'marketCap', 'quoteType', 'regularMarketPrice', 'symbol']);
  row('  listed once: not repeated in the universe block', 'rowFields' in u || 'rowFieldsMissing' in u, false);
  row('rowFieldsMissing: sector / shortName / 3-month avg volume / symbol',
      [S1.rowFieldsMissing.sector, S1.rowFieldsMissing.shortName, S1.rowFieldsMissing.averageDailyVolume3Month, S1.rowFieldsMissing.symbol],
      [passQuery, passQuery, EX.noAvg, 0]);

  for (const [mode, label, inQuery, honoured] of [['ignore', 'ignored by the screener', true, false], ['reject', 'refused with a 400', false, null]]) {
    install({ rows: U, types: {}, exch: mode });
    const r = await scan(kv({ ...CRUMB, 'watchlist:tickers': WATCH }), { dryRun: { maxNames: 4, watchlist: WATCH } });
    const x = r.stats.universe;
    row(`exchange term ${label}: in query / removed on rows`, `${x.exchangeInQuery}/${x.removed.exchange}`, `${inQuery}/${EX.otc}`);
    row(`  exchangeHonoured`, x.exchangeHonoured, honoured);
    row(`  eligible unchanged`, x.eligible, GOOD);
    row(`  complete`, x.complete, true);
  }
  install(W1);
}

console.log('\n§2  THE WATCHLIST AND THE CAP');
{
  row('no watchlist name was fetched', charts.filter(s => WATCH.includes(s)), []);
  row('onWatchlist counted', S1.onWatchlist, WATCH.length);
  row('universe size = eligible minus the watchlist', S1.universeSize, GOOD - WATCH.length);
  row('cap = the Worker\'s CHANSCAN_MAX_NAMES', S1.cap, CAP);
  row('  CHANSCAN_MAX_NAMES is 1000 (Amber, 2026-12-28)', CAP, 1000);
  row('  the record\'s cap, unscanned and capped agree', `${S1.cap}/${S1.unscanned === S1.universeSize - S1.cap}/${R1.capped}`, `${CAP}/true/true`);
  row('scanned / unscanned', `${S1.scanned}/${S1.unscanned}`, `${CAP}/${GOOD - WATCH.length - CAP}`);
  row('the record says capped', R1.capped, true);
  row(`scanned the first ${CAP} off-watchlist names, in market-cap order`, charts.join() === offList.slice(0, CAP).join(), true);
  row(`the turned name at position ${CAP + 51} was never fetched`, charts.includes(offList[CAP + 50]), false);
}

console.log('\n§3  ONLY turn_confirmed IS KEPT');
{
  const want = { turn: 12, falling: 8, void: 6, twoTouch: 4, short: 2 };
  row('states', S1.states, { mid: CAP - 30 - 2, turn_confirmed: 30, null: 2 });
  row('  null channels counted', S1.nullReasons, 2);
  row('turned', S1.turned, Object.values(want).reduce((a, b) => a + b, 0) - want.short);
  row('every kept row is turn_confirmed', (R1.rows || []).every(r => r.channel?.state === 'turn_confirmed'), true);
  row('kept = turned − dropped for options', R1.rows.length, 30 - 2);
  row('no kept row is a mid or null name', R1.rows.filter(r => !turnedNames.includes(r.ticker)).map(r => r.ticker), []);
}

console.log('\n§4  ENRICHMENT: the earnings veto, the options gate, a failed quoteSummary');
{
  const by = Object.fromEntries(R1.rows.map(r => [r.ticker, r]));
  const plain = by[offList[3]], soon = by[offList[21]], late = R1.rows.find(r => !r.enriched && /enrichment cap/.test(r.unenrichedReason));
  console.log(`     before: ${late.ticker} vetoes ${JSON.stringify(late.channel.vetoes.map(v => [v.kind, v.checked]))}`);
  console.log(`     after:  ${plain.ticker} vetoes ${JSON.stringify(plain.channel.vetoes.map(v => [v.kind, v.checked]))} · daysToEarnings ${plain.daysToEarnings}`);
  row('unenriched: the earnings veto is unchecked', late.channel.vetoes.find(v => v.kind === 'earnings')?.checked, false);
  row('enriched, 60 days out: tested, and no earnings veto', `${plain.earningsChecked}/${kinds(plain.channel.vetoes)}`, 'true/news');
  row('  confidenceMissing loses earnings', kinds(plain.channel.confidenceMissing), 'verdict');
  row('enriched, 5 days out: the veto is tested and fires', soon.channel.vetoes.find(v => v.kind === 'earnings')?.checked, true);
  row('  daysToEarnings from the clock passed in', soon.daysToEarnings, 5);
  row('  confidenceMissing names it first', kinds(soon.channel.confidenceMissing), 'earnings,verdict');
  row('the re-grade did not change the state or call', `${soon.channel.state}/${soon.channel.call}`, 'turn_confirmed/BUY');
  row('enriched rows carry sector, name, chain OI', `${plain.sector}/${plain.name}/${plain.chainOi}`, `Industrials/${offList[3]} Inc/5000`);
  row('options gate: below OI dropped, no chain dropped', `${by[offList[9]] === undefined}/${by[offList[15]] === undefined}`, 'true/true');
  row('  dropped for options, by reason', S1.droppedOptions, { total: 2, belowOi: 1, noChain: 1, fetchFailed: 0 });
  const failed = by[offList[27]];
  row('quoteSummary failed: kept, enriched false, reason named', `${failed.enriched}/${/quoteSummary failed/.test(failed.unenrichedReason)}`, 'false/true');
  row('  and its veto is still unchecked', failed.channel.vetoes.find(v => v.kind === 'earnings')?.checked, false);
  row('  counted', `${S1.enrichFailures.quoteSummary}/${S1.enriched}`, '1/22');
}

console.log('\n§5  THE 25-ROW ENRICHMENT CAP AND ITS ORDER');
{
  const structural = s => TYPES[types[s]][2];
  const expected = [...turnedNames].sort((a, b) => structural(a) - structural(b) || (a < b ? -1 : 1));
  const enrichedSet = expected.slice(0, 25), rest = expected.slice(25);
  const tried = R1.rows.filter(r => !/enrichment cap/.test(r.unenrichedReason ?? '')).map(r => r.ticker);
  const stored = R1.rows.filter(r => /enrichment cap/.test(r.unenrichedReason ?? '')).map(r => r.ticker).sort();
  console.log(`     expected order: ${expected.map(s => `${s}:${structural(s)}`).join(' ')}`);
  row('cap hit', S1.enrichCapHit, true);
  row('the enriched 25 are the fewest-structural, ties by ticker',
      tried.every(s => enrichedSet.includes(s)) && enrichedSet.filter(s => !tried.includes(s)).every(s => [offList[9], offList[15]].includes(s)), true);
  row('the rest are stored unenriched, saying so', stored, [...rest].sort());
  row('  unenriched count', S1.unenriched, rest.length);
  row('  their structural misses are the largest', rest.map(structural).every(x => x >= structural(enrichedSet[24])), true);
  row('the channel block matches channel.check §5 for each type', [...new Set(R1.rows.map(r => `${types[r.ticker]}:[${kinds(r.channel.confidenceMissing).replace(/^earnings,/, '')}]`))].sort(),
      ['falling:[tilt,verdict]', 'turn:[verdict]', 'twoTouch:[touches,tilt,verdict]', 'void:[void,verdict]']);
}

console.log('\n§6  THE RECORD AND THE STAMP');
{
  const put = env1.ops.puts.find(p => p.k === `chanscan:${TODAY}`);
  row('written under chanscan:{PT date}', put != null, true);
  row('  TTL covers a long weekend (5 days)', put?.ttl, 432000);
  row('stamp written: a complete scan', env1.store.get('chanscansweep:last'), TODAY);
  row('the stamp is outside the chanscan: prefix', 'chanscansweep:last'.startsWith('chanscan:'), false);
  const stored = JSON.parse(env1.store.get(`chanscan:${TODAY}`));
  row('stored = returned, rows and stats', JSON.stringify(stored.rows) === JSON.stringify(R1.rows) && stored.stats.scanned === CAP, true);
  row('stats carry asOf, ranAt and _instr', `${stored.stats.asOf}/${typeof stored.stats.ranAt}/${stored.stats._instr?.phase}`, `${TODAY}/string/complete`);
  console.log(`     _instr: ext ${stored.stats._instr.extFetches} · bindings ${stored.stats._instr.bindingOps} (the KV stub is not wrapped) · stub calls ${EXT1}`);
  const pages1 = S1.universe.pages.length;               // W1.screenerCalls is reset by §1's re-install
  row('  pages = ceil(screener total / 250)', pages1, Math.ceil(S1.universe.screenerTotal / 250));
  row(`external calls = 3 counts + ${pages1} pages + ${CAP} charts + 2×25 enrichment`, EXT1, 3 + pages1 + CAP + 50);
  row('_instr extFetches agrees with the stub', stored.stats._instr.extFetches, EXT1);
  const { ranAt, finishedAt, wallMs } = stored.stats;
  console.log(`     wall: ranAt ${ranAt} · finishedAt ${finishedAt} · wallMs ${wallMs}`);
  row('wall time recorded: wallMs = finishedAt − ranAt, a whole number ≥ 0',
      Number.isInteger(wallMs) && wallMs >= 0 && Date.parse(finishedAt) - Date.parse(ranAt) === wallMs, true);

  // The Channels board's fields (2026-12-31), as STORED: the record is what the page reads.
  const kept = JSON.parse(env1.store.get(`chanscan:${TODAY}`)).rows.map(r => r.channel);
  const KEYS = ['series', 'evalX', 'near', 'checks', 'checksPassed', 'pctToFloor', 'pctToCeiling', 'distanceReason'];
  row('stored rows carry every new key', `${kept.filter(c => KEYS.every(k => k in c)).length}/${kept.length}`, `${kept.length}/${kept.length}`);
  row('  series is the 30-bar fit window, ending at asOf', kept.every(c => c.series.dates.length === 30 && c.series.closes.length === 30 && c.series.x.length === 30 && c.series.dates.at(-1) === c.asOf), true);
  row('  near is null on every kept row (none is mid)', kept.every(c => c.near === null), true);
  row('  at_edge and turned pass on every kept row', kept.every(c => c.checks[0].key === 'at_edge' && c.checks[0].pass && c.checks[4].key === 'turned' && c.checks[4].pass), true);
  row('  earnings_ok follows the re-grade: no earnings veto, no failure', kept.every(c => c.checks[3].pass === !c.vetoes.some(v => v.kind === 'earnings')), true);
  row('    and both answers occur', [...new Set(kept.map(c => c.checks[3].pass))].sort(), [false, true]);
  row('  both distances and rrMid are numbers, or rrReason says why', kept.every(c => Number.isFinite(c.pctToFloor) && Number.isFinite(c.pctToCeiling) && (Number.isFinite(c.plan.rrMid) || !!c.plan.rrReason)), true);
  const size = x => Buffer.byteLength(JSON.stringify(x)), old = kept.map(c => { const o = { ...c }; for (const k of KEYS) delete o[k]; return o; });
  console.log(`     ${kept.length} kept rows: channel blocks ${size(old)} → ${size(kept)} bytes, added ${Math.round((size(kept) - size(old)) / kept.length)} per row`);

  /* The `ran:` line is the log half of the first-run evidence: one fresh run in its
     own KV, console.log captured for its length only. */
  install(W1);
  const lines = [], realLog = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  let R6;
  try { R6 = await scan(kv({ ...CRUMB, 'watchlist:tickers': WATCH })); } finally { console.log = realLog; }
  const ran = lines.find(l => l.startsWith(`[chanscan] ${TODAY} · ran:`)) || '';
  console.log(`     ${ran}`);
  const i6 = R6.stats._instr;
  row('ran line: universe / scanned / unscanned (capped) / turned / kept',
      ran.includes(`universe ${GOOD - WATCH.length} · scanned ${CAP} · unscanned 315 (capped) · turned 30 · kept 28 · complete true`), true);
  row('ran line: wall time and capCost from the record',
      ran.includes(`wall ${(R6.stats.wallMs / 1000).toFixed(1)}s`)
      && ran.includes(`capCost ${i6.capCost} (ext ${i6.extFetches} · bind ${i6.bindingOps} · invocation ${i6.invocationCapCost})`), true);
}

console.log('\n§7  DEDUP: a second run the same day');
{
  ext = 0;
  const again = await scan(env1);
  row('returns nothing, fetches nothing', `${again}/${ext}`, 'null/0');
  row('  read only the stamp', env1.ops.gets.slice(-1), ['chanscansweep:last']);
}

console.log('\n§8  CONSECUTIVE FAILURES STOP THE SCAN');
{
  const names = Array.from({ length: 40 }, (_, i) => nm(i));
  const w = { rows: universe(40).rows, failCharts: new Set(names.slice(3, 11)) };   // positions 3..10 of the scan
  install(w);
  const env = kv({ ...CRUMB, 'watchlist:tickers': [nm(39)] });
  const r = await scan(env);
  console.log(`     reason: ${r.reason}`);
  row('complete false, published', `${r.complete}/${env.store.has(`chanscan:${TODAY}`)}`, 'false/true');
  row('stoppedAt: the 8th failure in a row', `${r.stoppedAt?.index}/${r.stoppedAt?.ticker}`, `10/${names[10]}`);
  row('how far it got: the chunk holding the stop completes', r.stats.scanned, 12);
  row('failures by reason', r.stats.fetchFailures, { 'http-404': 8 });
  row('not stamped', env.store.has('chanscansweep:last'), false);
  ext = 0;
  install({ ...w, failCharts: new Set() });
  const retry = await scan(env);
  row('the next firing retries, and completes', `${ext > 0}/${retry.complete}/${env.store.get('chanscansweep:last')}`, `true/true/${TODAY}`);
}

console.log('\n§9  A ZERO-TURN DAY, AND A MISSING WATCHLIST');
{
  install({ rows: universe(30).rows });
  const env = kv({ ...CRUMB, 'watchlist:tickers': [nm(0)] });
  const r = await scan(env);
  row('rows: [] , complete, stamped', `${JSON.stringify(r.rows)}/${r.complete}/${env.store.get('chanscansweep:last')}`, `[]/true/${TODAY}`);
  row('  stats still say what ran', `${r.stats.scanned}/${r.stats.states.mid}/${r.stats.turned}`, '29/29/0');
  row('  not capped', r.capped, false);
  const env2 = kv({ ...CRUMB });
  const x = await scan(env2);
  console.log(`     refusal: ${x.reason.slice(0, 90)}…`);
  row('no watchlist: rows null, complete false, unstamped', `${x.rows}/${x.complete}/${env2.store.has('chanscansweep:last')}`, 'null/false/false');
}

console.log('\n§10 GET /api/channel/scan: KV only, walk-back under its own date');
{
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());
  const shift = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
  const get = async env => (await W.default.fetch(new Request('https://w.dev/api/channel/scan',
    { headers: { Origin: 'http://localhost:8123' } }), env, { waitUntil() {} })).json();
  const recAt = d => ({ schema: 1, ptDate: d, complete: true, capped: false, rows: [], stats: { scanned: 3 } });
  ext = 0;
  let b = await get(kv({ [`chanscan:${today}`]: recAt(today) }));
  row("today's record", `${b.ok}/${b.ptDate}`, `true/${today}`);
  b = await get(kv({ [`chanscan:${shift(today, -3)}`]: recAt(shift(today, -3)) }));
  row('3 days back: served under its own date', `${b.ok}/${b.ptDate}/${b.requestedPt}`, `true/${shift(today, -3)}/${today}`);
  b = await get(kv({ [`chanscan:${shift(today, -1)}`]: { ...recAt(shift(today, -1)), schema: 99 }, [`chanscan:${shift(today, -2)}`]: recAt(shift(today, -2)) }));
  row('a schema mismatch reads as absent, the walk continues', b.ptDate, shift(today, -2));
  /* THE LONG WEEKEND, on a fixed clock: Tuesday 2027-01-19 10:00 PT, the morning after
     MLK Day (2027-01-18, in NYSE_HOLIDAY_TABLE), before that day's 2pm scan. Friday
     2027-01-15 is 4 calendar days back. The handler reads its clock from `new Date()`,
     so Date is swapped for the length of these two reads only. */
  const RealDate = Date, FIXED = Date.parse('2027-01-19T10:00:00-08:00');
  class FixedDate extends RealDate { constructor(...a) { super(...(a.length ? a : [FIXED])); } static now() { return FIXED; } }
  globalThis.Date = FixedDate;
  let tue, fiveBack;
  try {
    tue = await get(kv({ 'chanscan:2027-01-15': recAt('2027-01-15') }));
    fiveBack = await get(kv({ 'chanscan:2027-01-14': recAt('2027-01-14') }));
  } finally { globalThis.Date = RealDate; }
  row('Tuesday after a Monday holiday: Friday served under its own date', `${tue.ok}/${tue.ptDate}/${tue.requestedPt}`, 'true/2027-01-15/2027-01-19');
  row('5 days back: ok false, with a reason', `${fiveBack.ok}/${/no chanscan record for 2027-01-19 or the 4 calendar days/.test(fiveBack.reason)}`, 'false/true');
  const src = fs.readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const ttlDays = Number(src.match(/const CHANSCAN_TTL\s*=\s*(\d+)\s*\*\s*86400;/)?.[1]);
  const walkDays = Number(src.match(/const CHANSCAN_SERVE_WALKBACK_DAYS\s*=\s*(\d+);/)?.[1]);
  row('  from source: walk-back days / TTL days', `${walkDays}/${ttlDays}`, '4/5');
  row('  the TTL outlives the walk-back, so Friday is still stored on Tuesday', ttlDays > walkDays, true);
  b = await get(kv({ [`chanscan:${today}`]: { ...recAt(today), rows: [] } }));
  row('an empty day serves rows: []', JSON.stringify(b.rows), '[]');
  row('the endpoint made no outbound fetch', ext, 0);
}

console.log('\n§11 DISPATCH: the 2:00pm PT settled-bar window');
{
  const src = fs.readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  let same = 0, n = 0;
  for (let h = 0; h < 24; h++) for (const m of [0, 15, 30, 45]) { n++; if (W.chanScanDueAt(h, m) === (h === 14 && m < 30)) same++; }
  row('chanScanDueAt equals the 2:00pm branch window on every quarter-hour', `${same}/${n}`, '96/96');
  row('the branch still tests exactly that window', src.includes('} else if (h === 14 && m < 30) {'), true);
  const sched = src.slice(src.indexOf('async scheduled(event, env, ctx)'));
  row('scheduled() dispatches channel-scan behind chanScanDueAt, with the clock',
      /if \(chanScanDue\) dispatchJob\(ctx, 'channel-scan', \(\) => collectChannelScan\(env, \{ nowMs: event\.scheduledTime, todayPt: iso \}\)\)/.test(sched), true);
  row('the [cron] line names it', sched.includes("(chanScanDue ? ' + channel-scan' : '')"), true);
  row('the cron expression is unchanged', /crons = \["\*\/15 12-22 \* \* \*"\]/.test(fs.readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8')), true);
  const utc = s => new Date(Date.parse(s)).getUTCHours();
  row('14:00 and 14:15 PT inside 12-22 UTC, PDT and PST', [utc('2026-09-02T14:15:00-07:00'), utc('2027-01-06T14:15:00-08:00')], [21, 22]);
  row('no AI call on the path', /workerClaude|anthropic/i.test(src.slice(src.indexOf('CHANNEL SCAN — confirmed'), src.indexOf('export { collectChannelScan'))), false);
}

console.log('\n§12 THE MANUAL RUN: POST /api/admin/channel-scan');
{
  /* The route reads its clock from Date.now(), so Date is swapped per request. The
     token is a fixture string; the check never prints it. */
  const TOKEN = 'fixture-admin-token';
  const RealDate = Date;
  const at = async (iso, env, auth) => {
    const FIXED = Date.parse(iso);
    class FixedDate extends RealDate { constructor(...a) { super(...(a.length ? a : [FIXED])); } static now() { return FIXED; } }
    globalThis.Date = FixedDate;
    try {
      const headers = { Origin: 'http://localhost:8123', ...(auth === undefined ? {} : { Authorization: auth }) };
      const r = await W.default.fetch(new Request('https://w.dev/api/admin/channel-scan', { method: 'POST', headers }), env, { waitUntil() {} });
      return { status: r.status, body: await r.json() };
    } finally { globalThis.Date = RealDate; }
  };
  const mkEnv = () => kv({ ...CRUMB, 'watchlist:tickers': WATCH, 'admin:token': TOKEN });
  const chanPuts = env => env.ops.puts.filter(p => p.k.startsWith('chanscan')).map(p => p.k);
  install(W1);

  // Tokens: missing, wrong. Nothing fetched, nothing written.
  let env = mkEnv(); ext = 0;
  let r = await at('2026-12-19T10:00:00-08:00', env, undefined);
  row('no token: 401, nothing fetched or written', `${r.status}/${ext}/${chanPuts(env).length}`, '401/0/0');
  r = await at('2026-12-19T10:00:00-08:00', env, 'Bearer not-the-token');
  row('wrong token: 401, nothing fetched or written', `${r.status}/${ext}/${chanPuts(env).length}`, '401/0/0');
  r = await at('2026-12-19T10:00:00-08:00', kv({ ...CRUMB, 'watchlist:tickers': WATCH }), `Bearer ${TOKEN}`);
  row('no admin:token in KV: 401', r.status, 401);

  /* A trading day before the settled-bar window opens at 2:00pm PT: Thursday
     2026-12-17. 1:30pm PT is AFTER the 4:00pm ET close, the gap the old cut left. */
  const refusedAt = async (iso, label) => {
    const e = mkEnv(); ext = 0;
    const x = await at(iso, e, `Bearer ${TOKEN}`);
    row(`${label}: 409, refused, with a reason`, `${x.status}/${x.body.refused}/${/before the settled-bar window opens at 14:00 PT/.test(x.body.reason)}`, '409/true/true');
    row(`  nothing fetched, written or stamped`, `${ext}/${chanPuts(e).length}/${e.store.has('chanscansweep:last')}`, '0/0/false');
    return x;
  };
  r = await refusedAt('2026-12-17T13:30:00-08:00', 'trading day 1:30pm PT (after the ET close)');
  console.log(`     ${r.body.reason}`);
  await refusedAt('2026-12-17T09:00:00-08:00', 'trading day 9:00am PT');
  r = await at('2026-12-17T13:59:00-08:00', mkEnv(), `Bearer ${TOKEN}`);
  row('  13:59 PT still refused', r.status, 409);
  env = mkEnv();
  r = await at('2026-12-17T14:00:00-08:00', env, `Bearer ${TOKEN}`);
  row('trading day 2:00pm PT: runs, writes that PT date', `${r.status}/${r.body.deduped}/${r.body.key}/${env.store.has('chanscan:2026-12-17')}`, '200/false/chanscan:2026-12-17/true');
  r = await at('2026-12-17T21:30:00-08:00', mkEnv(), `Bearer ${TOKEN}`);
  row('  21:30 PT Thu: judged on the PT date, after the window, runs', `${r.status}/${r.body.ptDate}`, '200/2026-12-17');
  r = await at('2026-12-25T10:00:00-08:00', mkEnv(), `Bearer ${TOKEN}`);
  row('NYSE holiday (Christmas) 10:00 PT: runs, unchanged', `${r.status}/${r.body.tradingDay}/${r.body.key}`, '200/false/chanscan:2026-12-25');

  // One definition of the window, read by both the dispatch and the cutoff.
  {
    const src = fs.readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
    const grab = name => src.slice(src.indexOf(`function ${name}(`), src.indexOf('\n}\n', src.indexOf(`function ${name}(`)));
    const start = Number(src.match(/const CHANSCAN_WINDOW_START_MIN\s*=\s*(\d+)\s*\*\s*60;/)?.[1]);
    row('window start from source, in PT hours', start, 14);
    row('chanScanDueAt and chanScanManualGate both read CHANSCAN_WINDOW_START_MIN',
        `${grab('chanScanDueAt').includes('CHANSCAN_WINDOW_START_MIN')}/${grab('chanScanManualGate').includes('CHANSCAN_WINDOW_START_MIN')}`, 'true/true');
    row('  and neither repeats the literal hour', /h === 14|14 \* 60|16 \* 60/.test(grab('chanScanDueAt') + grab('chanScanManualGate')), false);
    let agree = 0, n = 0;
    for (let mins = 0; mins < 24 * 60; mins += 15) {
      n++;
      const iso = `2026-12-17T${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}:00-08:00`;
      const allowed = W.chanScanManualGate(Date.parse(iso)).ok;
      if (allowed === (mins >= start * 60)) agree++;
    }
    row('trading day: the gate allows from the window start on every quarter-hour', `${agree}/${n}`, '96/96');
  }

  // A weekend run: Saturday 2026-12-19, 10:00 PT.
  env = mkEnv(); ext = 0;
  r = await at('2026-12-19T10:00:00-08:00', env, `Bearer ${TOKEN}`);
  const satRec = JSON.parse(env.store.get('chanscan:2026-12-19') || 'null');
  console.log(`     Saturday: status ${r.status} · key ${r.body.key} · complete ${r.body.complete} · rowCount ${r.body.rowCount} · ext ${ext}`);
  row('weekend: 200, complete, writes chanscan:{Saturday}', `${r.status}/${r.body.complete}/${satRec?.ptDate}`, '200/true/2026-12-19');
  row('  stamps Saturday', env.store.get('chanscansweep:last'), '2026-12-19');
  row('  response: stats and the row count, not the rows', `${'rows' in r.body}/${r.body.rowCount}/${r.body.stats?.scanned}`, `false/${satRec?.rows?.length}/${CAP}`);
  row('  its asOf is the ET date of the run', satRec?.stats?.asOf, '2026-12-19');
  row('  its bars end at the last completed session (the fixture\'s last bar)', [...new Set(satRec.rows.map(x => x.channel.asOf))], ['2026-12-15']);

  // A second manual run the same day.
  ext = 0;
  r = await at('2026-12-19T11:00:00-08:00', env, `Bearer ${TOKEN}`);
  row('second run Saturday: deduped, says so, nothing fetched', `${r.status}/${r.body.deduped}/${/already stamped for 2026-12-19/.test(r.body.reason)}/${ext}`, '200/true/true/0');
  // Sunday is a new PT date: it runs.
  r = await at('2026-12-20T10:00:00-08:00', env, `Bearer ${TOKEN}`);
  row('Sunday after Saturday: runs, not deduped', `${r.body.deduped}/${r.body.key}`, 'false/chanscan:2026-12-20');

  // Monday 2:00pm PT, the scheduled path, in the same KV after the weekend runs.
  ext = 0;
  const mon = await W.collectChannelScan(env, { nowMs: Date.parse('2026-12-21T14:00:00-08:00'), todayPt: '2026-12-21' });
  row('Monday 14:00 PT scheduled run after weekend manual runs: NOT deduped', `${mon !== null}/${mon?.complete}/${ext > 0}`, 'true/true/true');
  row('  and stamps Monday', env.store.get('chanscansweep:last'), '2026-12-21');

  const src = fs.readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const route = src.slice(src.indexOf("if (sub === 'channel-scan'"), src.indexOf("return err('unknown admin route'"));
  row('route: the same bearer check as the other admin routes',
      route.includes("const adminToken = await env?.REC_LOG?.get('admin:token');") && route.includes('auth !== `Bearer ${adminToken}`'), true);
  row('  awaited, and deletes nothing', /return await handleAdminChannelScan\(env\)/.test(route) && !/\.delete\(/.test(route), true);
  row('the token is never logged or returned', /console\.[a-z]+\([^)]*adminToken/.test(route) || /JSON\.stringify\(\{[^}]*adminToken/.test(route), false);
}
console.log('\n§13 BARFIX IN THE SCAN: 3 of 11 names carry the 2026-12-22 empty entry, a 4th whose hourly fetch is refused');
{
  /* Real files for the four: fixtures/barfix-{AAPL,AMZN,AVGO}-2026-12-23.1d.json served for
     generated names (the chart is keyed by the symbol in the URL, so the content is the real
     response under another name), and their real 1h responses. The rest are this file's
     synthetic 'range' charts with no empty entry. Clock 2026-12-23 14:00 PT. */
  const FX = n => JSON.parse(fs.readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
  const G = 12, { rows } = universe(G), watch = [nm(0)];
  const off = Array.from({ length: G }, (_, i) => nm(i)).filter(s => !watch.includes(s));
  const map = { [off[2]]: 'AAPL', [off[5]]: 'AMZN', [off[8]]: 'AVGO', [off[9]]: 'AAPL' };
  const refused = off[9];
  const W13 = { rows, types: {} };
  install(W13);
  const base = respond, hourlyAsked = [];
  respond = (url, init) => {
    const s = url.match(/\/chart\/([A-Za-z.]+)/)?.[1];
    if (url.includes('/v8/finance/chart/') && url.includes('interval=1h')) {
      hourlyAsked.push(s);
      if (s === refused) return new Response('{}', { status: 429 });
      return map[s] ? Response.json(FX(`barfix-${map[s]}-2026-12-23.1h.json`)) : new Response('{}', { status: 404 });
    }
    if (url.includes('/v8/finance/chart/') && map[s]) return Response.json(FX(`barfix-${map[s]}-2026-12-23.1d.json`));
    return base(url, init);
  };
  const env = kv({ ...CRUMB, 'watchlist:tickers': watch });
  ext = 0; fetched.length = 0;
  const R = await W.collectChannelScan(env, { nowMs: Date.parse('2026-12-23T14:00:00-08:00'), todayPt: '2026-12-23' });
  const st = R.stats, E = Math.min(st.turned, 25), pages = W13.screenerCalls.length - 3;
  const want = 3 + pages + st.scanned + 2 * E + 4;
  console.log(`     scanned ${st.scanned} · turned ${st.turned} · repaired ${st.repaired} · repairFailed ${st.repairFailed} · hourly asked ${hourlyAsked.join(',')}`);
  console.log(`     ext ${ext} = 3 counts + ${pages} pages + ${st.scanned} charts + 2×${E} enrichment + 4 hourly = ${want} · _instr.extFetches ${st._instr?.extFetches}`);
  row('11 names scanned', st.scanned, 11);
  row('stats.repaired: the three real 12-23 series', st.repaired, 3);
  row('stats.repairFailed: the 429', st.repairFailed, 1);
  row('one hourly fetch per name with an empty entry, none for the other 7', JSON.stringify([...hourlyAsked].sort()), JSON.stringify([off[2], off[5], off[8], off[9]].sort()));
  row('external calls = the derivation, 3 + pages + S + 2E + R', ext, want);
  row('  _instr.extFetches agrees', st._instr?.extFetches, ext);
  row('  the scan completes', R.complete, true);
  /* No row is kept here (turned 0), so no shipped repairedBars can be read: the hourly close
     on the scan path rests on the source line below and plan.check §31 (no previous close →
     the hourly close). */
  const src = fs.readFileSync(new URL('./worker.js', import.meta.url), 'utf8');
  const blk = src.slice(src.indexOf("'chanscan:charts');"), src.indexOf("'chanscan:barfix');"));
  row('source: the scan\'s barfixForChart call passes no prevClose', /barfixForChart\(r\.ticker, result, want, \{ clock: \{ todayEt: etDate, etHour \} \}\)/.test(blk) && !/prevClose/.test(blk), true);
  row('§1–§6 world (no empty entry): zero hourly fetches', fetchedMain.filter(u => u.includes('interval=1h')).length, 0);
}

console.log(`\n§14 THE CAP FROM THE WORKER (${CAP}): below it, at it, one past it`);
{
  /* Each world: G good names, 5 on the watchlist, so G − 5 off-watchlist. 760 is the
     off-watchlist universe Amber reported for 2026-12-19; CAP and CAP + 1 are the edge. */
  for (const [off, label] of [[760, 'U = 760, below the cap'], [CAP, 'U = CAP, exactly at it'], [CAP + 1, 'U = CAP + 1, one past it']]) {
    const G = off + WATCH.length, { rows } = universe(G);
    const offN = Array.from({ length: G }, (_, i) => nm(i)).filter(s => !WATCH.includes(s));
    install({ rows, types: {} });
    fetched.length = 0;
    const r = await scan(kv({ ...CRUMB, 'watchlist:tickers': WATCH }));
    const got = fetched.filter(u => u.includes('/v8/finance/chart/')).map(u => u.match(/chart\/([A-Za-z.]+)/)[1]);
    const over = off > CAP;
    console.log(`     ${label}: universe ${r.stats.universeSize} · scanned ${r.stats.scanned} · unscanned ${r.stats.unscanned} · capped ${r.capped} · complete ${r.complete}`);
    row(`${label}: universe / scanned / unscanned`, `${r.stats.universeSize}/${r.stats.scanned}/${r.stats.unscanned}`,
        `${off}/${Math.min(off, CAP)}/${Math.max(0, off - CAP)}`);
    row(`  capped`, r.capped, over);
    row(`  every chart fetched is the first ${Math.min(off, CAP)} off-watchlist, in market-cap order`, got.join() === offN.slice(0, CAP).join(), true);
    row(`  no watchlist name fetched; complete`, `${got.filter(s => WATCH.includes(s)).length}/${r.complete}`, '0/true');
  }
}

globalThis.fetch = realFetch;
process.exit(reportVerdict({ label: 'channel scan', comparisons: t.comparisons, failures: t.failures, minComparisons: 153 }));
