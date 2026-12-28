/* `sweepUniverse()` — the sweeps' only source of tickers.
 *
 * WHY THIS HAS ITS OWN SCRIPT. Dropping the `DEFAULT_WATCHLIST` union made
 * `watchlist:tickers` the single source of truth, which removed a divergence and
 * created a failure mode: with no fallback, an absent or unusable key yields ZERO
 * names. A sweep that writes zero keys is indistinguishable from a cron that never
 * fired — the signature that already cost this codebase weeks (CLAUDE.md rule #7)
 * — and the IV and move sweeps stamp a dedup key on the way out, so a silent zero
 * would persist for the whole day.
 *
 * The contract this proves:
 *   · a usable list comes back cleaned, deduped, uppercased and capped
 *   · EVERY unusable shape returns `null`, never `[]`, so callers can refuse
 *   · every refusal logs at ERROR carrying the EMPTY-UNIVERSE marker
 *   · a KV throw is a refusal, not a crash
 */
import fs from 'fs';
import { tally, record, reportVerdict } from './check-harness.mjs';

const src = fs.readFileSync('worker.js', 'utf8');
function grab(name) {
  let i = src.indexOf(`function ${name}(`);
  if (i < 0) throw new Error('missing ' + name);
  if (src.slice(i - 6, i) === 'async ') i -= 6;
  let p = src.indexOf('(', i), depth = 0, j = p;
  do { if (src[j] === '(') depth++; else if (src[j] === ')') depth--; j++; } while (depth > 0);
  let d = 0, k = src.indexOf('{', j);
  do { if (src[k] === '{') d++; else if (src[k] === '}') d--; k++; } while (d > 0);
  return src.slice(i, k);
}
const m = src.match(/^const REC_SYMBOL_RE\s*=\s*([^;\n]+);/m);
if (!m) throw new Error('missing const REC_SYMBOL_RE');

const M = new Function(`const REC_SYMBOL_RE = ${m[1]};\n${grab('sweepUniverse')}\nreturn { sweepUniverse };`)();

const T = tally();
function row(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  record(T, ok);
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label.padEnd(52)} got ${String(JSON.stringify(got)).slice(0, 34).padEnd(36)} want ${String(JSON.stringify(want)).slice(0, 30)}`);
}

/** A fake env whose KV returns `val`, or throws when `val` is the THROW sentinel. */
const THROW = Symbol('throw');
const envWith = val => ({
  REC_LOG: { get: async () => { if (val === THROW) throw new Error('KV exploded'); return val; } },
});

// Capture console so the refusal log can be asserted rather than assumed.
let errs = [], warns = [];
const realErr = console.error, realWarn = console.warn;
console.error = (...a) => errs.push(a.join(' '));
console.warn  = (...a) => warns.push(a.join(' '));
const runWith = async (val, cap = 60) => { errs = []; warns = []; return M.sweepUniverse(envWith(val), 'testjob', cap); };

console.log('\n══ 1. A usable list comes back cleaned ══');
row('plain list', await runWith(['AAPL', 'NVDA']), ['AAPL', 'NVDA']);
row('lowercased is normalised', await runWith(['aapl', 'nvda']), ['AAPL', 'NVDA']);
row('whitespace trimmed', await runWith([' AAPL ', 'NVDA']), ['AAPL', 'NVDA']);
row('duplicates collapsed', await runWith(['AAPL', 'aapl', 'AAPL']), ['AAPL']);
row('dotted/hyphenated share classes kept', await runWith(['BRK.B', 'BRK-B']), ['BRK.B', 'BRK-B']);
row('cap applied', await runWith(['A', 'B', 'C', 'D'], 2), ['A', 'B']);

console.log('\n══ 2. Junk entries are dropped, and the drop is reported ══');
{
  const got = await runWith(['AAPL', '/BTC', 'NVDA']);
  row('invalid shape dropped', got, ['AAPL', 'NVDA']);
  row('  and a warning names the count', warns.some(w => w.includes('dropped 1 watchlist entry')), true);
  row('  but it is NOT an error — the sweep still runs', errs.length, 0);
}

console.log('\n══ 3. EVERY unusable shape returns null, never [] ══');
console.log('   `[]` would let a caller run a zero-name sweep and stamp its dedup key.\n');
for (const [label, val] of [
  ['key absent (null)',        null],
  ['key absent (undefined)',   undefined],
  ['empty array',              []],
  ['object, not an array',     { AAPL: 1 }],
  ['string, not an array',     'AAPL,NVDA'],
  ['number',                   42],
  ['all entries invalid',      ['/BTC', '', '###']],
  ['KV read throws',           THROW],
]) {
  const got = await runWith(val);
  row(label, got, null);
  row(`  logs EMPTY-UNIVERSE at error`, errs.some(e => e.includes('!! EMPTY-UNIVERSE !!')), true);
  row(`  names the job`, errs.some(e => e.includes('testjob')), true);
}

console.log('\n══ 4. The refusal explains itself distinguishably ══');
console.log('   Four different causes must not produce one indistinguishable message.\n');
const reasons = {};
for (const [label, val] of [
  ['absent', null], ['empty', []], ['wrong type', { a: 1 }], ['throws', THROW],
]) {
  await runWith(val);
  reasons[label] = errs[0] || '';
  console.log(`   ${label.padEnd(12)} ${(errs[0] || '').slice(60, 175)}`);
}
row('four distinct reason strings', new Set(Object.values(reasons)).size, 4);
row('refusal states no dedup key was stamped',
  Object.values(reasons).every(r => r.includes('No dedup key has been stamped')), true);

console.log('\n══ 5. A missing binding is a refusal, not a crash ══');
row('env with no REC_LOG', await M.sweepUniverse({}, 'testjob', 60), null);
row('env undefined',       await M.sweepUniverse(undefined, 'testjob', 60), null);

/* ══════════════════════════════════════════════════════════════════════════════
   PART TWO — the OTHER end of the same single source of truth.

   `sweepUniverse` protects the sweeps from a bad `watchlist:tickers`. This
   protects `watchlist:tickers` from a bad browser. They belong in one script
   because the deletion of DEFAULT_WATCHLIST created both risks at once: with no
   fallback, a clobbered key is no longer bounded by anything.

   TWO BROWSER BUGS, both of which wrote a browser's list over the server's:
     · 2026-08: a fresh profile pushed DEFAULT_WL on load.
     · 2026-12-28 (SMR): a profile with an OLD list skipped the server read
       ("local populated -> use it") and loadWatchlistBatch()'s passive 'sync'
       pushed that list back on every load, so SMR, removed twice through
       decision_dash, kept returning. This section used to assert that old
       behaviour as correct ("populated profile, passive sync -> pushed").

   The rules now: the server list is read first on every load and replaces the
   local copy; a load never saves; an edit reads the server at click time and saves
   that list ± one name; a failed read saves nothing; seed only on a successful empty
   read. Extracted from dashboard.html by source, for the same reason the Worker
   functions are: it is the shipped code or it proves nothing.
   ═══════════════════════════════════════════════════════════════════════════ */
const dash = fs.readFileSync('dashboard.html', 'utf8');
function dashBlock(from, to) {
  const a = dash.indexOf(from), b = dash.indexOf(to, a + 1);
  if (a < 0 || b < 0) throw new Error(`dashboard.html marker missing: ${a < 0 ? from : to}`);
  return dash.slice(a, b);
}
const WL_STORAGE_SRC = dashBlock('/* ─── Watchlist storage ─── */', '/* ─── Watchlist data ─── */');
const WL_BATCH_SRC   = dashBlock('async function loadWatchlistBatch()', '/* ─── Watchlist render ─── */');
const WL_EDIT_SRC    = dashBlock('/* ─── Add/remove tickers ─── */', '/* ─── Tab switching');
const DEFAULT_WL_SRC = dash.match(/^const DEFAULT_WL = (\[[^\]]*\]);/m);
if (!DEFAULT_WL_SRC) throw new Error('missing DEFAULT_WL');
const DEFAULT_WL = JSON.parse(DEFAULT_WL_SRC[1].replace(/'/g, '"'));

/** A stub browser + Worker. The Worker half mirrors handleWatchlistList (tickers:null
 *  for nothing saved AND for its own KV failure, told apart by `reason`) and
 *  handleWatchlistSave (replace, return {ok, count, previousCount}). */
function wlWorld({ local, server, read = 'ok', countSkew = 0 }) {
  const store = {};
  if (local !== undefined) store.trading_dash_watchlist = JSON.stringify(local);
  const W = { list: (server || []).slice(), read, saves: [], gets: 0, rendered: null, status: '' };
  const apiFetch = async (path, opts = {}) => {
    if (path === '/watchlist') {
      W.gets++;
      if (W.read === 'throw') throw new Error('network down');
      if (W.read === 'kv') return { tickers: null, count: 0, reason: 'KV read failed — stub' };
      return { tickers: W.list.length ? W.list.slice() : null, count: W.list.length,
        reason: W.list.length ? null : 'no watchlist saved yet' };
    }
    if (path === '/watchlist/save') {
      const t = JSON.parse(opts.body).tickers;
      const prev = W.list.length;
      W.list = t.slice();
      return { ok: true, count: t.length + countSkew, previousCount: prev };
    }
    if (path.startsWith('/watchlist/batch')) return { stocks: {} };
    throw new Error('unexpected ' + path);
  };
  const els = {};   // one element per id: the batch writes the button and the status line separately
  const el = id => (els[id] ||= { textContent: '', innerHTML: '', disabled: false, style: {} });
  const ctx = {
    WL_KEY: 'trading_dash_watchlist', DEFAULT_WL, apiFetch,
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = v; } },
    document: { getElementById: el },
    setTimeout: () => 0, clearTimeout: () => {},
    console: { log() {}, warn() {}, error() {} },
    setBadge() {}, loadWatchlistAuction() {}, updateSwingHeader() {},
  };
  const body = `
    var wlLoading = false, wlData = {}, auctionData = {}, analysisRefreshTimer = null, expandedTicker = null;
    var wlSwing = { threshold: null, bars: null };
    function renderWatchlist() { __W.rendered = getWatchlist(); }
    ${WL_STORAGE_SRC}
    const __save = syncWatchlistToServer;
    syncWatchlistToServer = function (t, reason) { __W.saves.push({ reason, n: t.length, t: t.slice() }); return __save(t, reason); };
    ${WL_BATCH_SRC}
    ${WL_EDIT_SRC}
    return { initWatchlist, loadWatchlistBatch, addTicker, removeTicker, syncWatchlistToServer: __save,
      stored: () => JSON.parse(localStorage.getItem(WL_KEY)), status: () => document.getElementById('wl-status').textContent };`;
  const fn = new Function(...Object.keys(ctx), '__W', body);
  W.api = fn(...Object.values(ctx), W);
  W.load = async () => { await W.api.initWatchlist(); await W.api.loadWatchlistBatch(); };
  return W;
}

console.log('\n══ 6. BOOTSTRAP: the server list wins on every load, and a load never saves ══');
const POP = ['AAPL', 'NVDA', 'MRVL', 'DELL'];

console.log('\n   local holds SMR, server does not (THE 2026-12-28 BUG CASE):');
{
  const W = wlWorld({ local: [...POP, 'SMR'], server: POP });
  await W.load();
  row('rendered the server list', W.rendered, POP);
  row('localStorage replaced with it', W.api.stored(), POP);
  row('*** saved NOTHING — SMR not pushed back ***', W.saves.length, 0);
  row('server list unchanged', W.list, POP);
}
console.log('\n   server holds a name the local copy lacks:');
{
  const W = wlWorld({ local: ['AAPL', 'NVDA'], server: POP });
  await W.load();
  row('rendered the server list', W.rendered, POP);
  row('saved nothing — MRVL/DELL not dropped', W.saves.length, 0);
}
console.log('\n   local EMPTY, server populated -> adopt, save nothing:');
{
  const W = wlWorld({ local: undefined, server: POP });
  await W.load();
  row('adopted into localStorage', W.api.stored(), POP);
  row('*** saved NOTHING — defaults did not clobber ***', W.saves.length, 0);
}
console.log('\n   an empty-array localStorage counts as empty:');
{
  const W = wlWorld({ local: [], server: POP });
  await W.load();
  row('adopted', W.api.stored(), POP);
  row('saved nothing', W.saves.length, 0);
}
console.log('\n   server empty AND read succeeded -> seed once (nothing to destroy):');
{
  const W = wlWorld({ local: undefined, server: [] });
  await W.load(); await W.api.loadWatchlistBatch();
  row('saves', W.saves.map(s => `${s.reason}:${s.n}`), [`seed:${DEFAULT_WL.length}`]);
  row('one server read across two loads', W.gets, 1);
}
console.log('\n   server read FAILED on load -> render the local copy, labelled, save nothing:');
{
  const W = wlWorld({ local: ['AAPL', 'SMR'], server: POP, read: 'throw' });
  await W.load();
  row('rendered the local copy', W.rendered, ['AAPL', 'SMR']);
  row('labelled possibly out of date', /possibly out of date/.test(W.api.status()), true);
  row('*** saved NOTHING on a failed read ***', W.saves.length, 0);
  row('server untouched', W.list, POP);
}
console.log('\n   HTTP 200 {tickers:null, reason:"KV read failed"} is a failed read, NOT an empty server:');
{
  const W = wlWorld({ local: undefined, server: POP, read: 'kv' });
  await W.load();
  row('*** did NOT seed the defaults ***', W.saves.length, 0);
  row('did not persist anything', W.api.stored(), null);
}

console.log('\n══ 7. EDITS read the server at click time; nothing else saves ══');
row('loadWatchlistBatch() source calls no save', /syncWatchlistToServer\s*\(/.test(WL_BATCH_SRC), false);
row("a 'sync' reason is refused", await (async () => {
  const W = wlWorld({ local: POP, server: POP });
  try { await W.api.syncWatchlistToServer(POP, 'sync'); return 'sent'; } catch (e) { return /refused/.test(e.message) ? 'refused' : e.message; }
})(), 'refused');
{
  const W = wlWorld({ local: [...POP, 'SMR'], server: [...POP, 'SMR'] });
  await W.load();
  W.list = ['AAPL', 'NVDA', 'KO'];               // changed elsewhere since load
  await W.api.addTicker('msft');
  row('add after a change elsewhere saves server + 1', W.saves.map(s => s.t), [['AAPL', 'NVDA', 'KO', 'MSFT']]);
  row('  …labelled edit', W.saves.map(s => s.reason), ['edit']);
}
{
  const W = wlWorld({ local: [...POP, 'SMR'], server: [...POP, 'SMR'] });
  await W.load();
  W.list = ['AAPL', 'NVDA', 'KO'];
  await W.api.removeTicker('NVDA');
  row('remove after a change elsewhere saves server − 1', W.saves.map(s => s.t), [['AAPL', 'KO']]);
}
{
  const W = wlWorld({ local: POP, server: POP });
  await W.load();
  W.read = 'throw';
  const r = await W.api.addTicker('MSFT');
  row('edit with the read failing saves nothing', W.saves.length, 0);
  row('  …and says so', /NOT saved — could not read the server watchlist/.test(r.message), true);
}
{
  const W = wlWorld({ local: POP, server: POP, countSkew: 1 });
  await W.load();
  const r = await W.api.addTicker('MSFT');
  row('a count other than previousCount ± 1 is shown', r.mismatch === true && /was expected/.test(r.message), true);
}

/* ══════════════════════════════════════════════════════════════════════════════
   PART THREE — THE CALLERS. `sweepUniverse` returning null is only half the
   guard; the half that matters is that the sweeps REFUSE **without stamping their
   dedup key**. A sweep that logs the error and then stamps `ivsweep:last` anyway
   has deduped itself out for the rest of the day, which converts a loud failure
   back into a silent one.

   These run the SHIPPED functions against a stub KV. That is a real execution of
   the real source — but in Node with a fake binding, not in the deployed isolate.
   Production cannot be made to reproduce this without emptying the live watchlist
   and waiting for a cron, and the dashboard would reseed it in the meantime.
   ═══════════════════════════════════════════════════════════════════════════ */
console.log('\n══ 8. Both sweeps REFUSE on an empty universe, without stamping the dedup key ══');

/** A KV stub that records every write and holds no watchlist. */
function stubEnv({ watchlist = null } = {}) {
  const writes = [];
  return {
    writes,
    env: {
      REC_LOG: {
        get: async (k) => (k === 'watchlist:tickers' ? watchlist : null),
        put: async (k, v) => { writes.push(k); },
        list: async () => ({ keys: [], list_complete: true }),
        delete: async () => {},
      },
    },
  };
}

for (const [job, fnName, dedupKey] of [
  ['iv sweep',           'recordWatchlistIv', 'ivsweep:last'],
  ['move-series sweep',  'collectMoveSeries', 'movesweep:last'],
]) {
  const deps = [
    grab('sweepUniverse'),
    `const REC_SYMBOL_RE = ${m[1]};`,
    'const LONG_MAX_SYMBOLS = 60;',
    'const MOVES_SWEEP_KEY = "movesweep:last";',
    'const ptDate = () => "2026-08-10";',
    'const instrMark = () => null;',
    'const instrSince = () => ({ measured: false });',
    'const allSettledCounted = async (p) => Promise.allSettled(p);',
    'const ivSnapshot = async () => null;',
    'const recordIvSample = async () => null;',
    'const yahooSparkCloses = async () => new Map();',
    'const readMoveSeries = async () => null;',
    'const buildMoveSeries = () => ({ sessions: 0 });',
    'const movesKey = (s) => "moves:" + s;',
    'const lastSessionIso = () => "2026-08-10";',
    'const MOVES_RANGE = "3y";',
    'const MOVES_HORIZONS = [5,10,20,45,90,180,365];',
    'const MOVES_TTL = 604800;',
    grab(fnName),
  ].join('\n');
  const run = new Function('console', `${deps}\nreturn ${fnName};`)({ log() {}, warn() {}, error(...a) { errs.push(a.join(' ')); } });

  for (const [label, watchlist] of [['key absent', null], ['empty array', []]]) {
    errs = [];
    const { env, writes } = stubEnv({ watchlist });
    await run(env);
    row(`${job} · ${label} · refused`, errs.some(e => e.includes('!! EMPTY-UNIVERSE !!')), true);
    row(`${job} · ${label} · did NOT stamp ${dedupKey}`, writes.includes(dedupKey), false);
    row(`${job} · ${label} · wrote nothing at all`, writes.length, 0);
  }
}

console.error = realErr; console.warn = realWarn;
process.exitCode = reportVerdict({
  label: 'sweep-universe.check', comparisons: T.comparisons, failures: T.failures, minComparisons: 75,
});
