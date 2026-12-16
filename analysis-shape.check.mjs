/* The canonical `analysis:{TICKER}` record — one shape, two writers, and the
 * spend leak that the disagreement was funding.
 *
 * WHY THIS EXISTS. Two writers share this key and used to disagree about its
 * shape. The nightly pass (`ANALYSIS_SCHEMA`) wrote `recommendation` +
 * `drivers[]`; `POST /api/ai/synthesis` (`AI_SYNTHESIS_SCHEMA`) wrote `action` +
 * `factors{}` and no `recommendation` at all. Both directions were already broken
 * in production, and neither was cosmetic:
 *
 *   - `handleWatchlistBatch` gated on `cached.recommendation`, so a
 *     synthesis-written record read as UNANALYSED and the row queued a fresh
 *     Claude call. Opening a ticker page invalidated that name's watchlist row and
 *     bought a second analysis for a name already analysed — up to 30 per batch.
 *   - `renderSynthesis` in index.html read `factors{}`, so a nightly-written
 *     record painted four sentiment bars at `?? 50`. A missing measurement
 *     rendered as a measured neutral.
 *
 * Unified 2026-08-20. REQUIRED CORE `rating · confidence · recommendation ·
 * drivers[] · summary` from both writers; `factors{}` and `thesis` optional and
 * synthesis-only; `trend` / `pattern` / `action` dropped (zero readers, verified
 * by grep across worker.js, index.html and dashboard.html).
 *
 * Sections:
 *   1. `readAnalysisRecord` across every era that can be in KV right now.
 *   2. The `action` -> `recommendation` mapping is a RENAME, and `drivers` stays
 *      NULL on a legacy record rather than being manufactured from `factors`.
 *      Six factor notes are sitting right there and using them would put an
 *      unearned "these decided the call, in this order" claim on screen.
 *   3. THE SPEND LEAK, driven both ways: the OLD gate and the NEW gate over the
 *      same records, then the real `needsAnalysis` predicate LIFTED FROM SOURCE.
 *      Asserting the new gate alone would not show the leak was ever there.
 *   4. `legacy-quartet` must STILL regenerate. The fix loosens a gate, and a
 *      loosened gate that also swallows the pre-consolidation shape would put a
 *      rating badge on screen with an empty call beside it.
 *   5. `analysisRecordPayload` OMITS the optional half rather than nulling it,
 *      and never emits the three dropped fields.
 *   6. Both schemas agree on the core, at the source level.
 *   7. index.html no longer defaults a factor score to 50 anywhere.
 *   8. The plan on the wire (2026-12-16), driven through the REAL fetch handler
 *      with KV and Yahoo stubbed: the batch row's `plan` in all three states, the
 *      omitted-not-nulled fields, the per-request operation count at 15 symbols,
 *      and POST/DELETE of `analysis:` leaving `plan:` alone.
 */
import fs from 'fs';
import { tally, record, reportVerdict, populated } from './check-harness.mjs';

const src  = fs.readFileSync('worker.js', 'utf8');
const page = fs.readFileSync('index.html', 'utf8');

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
/* Brace-matching, not scan-to-semicolon: these schema objects are multi-line
   literals and a `[^;]+` grab truncates them — the `mood.check.mjs` lesson. */
function grabObjConst(name) {
  const key = `const ${name} = {`;
  const i = src.indexOf(key);
  if (i < 0) throw new Error('missing const ' + name);
  let d = 0, k = src.indexOf('{', i);
  do { if (src[k] === '{') d++; else if (src[k] === '}') d--; k++; } while (d > 0);
  return src.slice(i, k) + ';';
}

/* `readAnalysisRecord` validates `basisAfterStop` against this list (2026-12-15). */
const basisConst = (src.match(/const ANALYSIS_BASIS_AFTER_STOP = \[[^\]]*\];/) || [])[0];
if (!basisConst) throw new Error('missing const ANALYSIS_BASIS_AFTER_STOP');

const M = new Function([
  basisConst,
  grabObjConst('AI_FACTOR_SCHEMA'), grabObjConst('AI_SYNTHESIS_SCHEMA'),
  grabObjConst('ANALYSIS_SCHEMA'),
  grab('readAnalysisRecord'), grab('analysisPlanFields'), grab('analysisRecordPayload'),
  'return { readAnalysisRecord, analysisRecordPayload, AI_SYNTHESIS_SCHEMA, ANALYSIS_SCHEMA };',
].join('\n'))();

const t = tally();
const pad = (s, n) => String(s).padEnd(n);
const j = v => JSON.stringify(v);
function row(label, got, want, ok = Object.is(got, want)) {
  record(t, ok);
  console.log(`  ${pad(label, 46)} got ${pad(j(got), 22)} want ${pad(j(want), 22)} ${ok ? 'ok' : '<<< MISMATCH'}`);
}
const eq = (a, b) => j(a) === j(b);

/* RELATIVE TO NOW, NEVER AN ABSOLUTE DATE — and this was a live defect.
   §3 builds the `stocks` map exactly as `handleWatchlistBatch` does, which means
   `usable = r.ok && Date.now() - r.ts < 172_800_000` (the `analysis:` 2-day TTL).
   This was `Date.parse('2026-08-20T14:00:00Z')`, so from 2026-08-22 onward every
   fixture aged past that window, every record read as unusable, and all four
   names queued a Claude call. Four assertions went red — "canonical record does
   NOT queue a call", "exactly two names queued" among them — reporting the spend
   leak as OPEN when the source gate was fine.

   A check that goes red on the calendar rather than on the code is worse than no
   check: it trains the next reader to ignore a failing spend-gate assertion. One
   hour ago is inside the window in every future run, and §3's own stale case
   builds its timestamp explicitly (`Date.now() - 200_000_000`), so the
   stale-path assertions are unaffected. */
const TS = Date.now() - 3600_000;

/* The four records that can be in KV on the morning of the deploy. */
const CANONICAL = {
  rating: 'BUY', confidence: 72, recommendation: 'Buy dips to $85, stop below $79',
  drivers: ['Momentum: 3M +18%', 'Macro: CPI risk Wed'], summary: 'Two sentences here. And another.',
  ts: TS,
};
const CANONICAL_RICH = {
  ...CANONICAL,
  factors: { technical: { score: 71, note: 'uptrend intact', narrative: 'n' } },
  thesis: 'Para one.\n\nPara two.',
};
const LEGACY_SYNTHESIS = {
  rating: 'HOLD', confidence: 55, trend: 'Sideways since June', pattern: 'Bull flag',
  action: 'Hold above $200, trim into $240', summary: 'Two sentences here. And another.',
  factors: {
    technical:   { score: 61, note: 'flag holding',   narrative: 'n' },
    fundamental: { score: 48, note: 'margins flat',   narrative: 'n' },
    sentiment:   { score: 44, note: 'headlines mixed', narrative: 'n' },
    analyst:     { score: 66, note: 'targets rising', narrative: 'n' },
    insider:     { score: 50, note: 'no activity',    narrative: 'n' },
    macro:       { score: 39, note: 'CPI overhang',   narrative: 'n' },
  },
  thesis: 'Para one.\n\nPara two.',
  ts: TS,
};
const LEGACY_QUARTET = { rating: 'SELL', confidence: 40, trend: 'Down', pattern: 'Head and shoulders', ts: TS };

console.log('\n== 1. readAnalysisRecord across every era in KV today ========================\n');
{
  const c = M.readAnalysisRecord(CANONICAL);
  row('canonical era',            c.era, 'canonical');
  row('canonical ok',             c.ok, true);
  row('canonical reason',         c.reason, null);
  row('canonical recommendation', c.recommendation, CANONICAL.recommendation);
  row('canonical drivers count',  c.drivers?.length, 2);
  row('canonical driversSource',  c.driversSource, 'record');
  row('canonical factors absent', c.factors, null);
  row('canonical thesis absent',  c.thesis, null);

  const r = M.readAnalysisRecord(CANONICAL_RICH);
  row('canonical+rich era',       r.era, 'canonical');
  row('canonical+rich ok',        r.ok, true);
  row('canonical+rich has factors', !!r.factors, true);
  row('canonical+rich has thesis',  !!r.thesis, true);

  const l = M.readAnalysisRecord(LEGACY_SYNTHESIS);
  row('legacy-synthesis era',     l.era, 'legacy-synthesis');
  row('legacy-synthesis ok',      l.ok, true);
  row('legacy-synthesis rating',  l.rating, 'HOLD');
  row('legacy-synthesis conf',    l.confidence, 55);

  const q = M.readAnalysisRecord(LEGACY_QUARTET);
  row('legacy-quartet era',       q.era, 'legacy-quartet');
  row('legacy-quartet ok',        q.ok, false);
  row('legacy-quartet keeps rating', q.rating, 'SELL');
  row('legacy-quartet reason',    q.reason, 'pre-consolidation record: rating only, no actionable call');

  row('null -> absent',           M.readAnalysisRecord(null).era, 'absent');
  row('null -> not ok',           M.readAnalysisRecord(null).ok, false);
  row('string -> absent',         M.readAnalysisRecord('nope').era, 'absent');
  row('empty object -> absent',   M.readAnalysisRecord({}).era, 'absent');
  row('bad rating rejected',      M.readAnalysisRecord({ ...CANONICAL, rating: 'STRONG BUY' }).rating, null);
  row('bad rating -> not ok',     M.readAnalysisRecord({ ...CANONICAL, rating: 'STRONG BUY' }).ok, false);
  row('blank recommendation',     M.readAnalysisRecord({ ...CANONICAL, recommendation: '   ' }).ok, false);
  row('non-numeric confidence',   M.readAnalysisRecord({ ...CANONICAL, confidence: 'high' }).confidence, null);
  row('confidence 0 survives',    M.readAnalysisRecord({ ...CANONICAL, confidence: 0 }).confidence, 0);
}

console.log('\n== 2. action -> recommendation is a RENAME; drivers are NOT manufactured =====\n');
{
  const l = M.readAnalysisRecord(LEGACY_SYNTHESIS);
  row('legacy action mapped across',   l.recommendation, LEGACY_SYNTHESIS.action);
  row('drivers stay NULL',             l.drivers, null);
  row('driversSource names the case',  l.driversSource, 'not-in-legacy-synthesis-shape');
  // The temptation, made explicit: six factor notes exist and none became a driver.
  row('factor notes available',        Object.keys(LEGACY_SYNTHESIS.factors).length, 6);
  row('none of them became a driver',  l.drivers === null, true);

  // A canonical record that carries recommendation AND action prefers the canonical
  // field — otherwise a rewritten record could regress to its own legacy value.
  const both = M.readAnalysisRecord({ ...CANONICAL, action: 'STALE legacy action' });
  row('canonical wins over action',    both.recommendation, CANONICAL.recommendation);
  row('and the era is canonical',      both.era, 'canonical');

  // Empty drivers array is not "some drivers".
  row('empty drivers[] -> null',       M.readAnalysisRecord({ ...CANONICAL, drivers: [] }).drivers, null);
  row('drivers with blanks filtered',
      M.readAnalysisRecord({ ...CANONICAL, drivers: ['Real one', '', '  '] }).drivers?.length, 1);
}

console.log('\n== 3. THE SPEND LEAK - old gate vs new gate, then the real predicate ========\n');
{
  /* Driven BOTH ways on purpose. Asserting only that the new gate passes would not
     show the leak was ever there, and a test that cannot reproduce the bug cannot
     prove the fix. The old gate is the literal expression that shipped. */
  const oldGate = c => !!(c && c.recommendation);
  const newGate = c => M.readAnalysisRecord(c).ok;

  const cases = [
    ['canonical',        CANONICAL,        true,  true ],
    ['legacy-synthesis', LEGACY_SYNTHESIS, false, true ],   // <- the leak
    ['legacy-quartet',   LEGACY_QUARTET,   false, false],
    ['absent',           null,             false, false],
  ];
  console.log('     record            old gate   new gate   verdict');
  for (const [name, rec, oldWant, newWant] of cases) {
    const o = oldGate(rec), n = newGate(rec);
    const note = (!o && n) ? 'LEAK CLOSED' : (o === n) ? 'unchanged' : 'CHANGED';
    console.log(`     ${pad(name, 18)}${pad(o, 11)}${pad(n, 11)}${note}`);
    row(`  ${name}: old gate`, o, oldWant);
    row(`  ${name}: new gate`, n, newWant);
  }

  /* The real predicate, LIFTED FROM SOURCE so it cannot drift away from this test.
     `needsAnalysis` is what decides the Claude fan-out; testing a hand-copy of it
     would be testing the copy. */
  const m = src.match(/const needsAnalysis = tickers\.filter\((.+?)\);/s);
  row('needsAnalysis predicate found in source', !!m, true);
  if (m && populated('predicate cases', cases.length)) {
    console.log(`     predicate: tickers.filter(${m[1]})`);
    const needsAnalysis = new Function('tickers', 'stocks',
      `return tickers.filter(${m[1]});`);

    // Build the stocks map exactly as handleWatchlistBatch does: the row's
    // `recommendation` is whatever the normaliser yielded.
    const stocks = {};
    for (const [name, rec] of cases) {
      const r = M.readAnalysisRecord(rec);
      const usable = r.ok && Date.now() - (r.ts || 0) < 172_800_000;
      stocks[name] = { symbol: name, recommendation: usable ? r.recommendation : null };
    }
    const queued = needsAnalysis(cases.map(c => c[0]), stocks);
    console.log(`     queued for a Claude call: ${j(queued)}`);

    row('synthesis record does NOT queue a call', queued.includes('legacy-synthesis'), false);
    row('canonical record does NOT queue a call', queued.includes('canonical'), false);
    row('legacy-quartet DOES queue a call',       queued.includes('legacy-quartet'), true);
    row('absent DOES queue a call',               queued.includes('absent'), true);
    row('exactly two names queued',               queued.length, 2);

    // And the same map built under the OLD gate, to show what it used to cost.
    const oldStocks = {};
    for (const [name, rec] of cases) {
      const usable = oldGate(rec) && Date.now() - (rec?.ts || 0) < 172_800_000;
      oldStocks[name] = { symbol: name, recommendation: usable ? rec.recommendation : null };
    }
    const oldQueued = needsAnalysis(cases.map(c => c[0]), oldStocks);
    console.log(`     under the OLD gate:       ${j(oldQueued)}`);
    row('old gate queued the synthesis record',   oldQueued.includes('legacy-synthesis'), true);
    row('old gate queued one more than new',      oldQueued.length - queued.length, 1);
  }

  // The stale-record path is unchanged: an old-enough record still regenerates.
  const stale = M.readAnalysisRecord({ ...CANONICAL, ts: Date.now() - 200_000_000 });
  row('stale canonical still ok (age is a separate test)', stale.ok, true);
  row('stale canonical fails the age window',
      Date.now() - stale.ts < 172_800_000, false);
}

console.log('\n== 4. legacy-quartet must STILL regenerate - the gate loosened, not opened ===\n');
{
  /* The fix widens what counts as analysed. The pre-consolidation shape must not
     be swept in with it: it carries a rating and nothing actionable, and the
     original guard was right to refuse it. */
  const q = M.readAnalysisRecord(LEGACY_QUARTET);
  row('not ok',                    q.ok, false);
  row('no recommendation',         q.recommendation, null);
  row('trend/pattern do not count', q.recommendation ?? null, null);
  row('rating still readable for the alignment tag', q.rating, 'SELL');
  // A quartet record with a summary but still no call: also refused.
  const withSummary = M.readAnalysisRecord({ ...LEGACY_QUARTET, summary: 'Two sentences.' });
  row('quartet + summary still refused', withSummary.ok, false);
}

console.log('\n== 5. analysisRecordPayload - OMITS the optional half, never nulls it =======\n');
{
  const lean = M.analysisRecordPayload(M.readAnalysisRecord(CANONICAL));
  row('lean: factors key absent',   'factors' in lean, false);
  row('lean: thesis key absent',    'thesis' in lean, false);
  row('lean: has recommendation',   lean.recommendation, CANONICAL.recommendation);
  row('lean: schemaEra shipped',    lean.schemaEra, 'canonical');
  row('lean: driversSource shipped',lean.driversSource, 'record');

  const rich = M.analysisRecordPayload(M.readAnalysisRecord(CANONICAL_RICH));
  row('rich: factors key present',  'factors' in rich, true);
  row('rich: thesis key present',   'thesis' in rich, true);

  const legacy = M.analysisRecordPayload(M.readAnalysisRecord(LEGACY_SYNTHESIS));
  row('legacy: era travels',        legacy.schemaEra, 'legacy-synthesis');
  row('legacy: factors survive',    'factors' in legacy, true);
  row('legacy: drivers null, named',legacy.driversSource, 'not-in-legacy-synthesis-shape');

  // The three dropped fields must not reappear on any payload.
  for (const k of ['trend', 'pattern', 'action']) {
    row(`payload never carries ${k}`,
        [lean, rich, legacy].some(p => k in p), false);
  }
}

console.log('\n== 6. Both schemas agree on the required core ================================\n');
{
  const CORE = ['rating', 'confidence', 'recommendation', 'drivers', 'summary'];
  const nightly = M.ANALYSIS_SCHEMA.required;
  const synth   = M.AI_SYNTHESIS_SCHEMA.required;
  if (populated('schema required arrays', nightly.length, synth.length)) {
    console.log(`     nightly required: ${j(nightly)}`);
    console.log(`     synth   required: ${j(synth)}`);
    for (const f of CORE) {
      row(`nightly requires ${f}`, nightly.includes(f), true);
      row(`synth requires ${f}`,   synth.includes(f), true);
    }
    /* EXTENDED 2026-12-15, not loosened: both writers now also require the two
       plan-protocol fields (`changedSince`, `basisAfterStop`), and they are named
       here exactly, so any OTHER field added to either schema still fails. They
       are not part of the read CORE — `readAnalysisRecord().ok` does not need
       them, because every record written before 2026-12-15 lacks them. */
    const PLAN_FIELDS = ['basisAfterStop', 'changedSince'];
    row('nightly required IS the core + the plan fields exactly',
        eq([...nightly].sort(), [...CORE, ...PLAN_FIELDS].sort()), true);
    row('synth adds exactly factors + thesis (+ the plan fields)',
        eq(synth.filter(f => !CORE.includes(f) && !PLAN_FIELDS.includes(f)).sort(), ['factors', 'thesis']), true);
    row('the plan fields are required by BOTH schemas',
        PLAN_FIELDS.every(f => nightly.includes(f) && synth.includes(f)), true);
    row('ok does not depend on the plan fields (pre-2026-12-15 records stay ok)',
        M.readAnalysisRecord(CANONICAL).ok && M.readAnalysisRecord(CANONICAL).changedSince === null, true);
    for (const k of ['trend', 'pattern', 'action']) {
      row(`synth schema drops ${k}`, k in M.AI_SYNTHESIS_SCHEMA.properties, false);
    }
    row('synth prompt no longer asks for trend/pattern/action',
        /- (trend|pattern|action):/.test(src), false);
    row('synth prompt asks for recommendation', /- recommendation:/.test(src), true);
    row('synth prompt asks for drivers',        /- drivers:/.test(src), true);
  }

  // Every KV read of the key goes through the normaliser.
  const reads = [...src.matchAll(/REC_LOG\??\.get\(`analysis:\$\{[^}]+\}`/g)];
  if (populated('analysis: read sites', reads.length)) {
    console.log(`     analysis: KV read sites: ${reads.length}`);
    row('normaliser is used at least as often as the key is read',
        (src.match(/readAnalysisRecord\(/g) || []).length >= reads.length, true);
  }
}

console.log('\n== 7. index.html no longer fabricates a factor score =========================\n');
{
  /* The specific fabrication: `?? 50` on a factor score, which made a missing
     measurement render as a measured neutral.

     COMMENTS ARE STRIPPED FIRST, and that is not a convenience. The first run of
     this section counted 2 and failed — both hits were inside the comments this
     very fix added, describing the bug being removed. A source assertion that
     matches its own prose is measuring the documentation, not the code, and it
     fails loudest exactly when the fix is most thoroughly explained. */
  const code = page
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const fabrications = [...code.matchAll(/\?\?\s*50\b/g)];
  const inProse      = [...page.matchAll(/\?\?\s*50\b/g)].length - fabrications.length;
  console.log(`     '?? 50' in index.html: ${fabrications.length} in code, ${inProse} in comments`);
  row("no '?? 50' default in index.html CODE", fabrications.length, 0);
  row('the comment hits were real (harness sanity)', inProse > 0, true);
  row('factor bars gated on Number.isFinite',
      /Number\.isFinite\(f\?*\.score\)/.test(page), true);
  row('sentiment score gated on Number.isFinite',
      /Number\.isFinite\(factors\?\.sentiment\?\.score\)/.test(page), true);
  row('absence is a NAMED state, not a blank',
      /not produced for this record/.test(page), true);
  row('panels are written for every key, not only present ones',
      /FACTOR_PANEL_KEYS/.test(page), true);
}

console.log('\n== 8. The plan on the wire - the real handlers, stubbed I/O =================\n');
{
  let ext = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { ext++; return new Response('{}', { status: 404 }); };   // before the import: INSTR captures it
  const W = await import('./worker.js');
  const ops = [];
  const mk = init => {
    const m = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
    return { m,
      async get(k, ty) { ops.push(`get ${k}`);
        if (k === 'plan:BROKE') throw new Error('KV 500');
        const v = m.get(k); return v == null ? null : ty === 'json' ? JSON.parse(v) : v; },
      async put(k, v) { ops.push(`put ${k}`); m.set(k, v); },
      async delete(k) { ops.push(`delete ${k}`); m.delete(k); },
      async list() { return { keys: [], list_complete: true }; } };
  };
  const STOPPED = { schema: 1, side: 'BUY', state: 'stopped', issuedPt: '2026-12-11', refClose: 125.57, refKind: 'live', stop: 124,
    stopBasis: 'b', checkedThrough: '2026-12-11', stopHistory: [{ pt: '2026-12-11', stop: 124, kind: 'issue' }],
    reentry: false, priorStop: null, breachPt: '2026-12-14', breachExtreme: 123.54, breachClose: 123.62,
    closedThrough: true, unknownReason: null, updatedTs: TS, lastCall: { rating: 'BUY', ptDate: '2026-12-14' }, prevCall: null };
  const NEW_REC = { ...CANONICAL, changedSince: 'Nothing material.', basisAfterStop: 'unchanged_wait', priceAtCall: 123.62,
    flags: { reentryUnexplained: false, levelUnsourced: [],
      levelMislabelled: [{ field: 'summary', price: 134.39, named: '20-session high', matches: ['5-session high'] }],
      stopInCall: false, confidenceScaleSuspect: true, counterTrend: true } };
  const filler = Array.from({ length: 10 }, (_, i) => `F${String.fromCharCode(65 + i)}`);
  const SYMS = ['HAVE', 'NONE', 'BROKE', 'UNK', 'OLDSC', ...filler];
  const kv = mk({ 'yahoo:crumb': { crumb: 'c', cookie: '', ts: Date.now() },
    ...Object.fromEntries(SYMS.map(s => [`analysis:${s}`, s === 'HAVE' ? NEW_REC : CANONICAL])),
    'plan:HAVE': STOPPED,
    'plan:UNK': { ...STOPPED, state: 'unknown', breachPt: null, breachExtreme: null, closedThrough: null, unknownReason: 'no daily bars available' },
    'plan:OLDSC': { ...STOPPED, schema: 0 },
    'plan:FA': { ...STOPPED, refKind: undefined } });
  const env = { REC_LOG: kv, AI_GATE_SECRET: 's' };
  const call = (path, init = {}) => W.default.fetch(new Request('https://w.dev/api' + path, { ...init,
    headers: { Origin: 'http://localhost:8123', ...(init.headers || {}) } }), env, { waitUntil() {} });

  ops.length = 0; ext = 0;
  const body = await (await call('/watchlist/batch?symbols=' + SYMS.join(','))).json();
  const S = body.stocks;
  const planGets = ops.filter(o => o.startsWith('get plan:')).length;
  const anGets   = ops.filter(o => o.startsWith('get analysis:')).length;
  console.log(`     15 symbols: KV ops ${ops.length} = analysis ${anGets} + plan ${planGets} + other ${ops.length - anGets - planGets} (${ops.filter(o => !/(analysis|plan):/.test(o)).join(', ')})`);
  row('15 rows returned', Object.keys(S).length, 15);
  row('one analysis: read per row', anGets, 15);
  row('one plan: read per row, no more', planGets, 15);
  row('the batch writes nothing here', ops.some(o => /^(put|delete) (analysis|plan):/.test(o)), false);
  const PLAN_KEYS = ['state', 'side', 'stop', 'stopBasis', 'refKind', 'issuedPt', 'reentry', 'priorStop', 'breachPt',
    'breachExtreme', 'closedThrough', 'stopHistory', 'checkedThrough', 'asOf'];
  for (const s of ['HAVE', 'NONE', 'BROKE', 'UNK', 'OLDSC']) console.log(`     ${pad(s, 6)}${j(S[s].plan)}`);
  row('plan present: exactly the fourteen fields', eq(Object.keys(S.HAVE.plan).sort(), [...PLAN_KEYS].sort()), true);
  row('plan present: the stop-out', `${S.HAVE.plan.state}/${S.HAVE.plan.stop}/${S.HAVE.plan.breachPt}/${S.HAVE.plan.breachExtreme}`, 'stopped/124/2026-12-14/123.54');
  row('batch row: refKind', S.HAVE.plan.refKind, 'live');
  row('batch row: a record without refKind ships null, not a guess', `${S.FA.plan.refKind}/${'refKind' in S.FA.plan}`, 'null/true');
  row('asOf = the record updatedTs', S.HAVE.plan.asOf, TS);
  row('lastCall / prevCall stay off the row', ['lastCall', 'prevCall'].some(k => k in S.HAVE.plan || k in S.HAVE), false);
  row('no plan: key: plan is null', S.NONE.plan, null);
  row('  ... and the field is present', 'plan' in S.NONE, true);
  row('read failed: unknown with the reason', j(S.BROKE.plan), j({ state: 'unknown', reason: 'the plan record could not be read: KV 500' }));
  row('stored unknown: reason, and the stop survives', `${S.UNK.plan.state}/${S.UNK.plan.reason}/${S.UNK.plan.stop}`, 'unknown/no daily bars available/124');
  row('unreadable schema: unknown, not null', S.OLDSC.plan?.state, 'unknown');
  row('a failed plan read does not cost the row its call', S.BROKE.recommendation, CANONICAL.recommendation);
  row('a failed plan read does not queue a Claude call', body.analysisLoading, false);
  row('new record: changedSince / basisAfterStop on the row', `${S.HAVE.changedSince}/${S.HAVE.basisAfterStop}`, 'Nothing material./unchanged_wait');
  row('new record: every flag, confidenceScaleSuspect and counterTrend included', j(S.HAVE.flags), j(NEW_REC.flags));
  row('batch row: confidenceScaleSuspect / counterTrend', `${S.HAVE.flags.confidenceScaleSuspect}/${S.HAVE.flags.counterTrend}`, 'true/true');
  row('batch row: levelMislabelled, whole', j(S.HAVE.flags.levelMislabelled), j(NEW_REC.flags.levelMislabelled));
  row('flags alter neither rating nor confidence', `${S.HAVE.rating}/${S.HAVE.confidence}`, `${CANONICAL.rating}/${CANONICAL.confidence}`);
  row('older record: omitted, not nulled', ['changedSince', 'basisAfterStop', 'flags'].some(k => k in S.NONE), false);

  const have = await (await call('/analysis/HAVE')).json();
  row('GET analysis: schemaEra names the new shape', have.schemaEra, 'canonical-plan');
  row('GET analysis: the same flags', j(have.flags), j(NEW_REC.flags));
  row('GET analysis: levelMislabelled, whole', j(have.flags.levelMislabelled), j(NEW_REC.flags.levelMislabelled));
  row('GET analysis: the same fourteen plan fields', PLAN_KEYS.every(k => j(have.plan[k]) === j(S.HAVE.plan[k])), true);
  row('GET analysis: refKind beside refClose', `${have.plan.refClose}/${have.plan.refKind}`, '125.57/live');
  row('GET analysis: lastCall is served here', have.plan.lastCall?.rating, 'BUY');
  const none = await (await call('/analysis/NONE')).json();
  row('GET analysis: older record keeps era canonical, plan null', `${none.schemaEra}/${none.plan}`, 'canonical/null');
  row('GET analysis: read failed is unknown', (await (await call('/analysis/BROKE')).json()).plan?.state, 'unknown');

  // POST and DELETE cannot reach plan:. Compared on raw stored bytes.
  const before = kv.m.get('plan:HAVE');
  const auth = { 'x-dash-key': 's', 'Content-Type': 'application/json' };
  ops.length = 0;
  const post = await call('/analysis/HAVE', { method: 'POST', headers: auth, body: j({ ...CANONICAL, plan: { state: 'open', stop: 1 } }) });
  const postOps = [...ops];
  const after = await (await call('/analysis/HAVE')).json();
  row('POST with a plan in the body: the stored plan is still served', after.plan.stop, 124);
  ops.length = 0;
  const del = await call('/analysis/HAVE', { method: 'DELETE', headers: auth });
  console.log(`     POST ops: ${postOps.join(', ')} · DELETE ops: ${ops.join(', ')}`);
  row('POST accepted / DELETE accepted', `${post.status}/${del.status}`, '200/200');
  row('neither touches any plan: key', [...postOps, ...ops].some(o => o.includes('plan:')), false);
  row('plan:HAVE byte-identical after both', kv.m.get('plan:HAVE') === before, true);
  row('analysis:HAVE is gone (the DELETE did run)', kv.m.has('analysis:HAVE'), false);
  globalThis.fetch = realFetch;
}

process.exit(reportVerdict({
  label: 'analysis record shape', comparisons: t.comparisons, failures: t.failures, minComparisons: 116,
}));
