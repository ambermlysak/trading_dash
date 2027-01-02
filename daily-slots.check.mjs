/* The /api/daily slot-merge contract — `daily:snapshot` / `daily:midday` /
 * `daily:eod` / `daily:postopen` are FOUR independent keys composed at read time,
 * and a briefing run may only ever touch its own. (`daily:postopen`, the 7:15am PT
 * post-open read, joined them on 2026-11-13; §10 is its own contract.)
 *
 * WHY THIS EXISTS. Measured 2026-08-19 from the decision_dash side: the daily
 * object held all three session records (open 06:02, midday 11:31, eod 13:13) at
 * 17:56 PT, and a re-run at 18:11 rewrote it wholesale — open and eod restamped
 * 18:11, midday GONE. `generateDailySnapshot` deleted `daily:eod` and
 * `daily:midday` unconditionally on every successful write. That is correct for
 * the 6:00am firing (the new pre-market briefing replaces yesterday's recap) and
 * destructive for any other run on the same PT day. A client that had not fetched
 * before the rewrite lost the midday slot permanently, because midday is the one
 * slot with no request-path self-heal.
 *
 * Sections:
 *   1. `dailySlotPtDate` over every record shape that can reach it — stamped,
 *      unstamped-with-ts, the `ts: 0` EOD placeholder, junk, null. The ts
 *      fallback is what lets pre-2026-08-20 records be classified at all, and it
 *      is a PACIFIC derivation: one case straddles UTC midnight, where a
 *      `.slice(0,10)` on the ISO string would answer the wrong day.
 *   2. SAME PT DAY: both siblings survive, and survive BYTE-IDENTICAL. The
 *      assertion is on the raw stored strings, not on a parsed object — a
 *      re-serialised record that happened to compare deep-equal would still be a
 *      rewrite, and the incident was about restamping as much as deletion.
 *   3. ROLLOVER: a new PT date clears both. The purge has to still work, or the
 *      fix trades one silent failure for another (yesterday's recap rendered
 *      under today's date).
 *   4. MIXED: eod today, midday yesterday. The per-key decision is what proves
 *      this is a date test rather than an all-or-nothing switch — a purge that
 *      always kept, and a purge that always cleared, would each pass one of §2
 *      and §3 alone.
 *   5. UNDATED and ABSENT records. Undated clears; that is the deliberate safe
 *      direction and it is asserted rather than assumed.
 *   6. SAME-SLOT RE-RUN: newest ts wins on the run's own slot while the siblings
 *      stay byte-identical. This is the case the spec explicitly allows and the
 *      fix must not block it.
 *   7. STRUCTURAL: every `daily:` mutation site in worker.js, attributed to the
 *      function it lives in. A behavioural test cannot see a second unconditional
 *      delete added somewhere else later; a source assertion can.
 *   8. UNREADABLE KV: the purge must not delete on a failed read, and must not
 *      throw. Deleting on a read error would destroy the exact slot it could not
 *      verify — the same class as instrumentation taking out what it measures.
 *   9. /api/daily starts nothing — a source assertion that the handler holds no
 *      generator, no `waitUntil`, no spend gate and no KV write (2026-12-31).
 *  10. THE POST-OPEN SLOT: its clock (07:15 and 07:30, dispatched outside the
 *      if/else chain because its window is a SUBSET of morning-rows'), the
 *      06:30 PT staleness refusal in both DST regimes, the level band DERIVED
 *      from SWING_Z_THRESHOLD rather than copied, and the generator's own
 *      source contract — reads the briefing, never writes it, refuses on
 *      `stopReason === max_tokens`, and has no request-path self-heal.
 */
import fs from 'fs';
import { tally, record, reportVerdict, populated } from './check-harness.mjs';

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
function grabConst(name) {
  const key = '\nconst ' + name;
  const i = src.indexOf(key);
  if (i < 0) throw new Error('missing const ' + name);
  const j = src.indexOf(';', i + key.length);
  return src.slice(i + 1, j + 1);
}

const M = new Function([
  grabConst('ptDate'),
  grabConst('SWING_Z_THRESHOLD'),
  grabConst('POSTOPEN_KEY'), grabConst('POSTOPEN_TTL'), grabConst('POSTOPEN_RECORD_SCHEMA'),
  grabConst('POSTOPEN_OPEN_PT_MIN'), grabConst('POSTOPEN_MOVE_PCT'), grabConst('POSTOPEN_NEAR_Z'),
  grabConst('POSTOPEN_CASH_SYMBOLS'),
  grab('dailySlotPtDate'), grab('purgeStaleDailySlots'),
  grab('postOpenDueAt'), grab('ptMinutesOfDay'),
  'return { ptDate, dailySlotPtDate, purgeStaleDailySlots, postOpenDueAt, ptMinutesOfDay,'
  + ' SWING_Z_THRESHOLD, POSTOPEN_KEY, POSTOPEN_TTL, POSTOPEN_RECORD_SCHEMA,'
  + ' POSTOPEN_OPEN_PT_MIN, POSTOPEN_MOVE_PCT, POSTOPEN_NEAR_Z, POSTOPEN_CASH_SYMBOLS };',
].join('\n'))();

const t = tally();
const pad = (s, n) => String(s).padEnd(n);
const j = v => JSON.stringify(v);
function row(label, got, want, ok = Object.is(got, want)) {
  record(t, ok);
  console.log(`  ${pad(label, 44)} got ${pad(j(got), 24)} want ${pad(j(want), 24)} ${ok ? 'ok' : '<<< MISMATCH'}`);
}

/* A stub KV that records every operation, so a section can assert on what was NOT
   called as well as on what was. `raw` holds the exact stored string: byte-identity
   is the property under test in §2 and §6, and a parsed-object comparison cannot
   see it. */
function stubKV(initial = {}) {
  const raw = { ...initial };
  const ops = [];
  const failOn = new Set();
  return {
    raw, ops, failOn,
    binding: {
      async get(key, type) {
        ops.push(['get', key]);
        if (failOn.has(key)) throw new Error('simulated KV read failure');
        if (!(key in raw)) return null;
        return type === 'json' ? JSON.parse(raw[key]) : raw[key];
      },
      async put(key, value) { ops.push(['put', key]); raw[key] = value; },
      async delete(key) { ops.push(['delete', key]); delete raw[key]; },
    },
  };
}

const TODAY = '2026-08-19';
const YDAY  = '2026-08-18';
const rec = (ptDate, ts, extra = {}) => JSON.stringify({ ...extra, ts, ...(ptDate ? { ptDate } : {}) });

const EOD_TODAY    = rec(TODAY, Date.parse('2026-08-19T20:13:00Z'), { headline: 'Close recap', complete: true });
const MIDDAY_TODAY = rec(TODAY, Date.parse('2026-08-19T18:31:00Z'), { narrative: 'Midday pulse', bigMovers: [] });
const EOD_YDAY     = rec(YDAY,  Date.parse('2026-08-18T20:13:00Z'), { headline: 'Yesterday close', complete: true });
const MIDDAY_YDAY  = rec(YDAY,  Date.parse('2026-08-18T18:31:00Z'), { narrative: 'Yesterday pulse' });
/* The fourth slot. 07:16 PT on each day — written 46 minutes after the open, which
   is the whole point of it, and which also puts its `ts` in a different UTC hour
   from either sibling so a ts-derived day cannot be right by coincidence. */
const POSTOPEN_TODAY = rec(TODAY, Date.parse('2026-08-19T14:16:00Z'),
  { body: 'Post-open read', complete: true, baseline: '06:00', dataAsOf: Date.parse('2026-08-19T14:01:00Z') });
const POSTOPEN_YDAY  = rec(YDAY,  Date.parse('2026-08-18T14:16:00Z'),
  { body: 'Yesterday post-open', complete: true, baseline: '06:00' });

console.log('\n== 1. dailySlotPtDate over every record shape ================================\n');
{
  const stampedTs = Date.parse('2026-08-19T20:13:00Z');   // 13:13 PT on the 19th
  row('stamped ptDate wins',                  M.dailySlotPtDate({ ptDate: TODAY, ts: 0 }), TODAY);
  row('stamped ptDate wins over a later ts',  M.dailySlotPtDate({ ptDate: YDAY, ts: Date.now() }), YDAY);
  row('no ptDate -> derived from ts',         M.dailySlotPtDate({ ts: stampedTs }), TODAY);
  /* 2026-08-20T05:30Z is 22:30 PT on the 19th — the UTC day and the PT day
     disagree, which is the whole reason this is a Pacific derivation and not a
     slice of the ISO string. A `.slice(0,10)` here answers 2026-08-20 and would
     spare a stale record from a genuine rollover. */
  row('ts across UTC midnight -> PT day',     M.dailySlotPtDate({ ts: Date.parse('2026-08-20T05:30:00Z') }), TODAY);
  row('ts: 0 placeholder -> null',            M.dailySlotPtDate({ ts: 0, complete: false }), null);
  row('no ts, no ptDate -> null',             M.dailySlotPtDate({ headline: 'x' }), null);
  row('malformed ptDate falls back to ts',    M.dailySlotPtDate({ ptDate: '19 Aug', ts: stampedTs }), TODAY);
  row('malformed ptDate, no ts -> null',      M.dailySlotPtDate({ ptDate: '19 Aug' }), null);
  row('null record -> null',                  M.dailySlotPtDate(null), null);
  row('string record -> null',                M.dailySlotPtDate('nope'), null);
}

console.log('\n== 2. SAME PT DAY - both siblings survive byte-identical =====================\n');
{
  const kv = stubKV({ 'daily:eod': EOD_TODAY, 'daily:midday': MIDDAY_TODAY, 'daily:postopen': POSTOPEN_TODAY });
  const before = { ...kv.raw };
  const out = await M.purgeStaleDailySlots({ REC_LOG: kv.binding }, TODAY);
  row('eod verdict',                    out['daily:eod'], 'kept');
  row('midday verdict',                 out['daily:midday'], 'kept');
  row('postopen verdict',               out['daily:postopen'], 'kept');
  row('deletes issued',                 kv.ops.filter(o => o[0] === 'delete').length, 0);
  row('puts issued',                    kv.ops.filter(o => o[0] === 'put').length, 0);
  if (populated('byte-identity', before['daily:eod'].length, before['daily:midday'].length,
                                 before['daily:postopen'].length)) {
    row('eod bytes unchanged',          kv.raw['daily:eod'] === before['daily:eod'], true);
    row('midday bytes unchanged',       kv.raw['daily:midday'] === before['daily:midday'], true);
    row('postopen bytes unchanged',     kv.raw['daily:postopen'] === before['daily:postopen'], true);
    row('midday byte length',           kv.raw['daily:midday'].length, before['daily:midday'].length);
  }
}

console.log('\n== 3. ROLLOVER - a new PT date clears both ===================================\n');
{
  const kv = stubKV({ 'daily:eod': EOD_YDAY, 'daily:midday': MIDDAY_YDAY, 'daily:postopen': POSTOPEN_YDAY });
  const out = await M.purgeStaleDailySlots({ REC_LOG: kv.binding }, TODAY);
  row('eod verdict',           out['daily:eod'], 'cleared');
  row('midday verdict',        out['daily:midday'], 'cleared');
  row('postopen verdict',      out['daily:postopen'], 'cleared');
  row('eod gone from KV',      'daily:eod' in kv.raw, false);
  row('midday gone from KV',   'daily:midday' in kv.raw, false);
  row('postopen gone from KV', 'daily:postopen' in kv.raw, false);
  row('deletes issued',        kv.ops.filter(o => o[0] === 'delete').length, 3);
}

console.log('\n== 4. MIXED - eod today, midday yesterday: a PER-KEY decision ================\n');
{
  const kv = stubKV({ 'daily:eod': EOD_TODAY, 'daily:midday': MIDDAY_YDAY });
  const before = kv.raw['daily:eod'];
  const out = await M.purgeStaleDailySlots({ REC_LOG: kv.binding }, TODAY);
  row('eod verdict',           out['daily:eod'], 'kept');
  row('midday verdict',        out['daily:midday'], 'cleared');
  row('eod bytes unchanged',   kv.raw['daily:eod'] === before, true);
  row('midday gone',           'daily:midday' in kv.raw, false);
  row('exactly one delete',    kv.ops.filter(o => o[0] === 'delete').length, 1);
  row('the delete was midday', kv.ops.find(o => o[0] === 'delete')?.[1], 'daily:midday');
}

console.log('\n== 5. UNDATED and ABSENT records =============================================\n');
{
  /* The pre-2026-08-20 shape and the EOD placeholder. Both classify stale, which
     is the safe direction: they regenerate, where a wrong "current" verdict would
     render an old recap under today's date. */
  const kv = stubKV({
    'daily:eod':    JSON.stringify({ headline: 'placeholder', complete: false, ts: 0 }),
    'daily:midday': JSON.stringify({ narrative: 'undated legacy record' }),
  });
  const out = await M.purgeStaleDailySlots({ REC_LOG: kv.binding }, TODAY);
  row('ts:0 placeholder cleared', out['daily:eod'], 'cleared');
  row('undated legacy cleared',   out['daily:midday'], 'cleared');

  const empty = stubKV({});
  const out2 = await M.purgeStaleDailySlots({ REC_LOG: empty.binding }, TODAY);
  row('absent eod reported absent',    out2['daily:eod'], 'absent');
  row('absent midday reported absent', out2['daily:midday'], 'absent');
  row('no delete on an absent key',    empty.ops.filter(o => o[0] === 'delete').length, 0);
}

console.log('\n== 6. SAME-SLOT RE-RUN - newest ts wins, siblings untouched ==================\n');
{
  /* The 18:11 case, replayed. A same-PT-day briefing re-run writes its OWN slot
     and purges nothing; the eod generator then rewrites its own. The property
     under test is that neither touches the other's bytes. */
  const kv = stubKV({
    'daily:snapshot': rec(TODAY, Date.parse('2026-08-19T13:02:00Z'), { headline: 'morning', open: { headline: 'open' } }),
    'daily:midday':   MIDDAY_TODAY,
    'daily:eod':      EOD_TODAY,
    'daily:postopen': POSTOPEN_TODAY,
  });
  const middayBefore   = kv.raw['daily:midday'];
  const postOpenBefore = kv.raw['daily:postopen'];

  // (a) the briefing re-run: writes its own slot, then purges.
  const rerunTs = Date.parse('2026-08-20T01:11:00Z');   // 18:11 PT on the 19th
  await kv.binding.put('daily:snapshot', rec(TODAY, rerunTs, { headline: 'rewritten', open: { headline: 'open2' } }));
  await M.purgeStaleDailySlots({ REC_LOG: kv.binding }, TODAY);

  row('snapshot ts replaced',       JSON.parse(kv.raw['daily:snapshot']).ts, rerunTs);
  row('snapshot headline replaced', JSON.parse(kv.raw['daily:snapshot']).headline, 'rewritten');
  row('midday SURVIVES the re-run', 'daily:midday' in kv.raw, true);
  row('midday bytes unchanged',     kv.raw['daily:midday'] === middayBefore, true);
  row('midday ts unchanged',        JSON.parse(kv.raw['daily:midday']).ts, JSON.parse(middayBefore).ts);
  row('eod SURVIVES the re-run',    'daily:eod' in kv.raw, true);
  row('eod ts NOT restamped',       JSON.parse(kv.raw['daily:eod']).ts, JSON.parse(EOD_TODAY).ts);
  /* THE REQUIREMENT THE FOURTH SLOT WAS SPECIFIED WITH, asserted directly: a
     manual re-run of the 6:00am briefing must not drop the post-open read. It
     holds for the structural reason the other two hold for — the briefing writer
     touches its own key and then purges only by PT date — so this assertion is
     about that property continuing to hold, not about a new mechanism. */
  row('postOpen SURVIVES a 6:00am re-run', 'daily:postopen' in kv.raw, true);
  row('postOpen bytes unchanged',          kv.raw['daily:postopen'] === postOpenBefore, true);
  row('postOpen ts NOT restamped',         JSON.parse(kv.raw['daily:postopen']).ts, JSON.parse(POSTOPEN_TODAY).ts);

  // (b) the eod generator's own re-run replaces its slot and nothing else.
  const eodRerunTs = Date.parse('2026-08-20T01:12:00Z');
  await kv.binding.put('daily:eod', rec(TODAY, eodRerunTs, { headline: 'eod v2', complete: true }));
  row('eod ts advanced (newest wins)', JSON.parse(kv.raw['daily:eod']).ts, eodRerunTs);
  row('midday STILL byte-identical',   kv.raw['daily:midday'] === middayBefore, true);
  row('postOpen STILL byte-identical', kv.raw['daily:postopen'] === postOpenBefore, true);
  row('snapshot untouched by eod',     JSON.parse(kv.raw['daily:snapshot']).headline, 'rewritten');

  /* (c) THE POST-OPEN JOB'S OWN RE-RUN — the 07:30 retry. It replaces ONLY its
     own slot; the other three are byte-identical afterwards. This is the second
     half of the spec'd requirement and the symmetric case to (a). */
  const poRerunTs = Date.parse('2026-08-19T14:31:00Z');
  const snapBefore3 = kv.raw['daily:snapshot'], eodBefore3 = kv.raw['daily:eod'];
  await kv.binding.put('daily:postopen', rec(TODAY, poRerunTs, { body: 'Post-open v2', complete: true, baseline: '06:00' }));
  row('postOpen ts advanced on its retry', JSON.parse(kv.raw['daily:postopen']).ts, poRerunTs);
  row('postOpen body replaced',            JSON.parse(kv.raw['daily:postopen']).body, 'Post-open v2');
  row('snapshot bytes unchanged by it',    kv.raw['daily:snapshot'] === snapBefore3, true);
  row('midday bytes unchanged by it',      kv.raw['daily:midday'] === middayBefore, true);
  row('eod bytes unchanged by it',         kv.raw['daily:eod'] === eodBefore3, true);
}

console.log('\n== 7. STRUCTURAL - every `daily:` mutation site in worker.js =================\n');
{
  /* A behavioural test cannot see a second unconditional delete added elsewhere
     six months from now. This can. Each site is attributed to the enclosing
     function by taking the nearest preceding `function <name>` declaration. */
  /* Attribution must see BOTH forms. The router lives in the exported default
     object as `async fetch(request, env, ctx) {` — a method, not a declaration —
     so a `function <name>` scan alone walks past it and blames the nearest
     preceding top-level function instead. The first run of this section did
     exactly that and printed the two admin-route deletes as living in
     `generateSectors`, which is a plausible, readable, entirely false line of
     output. A check that misattributes is worse than one that says nothing. */
  const fnAt = (idx) => {
    const head = src.slice(0, idx);
    const m = [...head.matchAll(
      /(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(|\n {2}(?:async )?([A-Za-z0-9_$]+)\(\w[^)]*\)\s*\{/g,
    )].pop();
    return m ? (m[1] || m[2]) : '(top level)';
  };
  /* `daily:postopen` IS WRITTEN THROUGH A MODULE CONSTANT, NOT A STRING LITERAL
     (`POSTOPEN_KEY`, the `SECTORS_KV_KEY` / `MACRO_KEY` convention). A grep for
     the literal cannot see that site — and a structural check that quietly stops
     covering a key the moment someone names it is worse than no structural check
     at all, because it goes on passing. So the `daily:`-valued constants are
     RESOLVED from source first and the site grep matches either form, recording
     which one it saw. */
  const keyConsts = {};
  for (const m of src.matchAll(/\nconst ([A-Z0-9_]+)\s*=\s*'(daily:[a-z]+)'/g)) keyConsts[m[1]] = m[2];
  console.log(`     daily: key constants resolved: ${JSON.stringify(keyConsts)}`);
  row('7 POSTOPEN_KEY resolves to the slot key', keyConsts.POSTOPEN_KEY, 'daily:postopen');

  const sites = [...src.matchAll(/REC_LOG\??\.(put|delete)\(\s*(?:'(daily:[a-z]+)'|([A-Z0-9_]+))/g)]
    .map(m => ({ op: m[1], key: m[2] || keyConsts[m[3]], fn: fnAt(m.index), via: m[2] ? 'literal' : m[3] }))
    .filter(s => s.key);   // a non-`daily:` constant (MACRO_KEY, SECTORS_KV_KEY) drops out here

  if (populated('daily: mutation sites', sites.length)) {
    for (const s of sites) console.log(`     ${pad(s.op, 7)} ${pad(s.key, 16)} in ${pad(s.fn, 24)} via ${s.via}`);

    row('7 the postopen site was found via the constant, not a literal',
        sites.filter(s => s.key === 'daily:postopen').map(s => s.via).join(','), 'POSTOPEN_KEY');

    const OWNS = {
      generateDailySnapshot:  'daily:snapshot',
      generateEODSummary:     'daily:eod',
      generateMiddaySnapshot: 'daily:midday',
      generatePostOpenRead:   'daily:postopen',
    };
    for (const [fn, own] of Object.entries(OWNS)) {
      const mine = sites.filter(s => s.fn === fn);
      const foreign = mine.filter(s => s.key !== own);
      // Both halves matter: the function must touch its own key (or the grep is
      // matching nothing and the next assertion is vacuous), and no other.
      row(`${fn} has sites`, mine.length > 0, true);
      row(`${fn} touches only ${own}`, foreign.map(s => `${s.op} ${s.key}`).join(','), '');
    }

    // None anywhere since 2026-12-31: the admin routes used to delete their slot
    // before regenerating it, so a failed run left nothing.
    const deletes = sites.filter(s => s.op === 'delete');
    row('no literal daily: delete in the whole Worker', deletes.length, 0);
    row('literal sibling deletes in generators',
        deletes.filter(s => s.fn in OWNS).map(s => `${s.fn}:${s.key}`).join(','), '');
    row('generateDailySnapshot deletes nothing',
        sites.filter(s => s.fn === 'generateDailySnapshot' && s.op === 'delete').length, 0);

    // The purge deletes through a loop over a key array, so it has no literal site
    // above. Assert its shape directly instead of inferring it from the grep.
    const purgeSrc = grab('purgeStaleDailySlots');
    /* ALL THREE siblings, not two. `daily:postopen` joined the list in the same
       commit that created it — a slot the rollover purge does not know about is
       a slot that renders yesterday's reading under today's date, which is the
       exact failure this purge exists to prevent, reintroduced by omission. */
    row('purge iterates all three sibling keys',
        /for \(const key of \['daily:eod', 'daily:midday', 'daily:postopen'\]\)/.test(purgeSrc), true);
    row('purge deletes only by loop variable',
        /\.delete\(key\)/.test(purgeSrc) && !/\.delete\('daily:/.test(purgeSrc), true);
    row('purge gates the delete on a date compare',
        /day === today/.test(purgeSrc), true);

    row('purge is called with an explicit date',
        /purgeStaleDailySlots\(env, todayPt\)/.test(src), true);
    row('snapshot writer stamps ptDate',
        /ptDate: todayPt/.test(src), true);
    row('eod + midday writers stamp ptDate',
        (src.match(/ptDate: ptDate\(\)/g) || []).length, 2);
  }
}

console.log('\n== 8. UNREADABLE KV - must not delete what it could not verify ===============\n');
{
  const kv = stubKV({ 'daily:eod': EOD_YDAY, 'daily:midday': MIDDAY_YDAY });
  kv.failOn.add('daily:eod');
  let threw = null, out = null;
  try { out = await M.purgeStaleDailySlots({ REC_LOG: kv.binding }, TODAY); }
  catch (e) { threw = e.message; }
  row('purge did not throw',           threw, null);
  row('unreadable eod reported',       out?.['daily:eod'], 'unreadable');
  row('unreadable eod NOT deleted',    'daily:eod' in kv.raw, true);
  row('readable stale midday cleared', out?.['daily:midday'], 'cleared');

  // A missing binding entirely — the local-dev / misconfigured case.
  let out2 = null, threw2 = null;
  try { out2 = await M.purgeStaleDailySlots({}, TODAY); } catch (e) { threw2 = e.message; }
  row('no binding: did not throw', threw2, null);
  row('no binding: eod absent',    out2?.['daily:eod'], 'absent');
}

console.log('\n== 9. /api/daily starts NOTHING - a source assertion =========================\n');
{
  /* Until 2026-12-31 this section pinned that the two request-path self-heals were
     GATED. They are gone: a page load never generates. §11 drives the real handler;
     this pins that the means to start work are not in it at all, which a fixture
     that happens not to trip a branch cannot show. */
  const handler = grab('handleDailyGet');
  for (const word of ['generate', 'waitUntil', 'maySpend', '.put(', '.delete(']) {
    row(`handleDailyGet contains no ${word}`, handler.includes(word), false);
  }
  row('handleDailyGet takes neither ctx nor request', /function handleDailyGet\(origin, env\) \{/.test(src), true);
}

console.log('\n== 10. THE POST-OPEN SLOT - its clock, its gates, its refusals ===============\n');
{
  /* The fourth slot, added 2026-11-13. Three things here are not provable from
     the behavioural purge sections above: WHEN it runs, WHAT it refuses, and
     that nothing it needed was left as a second copy of a constant that already
     exists elsewhere in the Worker. */

  // (a) THE CLOCK. Its window is 07:15-07:44 and it is dispatched outside the
  //     if/else chain, because that window is a strict SUBSET of morning-rows'
  //     `h === 7 && m < 45` branch — an `else if` after that branch is
  //     unreachable code. The truth table is what makes "it never fired" and
  //     "it was never due" distinguishable.
  const due = [];
  for (const [h, m] of [[6, 45], [7, 0], [7, 14], [7, 15], [7, 30], [7, 44], [7, 45], [8, 15], [13, 15]]) {
    const v = M.postOpenDueAt(h, m);
    due.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}=${v ? 'Y' : 'n'}`);
  }
  row('10a the 7am truth table', due.join(' '),
      '06:45=n 07:00=n 07:14=n 07:15=Y 07:30=Y 07:44=Y 07:45=n 08:15=n 13:15=n');
  row('10a ...exactly TWO quarter-hour firings',
      [0, 15, 30, 45].filter(m => M.postOpenDueAt(7, m)).length, 2);
  /* 07:00 is morning-rows' FIRST firing and must NOT be one of ours: the
     post-open read is named for being after the open, and at 07:00 the freshest
     delayed print is 06:45 — fifteen minutes of session, not forty-five. */
  row('10a 07:00 is morning-rows only, not a post-open firing', M.postOpenDueAt(7, 0), false);

  // (b) THE STALENESS GATE is the 06:30 PT cash open, in PT minutes-of-day.
  row('10b the open, as PT minutes-of-day', M.POSTOPEN_OPEN_PT_MIN, 390);
  row('10b ...which is 06:30', `${Math.floor(M.POSTOPEN_OPEN_PT_MIN / 60)}:${String(M.POSTOPEN_OPEN_PT_MIN % 60).padStart(2, '0')}`, '6:30');

  /* `ptMinutesOfDay` across BOTH DST regimes and across UTC midnight. A gate
     measured in Pacific minutes against a UTC instant is exactly where a
     half-year-silent failure lives (rule #2's lesson applied to a reader rather
     than to the cron expression). */
  const ptm = [
    ['2026-11-13T14:01:00Z', 'PST  06:01 PT (pre-open)',  361],
    ['2026-11-13T14:30:00Z', 'PST  06:30 PT (the open)',  390],
    ['2026-11-13T15:10:00Z', 'PST  07:10 PT',             430],
    ['2026-09-02T13:01:00Z', 'PDT  06:01 PT (pre-open)',  361],
    ['2026-09-02T13:30:00Z', 'PDT  06:30 PT (the open)',  390],
    ['2026-09-02T14:10:00Z', 'PDT  07:10 PT',             430],
    ['2026-08-20T05:30:00Z', 'PDT  22:30 PT prev day',   1350],
  ];
  for (const [iso, label, want] of ptm) row(`10b ptMinutesOfDay ${label}`, M.ptMinutesOfDay(Date.parse(iso)), want);
  row('10b ptMinutesOfDay(null) is null, not 0', M.ptMinutesOfDay(null), null);
  row('10b ptMinutesOfDay(NaN) is null, not 0',  M.ptMinutesOfDay(NaN), null);

  /* THE GATE APPLIED. A 06:01 PT print is a PRE-OPEN price under both regimes,
     and the whole refusal exists because narrating one as a post-open reading is
     wrong about which session it describes rather than merely imprecise. */
  for (const [iso, label] of [['2026-11-13T14:01:00Z', 'PST'], ['2026-09-02T13:01:00Z', 'PDT']]) {
    row(`10b 06:01 PT under ${label} REFUSES`, M.ptMinutesOfDay(Date.parse(iso)) < M.POSTOPEN_OPEN_PT_MIN, true);
  }
  for (const [iso, label] of [['2026-11-13T15:10:00Z', 'PST'], ['2026-09-02T14:10:00Z', 'PDT']]) {
    row(`10b 07:10 PT under ${label} PASSES`, M.ptMinutesOfDay(Date.parse(iso)) >= M.POSTOPEN_OPEN_PT_MIN, true);
  }

  // (c) THE LEVEL BAND IS DERIVED FROM THE SWING GATE, never a second copy of
  //     1.5. The Worker decides the Swing signal and the frontend is forbidden
  //     its own copy of the threshold; a prompt that re-judged it would be the
  //     same drift by another route.
  row('10c SWING_Z_THRESHOLD, from source',       M.SWING_Z_THRESHOLD, 1.5);
  row('10c POSTOPEN_NEAR_Z is derived from it',   M.POSTOPEN_NEAR_Z, 1.0);
  row('10c ...and is strictly inside the gate',   M.POSTOPEN_NEAR_Z < M.SWING_Z_THRESHOLD, true);
  const nearSrc = grabConst('POSTOPEN_NEAR_Z');
  console.log(`     ${nearSrc.trim()}`);
  row('10c ...declared as an expression, not a literal', /SWING_Z_THRESHOLD/.test(nearSrc), true);

  // (d) THE SLOT CONSTANTS.
  row('10d the KV key',                  M.POSTOPEN_KEY, 'daily:postopen');
  row('10d retention matches the siblings (2d)', M.POSTOPEN_TTL, 172800);
  row('10d the mover cut',               M.POSTOPEN_MOVE_PCT, 3);
  row('10d the record schema version',   M.POSTOPEN_RECORD_SCHEMA, 1);
  /* CASH INDICES ONLY for the as-of. Futures quote overnight, so ES=F's
     regularMarketTime is fresh at 4am and would walk the staleness gate straight
     past a dead cash feed. */
  row('10d the as-of symbols are cash indices', M.POSTOPEN_CASH_SYMBOLS.join(','), '^GSPC,^IXIC,^DJI,^RUT');
  row('10d ...and carry NO futures contract',
      M.POSTOPEN_CASH_SYMBOLS.some(s => s.endsWith('=F')), false);

  // (e) SOURCE ASSERTIONS on the generator. Each needs a live Yahoo snapshot, a
  //     Claude call and a KV binding to exercise behaviourally; what can be
  //     pinned here is that the control is WIRED, which is section 9's standard.
  const gen = grab('generatePostOpenRead');
  row('10e reads daily:snapshot',            /get\('daily:snapshot', 'json'\)/.test(gen), true);
  row('10e NEVER writes daily:snapshot',     /put\('daily:snapshot'/.test(gen), false);
  row('10e writes only through POSTOPEN_KEY',
      (gen.match(/REC_LOG\??\.put\(/g) || []).length === 1 && /put\(POSTOPEN_KEY/.test(gen), true);
  row('10e deletes nothing at all',          /REC_LOG\??\.delete\(/.test(gen), false);
  /* The baseline must be TODAY'S record. Comparing an open against yesterday's
     pre-market brief would read as a plausible paragraph about the wrong day. */
  row('10e the baseline is gated on the PT date', /snapDay === todayPt/.test(gen), true);
  row('10e baseline "none" when no part is present', /baselineParts\.length \? '06:00' : 'none'/.test(gen), true);
  /* The dedup needs the CONTENT term, or a refusal written at 07:15 dedups the
     07:30 retry out of the day — the defect the EOD placeholder's `ts: 0` closed
     by a different route. */
  row('10e dedup requires complete === true', /existing\.complete === true && existing\.ptDate === todayPt/.test(gen), true);
  /* `claudeText()` cannot tell a complete answer from a truncated one, and this
     slot stores prose that renders as finished. */
  row('10e asks for stopReason (raw: true)',  /\{ raw: true \}/.test(gen), true);
  row('10e refuses on max_tokens',            /stopReason === 'max_tokens'/.test(gen), true);
  row('10e ...and does NOT store the truncated text as body',
      /phase: 'truncated'/.test(gen) && !/body: answer/.test(gen), true);
  row('10e a down source forces complete:false', /complete: missing\.length === 0/.test(gen), true);
  /* COMMENTS STRIPPED FIRST. A bare /ts: 0/ over the raw function matched the
     PROSE of this file's own explanation of why it does NOT use `ts: 0` — the
     same trap longarch §6f records, where a minute bound was read off a comment
     while the code said something else and the assertion passed on the fault it
     existed to catch. */
  const genCode = gen.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  row('10e ts is always the real write time, never a sentinel',
      /ts: Date\.now\(\)/.test(genCode) && !/ts: 0/.test(genCode), true);
  row('10e uses the unauthenticated spark, not a crumb path',
      /yahooSparkQuotes\(/.test(gen) && !/yahooAuth\(/.test(gen), true);
  /* Since 2026-11-16 the level verdicts are decided in the PURE payload builder
     the generator calls, so a check can replay a banked morning through it. The
     property is unchanged: the SAME swingChannel as the Swing column, never a
     re-derivation — and the generator must actually route through the builder. */
  const builder = grab('postOpenBuildPayload');
  row('10e reuses swingChannel rather than re-deriving a level',
      /swingChannel\(q\.pairs, q\.price[,)]/.test(builder), true);
  row('10e ...and the generator builds its prompt through it',
      /postOpenBuildPayload\(\{/.test(gen) && /postOpenPrompt\(payload\)/.test(gen), true);

  // (f) THE 6:00am WRITER BANKS THE LEVELS the post-open read compares against.
  //     Without this the comparison is unanswerable, and the tempting wrong
  //     answer is to parse numbers back out of the briefing's own sentences.
  const snapGen = grab('generateDailySnapshot');
  row('10f the briefing collects marketLevels',  /const marketLevels = \{\}/.test(snapGen), true);
  row('10f ...and stores them on the record',    /ptDate: todayPt, marketLevels,/.test(snapGen), true);
  row('10f ...on the placeholder write too',     /ptDate: todayPt, marketLevels \}\)/.test(snapGen), true);
  row('10f ...at zero added subrequests (no new fetch in that block)',
      (snapGen.match(/snapshot:index-charts/g) || []).length, 1);

  // (g) THE READ PATH merges the slot and has NO request-path self-heal.
  //     Deliberate, and for the midday pulse's reason rather than the EOD one:
  //     this job spends a Claude call to describe a 45-minute-old open, so a 2pm
  //     page load triggering it would buy a billed call to narrate a session
  //     five hours gone.
  const handler = grab('handleDailyGet');
  row('10g /api/daily reads the slot',      /get\(POSTOPEN_KEY, 'json'\)/.test(handler), true);
  row('10g ...and merges it as postOpen',   /postOpen: postOpen \|\| null/.test(handler) && /\.\.\.slots/.test(handler), true);
  row('10g NO request-path self-heal for it', /generatePostOpenRead\(env\)/.test(handler), false);
  row('10g the slot is read in the same allSettled as its siblings',
      /postOpenRes\] = await Promise\.allSettled/.test(handler), true);

  // (h) THE DISPATCH is outside the if/else chain, for the print-tape reason.
  row('10h dispatched via dispatchJob, never a bare waitUntil',
      /dispatchJob\(ctx, 'post-open-read', env => generatePostOpenRead\(env\)\)/.test(src), true);
  row('10h ...OUTSIDE the chain (no `else if` introduces it)',
      /\} else if \([^)]*\) \{\s*(?:\/\*[\s\S]*?\*\/\s*)?branch = 'post-open/.test(src), false);
  row('10h the log line names it when due',  /\+ \(postOpenDue \? ' \+ post-open-read' : ''\)/.test(src), true);
}

/* ── §11 on drive the REAL default export: fetch() and scheduled() ─────────────
   Offline: one fetch stub, one fixed clock, one Map-backed KV. Yahoo answers 404
   everywhere except one screener row, so what a route does AFTER good market data
   is not exercised; the positive controls are what show a spend branch is reachable
   under this stub at all. */
const RealDate = Date, realFetch = globalThis.fetch;
const con = { log: console.log, warn: console.warn, error: console.error };
let NOW = RealDate.parse('2027-01-08T09:00:00-08:00');
let claude = 0, claudeFails = false;
const ANSWER = JSON.stringify({ headline: 'H', body: 'B', open: { headline: 'o', body: 'b' },
  newsCards: [{ title: 't', body: 'b', tag: 'Macro' }], opportunity: null, avoid: null, narrative: 'N' });
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(NOW); }
  static now() { return NOW; }
};
let market = null;   // §16 answers Yahoo's market data itself
globalThis.fetch = async (u, init) => {
  const url = String(u?.url || u);
  const mine = market?.(url, init);
  if (mine) return mine;
  if (url.includes('api.anthropic.com')) {
    claude++;
    return claudeFails ? new Response('{"error":"stub"}', { status: 400 })
      : new Response(JSON.stringify({ content: [{ type: 'text', text: ANSWER }], stop_reason: 'end_turn' }));
  }
  if (url.includes('scrIds=day_gainers')) {
    return new Response(JSON.stringify({ finance: { result: [{ quotes: [{ symbol: 'GAIN', shortName: 'Gain', exchange: 'NMS',
      quoteType: 'EQUITY', regularMarketPrice: 10, regularMarketChangePercent: 12, regularMarketVolume: 5e6, averageDailyVolume10Day: 1e6 }] }] } }));
  }
  return new Response('{}', { status: 404 });
};
/* TIMERS ARE INSTANT. The SEC reader sleeps until the clock passes its last call,
   and this clock is set backwards between cases: real timers hung for hours. */
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, _ms, ...a) => realTimeout(fn, 0, ...a);
const W = await import('./worker.js');

const quiet = async (fn) => {
  const lines = [];
  console.log = console.warn = console.error = (...a) => lines.push(a.join(' '));
  try { return { out: await fn(), lines }; } finally { Object.assign(console, con); }
};
function memKV(raw) {
  const failPut = new Set(), failGet = new Set();
  return { raw, failPut, failGet,
    async get(k, ty) { if (failGet.has(k)) throw new Error('KV down'); return k in raw ? (ty === 'json' ? JSON.parse(raw[k]) : raw[k]) : null; },
    async put(k, v) { if (failPut.has(k)) throw new Error('KV down'); raw[k] = v; },
    async delete(k) { delete raw[k]; },
    async list({ prefix = '' } = {}) { return { keys: Object.keys(raw).filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true }; } };
}
const envOf = kv => ({ REC_LOG: kv, AI_GATE_SECRET: 's', ANTHROPIC_API_KEY: 'k' });
/** One request through fetch(), background work included. */
async function hit(kv, path, init = {}) {
  const was = claude, jobs = [];
  const { out, lines } = await quiet(async () => {
    const r = await W.default.fetch(new Request('https://w.dev/api' + path, { ...init,
      headers: { Origin: 'http://localhost', 'x-dash-key': 's', ...(init.headers || {}) } }), envOf(kv), { waitUntil: p => jobs.push(p) });
    await Promise.allSettled(jobs);
    return { status: r.status, body: await r.json().catch(() => null) };
  });
  return { ...out, lines, calls: claude - was };
}
/** One cron firing at a PT wall-clock instant, all dispatched work included. */
async function tick(kv, iso) {
  NOW = RealDate.parse(iso);
  const was = claude, jobs = [];
  const { lines } = await quiet(async () => {
    await W.default.scheduled({ scheduledTime: NOW, cron: '*/15 12-22 * * *' }, envOf(kv), { waitUntil: p => jobs.push(p) });
    await Promise.allSettled(jobs);
  });
  return { calls: claude - was, lines, cron: lines.find(l => l.includes('branch=')) || '' };
}
const LIST = ['AAPL', 'NVDA', 'SMR'];
const at = iso => RealDate.parse(iso);
const daily = (day, clock, x) => JSON.stringify({ ...x, ptDate: day, ts: at(`${day}T${clock}-08:00`) });
const base = () => ({ 'watchlist:tickers': JSON.stringify(LIST), 'admin:token': 'tok' });
const verdicts = () => Object.fromEntries(LIST.map(s => [`analysis:${s}`, JSON.stringify({ rating: 'HOLD', confidence: 60,
  recommendation: 'r', drivers: ['d'], summary: 's', changedSince: 'c', basisAfterStop: 'not_applicable', ts: NOW })]));
const fullDay = day => ({
  'daily:snapshot': daily(day, '06:01:00', { headline: 'brief', newsCards: [{ title: 't' }] }),
  'daily:postopen': daily(day, '07:16:00', { body: 'post-open', complete: true }),
  'daily:midday':   daily(day, '11:31:00', { narrative: 'pulse' }),
  'daily:eod':      daily(day, '13:16:00', { body: 'recap', complete: true }) });
const without = (o, k) => { const c = { ...o }; delete c[k]; return c; };

console.log('\n== 11. NO GET A PAGE SENDS ON LOAD STARTS A CLAUDE CALL =====================\n');
{
  /* Listed from the two dashboards' load paths, 2026-12-31: decision_dash
     index.html (main view, Channels view, ticker page) and dashboard.html (every
     tab it primes). Hand-kept: a GET added to either page must be added here. */
  const SYMS = LIST.join(',');
  const LOAD = [
    '/watchlist', `/watchlist/batch?symbols=${SYMS}`, `/long/batch?symbols=${SYMS}`, '/calendar/holidays',
    '/printtape?date=2027-01-08', '/market/snapshot', '/market/econ-calendar?limit=12', '/daily',
    '/market/sectors?cached=1', '/radar', '/income/list', '/income/batch?symbols=KO', '/channel/scan',
    '/analysis/AAPL', '/chart/AAPL?range=1y&interval=1d', '/quote/AAPL', '/short/AAPL', '/insider/AAPL', '/13f/AAPL',
    '/track/AAPL', '/news/AAPL',
    '/market/mood', '/market/movers', '/market/ipos', '/market/week-ahead', '/market/sectors',
    '/market/scanner?preset=momentum&cached=1', '/market/scanner?preset=momentum', '/market/golden-cross',
    `/watchlist/auction?symbols=${SYMS}`,
  ];
  console.log(`     ${LOAD.length} GETs per load`);
  const D = '2027-01-08';   // a Friday
  const CASES = [
    ['briefing missing',                    `${D}T09:00:00-08:00`, () => without(fullDay(D), 'daily:snapshot')],
    ['briefing 13 hours old',               `${D}T19:01:00-08:00`, () => fullDay(D)],
    ['briefing incomplete',                 `${D}T09:00:00-08:00`, () => ({ ...fullDay(D), 'daily:snapshot': JSON.stringify({ headline: 'x', newsCards: [], opportunity: null, ts: 0, ptDate: D }) })],
    ['close recap missing, weekday 14:00',  `${D}T14:00:00-08:00`, () => without(fullDay(D), 'daily:eod')],
    ['Saturday, Friday\'s records',         '2027-01-09T09:00:00-08:00', () => fullDay(D)],
    ['2027-01-01, a holiday Friday',        '2027-01-01T14:00:00-08:00', () => fullDay('2026-12-31')],
  ];
  for (const [label, iso, seed] of CASES) {
    NOW = at(iso);
    const kv = memKV({ ...base(), ...seed(), ...verdicts() });
    const before = { ...kv.raw };
    const spent = [];
    let answered = 0;
    for (const p of LOAD) { const r = await hit(kv, p); if (r.body != null) answered++; if (r.calls) spent.push(`${p}:${r.calls}`); }
    row(`${label}: Claude calls`, spent.join(' '), '');
    row('  ...every GET answered JSON', answered, LOAD.length);
    row('  ...stored records changed', Object.keys(before).filter(k => kv.raw[k] !== before[k]).join(','), '');
    row('  ...no spend counter was charged', Object.keys(kv.raw).some(k => k.startsWith('ratelimit:ai')), false);
  }

  NOW = at(`${D}T14:00:00-08:00`);
  console.log('\n     positive controls: the same stub, the paths that MAY spend');
  row('scanner?refresh=1',             (await hit(memKV(base()), '/market/scanner?preset=momentum&refresh=1')).calls, 1);
  row('sectors?refresh=1',             (await hit(memKV(base()), '/market/sectors?refresh=1')).calls, 1);
  row('week-ahead?refresh=1',          (await hit(memKV(base()), '/market/week-ahead?refresh=1')).calls, 1);
  row('batch, 3 names with no verdict', (await hit(memKV(base()), `/watchlist/batch?symbols=${SYMS}`)).calls, 3);
  for (const p of ['/market/sectors?refresh=1', '/market/week-ahead?refresh=1']) {
    const r = await hit(memKV(base()), p, { headers: { 'x-dash-key': 'wrong' } });
    row(`${p} with a wrong key`, `${r.status}/${r.calls}`, '401/0');
  }
  row('scanner?refresh=1 with a wrong key', (await hit(memKV(base()), '/market/scanner?preset=momentum&refresh=1', { headers: { 'x-dash-key': 'wrong' } })).calls, 0);

  console.log('\n     what the reads say');
  let r = await hit(memKV(base()), '/market/sectors');
  row('sectors, nothing stored', `${r.status}/${r.calls}/${r.body.empty}/${/no sector read is stored/.test(r.body.reason)}`, '200/0/true/true');
  const sect = h => JSON.stringify({ sectors: [{ sector: 'Tech', etf: 'XLK' }], ts: NOW - h * 3_600_000 });
  r = await hit(memKV({ ...base(), 'market:sectors': sect(5) }), '/market/sectors');
  row('sectors, 5 hours old', `${r.calls}/${r.body.stale}/${r.body.ageSeconds}/${r.body.sectors.length}`, '0/true/18000/1');
  r = await hit(memKV({ ...base(), 'market:sectors': sect(3) }), '/market/sectors');
  row('sectors, 3 hours old', `${r.calls}/${r.body.stale}`, '0/false');
  const broken = memKV(base()); broken.failGet.add('market:sectors');
  r = await hit(broken, '/market/sectors');
  row('sectors, KV read failed: named, not "none stored"', r.body.reason, 'the stored copy could not be read: KV down');
  r = await hit(memKV(base()), '/market/week-ahead');
  row('week-ahead, nothing stored', `${r.body.empty}/${r.body.events.length}/${/^Not written/.test(r.body.overview)}`, 'true/0/true');
  r = await hit(memKV(base()), '/market/scanner?preset=momentum');
  row('scanner list without tags', `${r.body.results.length}/${r.body.catalystsTagged}`, '1/false');
  r = await hit(memKV({ ...base(), ...fullDay(D) }), '/daily');
  row('daily, 8h old: snapshotStale', r.body.snapshotStale, false);
  NOW = at(`${D}T19:01:00-08:00`);
  r = await hit(memKV({ ...base(), ...fullDay(D) }), '/daily');
  row('daily, 13h old: snapshotStale', r.body.snapshotStale, true);
  r = await hit(memKV({ ...base(), ...without(fullDay(D), 'daily:snapshot') }), '/daily');
  row('daily, no briefing: loading / snapshotStale', `${r.body.loading}/${r.body.snapshotStale}`, 'true/null');
  row('  ...and the other three slots are served', [r.body.eod?.body, r.body.midday?.narrative, r.body.postOpen?.body].join(','), 'recap,pulse,post-open');
}

console.log('\n== 12. SCHEDULED RETRIES - three attempts, brief only ========================\n');
{
  const D = '2027-01-08', stamp = (kv, slot) => JSON.parse(kv.raw[`briefrun:${slot}:${D}`] || 'null');
  const T = (c) => `${D}T${c}:00-08:00`;
  const good = { Q: 1 + LIST.length + 1 };   // brief + one per name + sectors

  let kv = memKV(base());
  row('06:00 clean run: calls', (await tick(kv, T('06:00'))).calls, good.Q);
  row('06:15 after success: calls', (await tick(kv, T('06:15'))).calls, 0);
  row('06:30 after success: calls', (await tick(kv, T('06:30'))).calls, 0);
  row('...attempts stamped', stamp(kv, 'briefing').attempts.map(a => a.tick).join(','), '06:00');

  // Missing after the first run, then present. One HTTP attempt per call (a 400 is not retried).
  kv = memKV(base()); claudeFails = true;
  row('06:00 Claude down: calls tried', (await tick(kv, T('06:00'))).calls, good.Q);
  row('...record is not complete', JSON.parse(kv.raw['daily:snapshot']).newsCards.length, 0);
  claudeFails = false;
  row('06:15 retry: the brief only', (await tick(kv, T('06:15'))).calls, 1);
  row('...record is complete', JSON.parse(kv.raw['daily:snapshot']).newsCards.length, 1);
  row('06:30: nothing left to do', (await tick(kv, T('06:30'))).calls, 0);

  // Never succeeds: stops at three, and a repeat of any tick adds nothing.
  kv = memKV(base()); claudeFails = true;
  const seq = [];
  for (const c of ['06:00', '06:00', '06:15', '06:15', '06:30', '06:30', '06:45']) seq.push(`${c}=${(await tick(kv, T(c))).calls}`);
  row('always failing, each tick delivered twice', seq.join(' '), `06:00=${good.Q} 06:00=0 06:15=1 06:15=0 06:30=1 06:30=0 06:45=0`);
  row('...attempts stamped', stamp(kv, 'briefing').attempts.length, 3);

  // The first run died before the verdicts: the retry does both halves.
  claudeFails = false;
  kv = memKV({ ...base(), [`briefrun:briefing:${D}`]: JSON.stringify({ attempts: [{ tick: '06:00', startedTs: 1 }], fanoutStartedTs: null }) });
  row('first run never reached the verdicts: 06:15', (await tick(kv, T('06:15'))).calls, good.Q);

  // The close recap.
  const eodSeed = { ...base(), ...without(fullDay(D), 'daily:eod') };
  kv = memKV({ ...eodSeed }); claudeFails = true;
  row('13:15 recap fails: calls', (await tick(kv, T('13:15'))).calls, 1);
  row('...stored as a placeholder', JSON.parse(kv.raw['daily:eod']).complete, false);
  claudeFails = false;
  row('13:30 retry: calls', (await tick(kv, T('13:30'))).calls, 1);
  row('...now complete', JSON.parse(kv.raw['daily:eod']).complete, true);
  let f = await tick(kv, T('13:45'));
  row('13:45 after success: calls', f.calls, 0);
  row('...branch idle, the retry named on the line', /branch=idle \+ brief-retry=eod/.test(f.cron), true);
  kv = memKV({ ...eodSeed }); claudeFails = true;
  const es = [];
  for (const c of ['13:15', '13:30', '13:45', '14:45']) es.push(`${c}=${(await tick(kv, T(c))).calls}`);
  row('recap always failing', es.join(' '), '13:15=1 13:30=1 13:45=1 14:45=0');
  claudeFails = false;

  // Closed days, and a stamp that cannot be written.
  for (const [label, day] of [['2027-01-01 holiday', '2027-01-01'], ['Saturday', '2027-01-09']]) {
    kv = memKV(base()); let n = 0;
    for (const c of ['06:00', '06:15', '06:30', '13:15', '13:30', '13:45']) n += (await tick(kv, `${day}T${c}:00-08:00`)).calls;
    row(`${label}: calls across all six ticks`, n, 0);
    row('  ...no stamp written', Object.keys(kv.raw).some(k => k.startsWith('briefrun:')), false);
  }
  kv = memKV(base()); kv.failPut.add(`briefrun:briefing:${D}`);
  row('stamp unwritable: nothing starts', (await tick(kv, T('06:00'))).calls, 0);

  // Both late ticks are inside the cron's UTC hours in both regimes (rule #2).
  const hrs = fs.readFileSync('wrangler.toml', 'utf8').match(/\*\/15 (\d+)-(\d+) \* \* \*/);
  const utc = ['2026-09-02T06:30:00-07:00', '2027-01-08T06:30:00-08:00', '2026-09-02T13:45:00-07:00', '2027-01-08T13:45:00-08:00'].map(s => new RealDate(s).getUTCHours());
  row('UTC hours of 06:30 / 13:45 under PDT, PST', utc.join(','), '13,14,20,21');
  row('...all inside the window', utc.every(h => h >= +hrs[1] && h <= +hrs[2]), true);
}

console.log('\n== 13. MANUAL ROUTES - token, closed days, one call each =====================\n');
{
  const D = '2027-01-08', HOL = '2027-01-01';
  const post = (kv, path, tok = 'tok') => hit(kv, `/admin/${path}`, { method: 'POST', headers: { Authorization: `Bearer ${tok}` } });
  const spent = kv => Number(Object.entries(kv.raw).find(([k]) => k.startsWith('ratelimit:ai:global:'))?.[1] || 0);
  let kv, r;
  for (const [route, key] of [['refresh-daily', 'daily:snapshot'], ['refresh-eod', 'daily:eod'], ['refresh-midday', 'daily:midday']]) {
    NOW = at(`${D}T14:00:00-08:00`);
    kv = memKV({ ...base(), ...fullDay(D) });
    const before = { ...kv.raw };
    r = await post(kv, route, 'nope');
    row(`${route}, wrong token`, `${r.status}/${r.calls}`, '401/0');
    r = await post(kv, route);
    row(`${route}, trading day`, `${r.status}/${r.calls}/${r.body.callsStarted}/${r.body.outcome}`, '200/1/1/written');
    row('  ...only its own slot changed', ['daily:snapshot', 'daily:postopen', 'daily:midday', 'daily:eod'].filter(k => kv.raw[k] !== before[k]).join(','), key);
    row('  ...on-demand counter charged', spent(kv), 1);
    NOW = at(`${HOL}T14:00:00-08:00`);
    kv = memKV({ ...base(), ...fullDay('2026-12-31') });
    const b2 = { ...kv.raw };
    r = await post(kv, route);
    row(`${route}, holiday`, `${r.status}/${r.calls}/${r.body.refused}`, '409/0/true');
    row('  ...nothing changed', j(kv.raw) === j(b2), true);
    r = await post(kv, `${route}?force=1`);
    row(`${route}, holiday, force`, `${r.status}/${r.calls}`, '200/1');
  }
  NOW = at(`${D}T10:00:00-08:00`);
  kv = memKV({ ...base(), ...fullDay(D) });
  r = await post(kv, 'refresh-eod');
  row('close recap at 10:00 PT', `${r.status}/${r.calls}`, '409/0');
  r = await post(kv, 'refresh-daily?full=1');
  row('full rerun: calls = 2 + N, stated and charged', `${r.calls}/${r.body.callsStarted}/${spent(kv)}`, '5/5/5');
  r = await post(kv, 'refresh-eod?full=1');
  row('full=1 on another slot', `${r.status}/${r.calls}`, '400/0');
  const dayKey = `ratelimit:ai:global:${new Date().toISOString().slice(0, 10)}`;
  kv = memKV({ ...base(), [dayKey]: '56' });
  r = await post(kv, 'refresh-daily?full=1');
  row('full rerun over the daily cap: refused whole', `${r.status}/${r.calls}/${r.body.used}`, '429/0/56');
  r = await post(kv, 'refresh-daily');
  row('...a single brief still fits', `${r.status}/${r.calls}/${kv.raw[dayKey]}`, '200/1/57');
  // A failure keeps what was there, and says so.
  kv = memKV({ ...base(), ...fullDay(D) }); claudeFails = true;
  const keep = kv.raw['daily:snapshot'];
  r = await post(kv, 'refresh-daily');
  row('Claude down: reported, old briefing kept', `${r.status}/${r.body.ok}/${r.body.outcome}/${kv.raw['daily:snapshot'] === keep}`, '502/false/kept-prior/true');
  claudeFails = false;
}

console.log('\n== 14. A REGENERATION DELETES NOBODY ELSE\'S RECORD ===========================\n');
{
  const FRI = '2027-01-08', MON = '2027-01-11';
  const post = (kv, path) => hit(kv, `/admin/${path}`, { method: 'POST', headers: { Authorization: 'Bearer tok' } });
  const left = kv => ['daily:postopen', 'daily:midday', 'daily:eod'].filter(k => k in kv.raw).join(',');
  const ALL = 'daily:postopen,daily:midday,daily:eod';

  // The case that lost Friday's records, by the only route that still reaches it.
  NOW = at('2027-01-09T09:00:00-08:00');
  let kv = memKV({ ...base(), ...fullDay(FRI) });
  let r = await post(kv, 'refresh-daily?force=1');
  row('forced Saturday briefing: written', r.body.outcome, 'written');
  row('...Friday\'s three records survive', left(kv), ALL);

  // A new TRADING day still clears them, and only once its own briefing is written.
  kv = memKV({ ...base(), ...fullDay(FRI) }); claudeFails = true;
  await tick(kv, `${MON}T06:00:00-08:00`);
  row('Monday 06:00, briefing failed: nothing cleared', left(kv), ALL);
  claudeFails = false;
  await tick(kv, `${MON}T06:15:00-08:00`);
  row('Monday 06:15, briefing written: Friday cleared', left(kv), '');

  // A failed re-run may not replace a real record with a placeholder.
  NOW = at(`${FRI}T16:00:00-08:00`);
  kv = memKV({ ...base(), ...fullDay(FRI) }); claudeFails = true;
  const was = kv.raw['daily:eod'];
  r = await post(kv, 'refresh-eod');
  row('failed close recap re-run: outcome', r.body.outcome, 'kept-prior');
  row('...the real recap is byte-identical', kv.raw['daily:eod'] === was, true);
  claudeFails = false;

  // An unreadable briefing is not an absent one: no placeholder over it.
  kv = memKV({ ...base(), ...fullDay(FRI) }); claudeFails = true;
  const brief = kv.raw['daily:snapshot'];
  kv.failGet.add('daily:snapshot'); kv.failGet.add('daily:eod');
  await post(kv, 'refresh-daily'); await post(kv, 'refresh-eod');
  row('unreadable records, failed runs: both survive', `${kv.raw['daily:snapshot'] === brief}/${kv.raw['daily:eod'] === was}`, 'true/true');
  claudeFails = false;
}

console.log('\n== 15. SCHEDULED CALLS - tallied by job, never charged or blocked =============\n');
{
  const D = '2027-01-08', capKey = `ratelimit:ai:global:${D}`;
  const tallyOf = (kv, job) => JSON.parse(kv.raw[`claudetally:${D}:${job}`] || 'null')?.calls ?? null;
  // The on-demand cap is already spent: scheduled work must neither care nor add to it.
  let kv = memKV({ ...base(), [capKey]: '60' });
  let f = await tick(kv, `${D}T06:00:00-08:00`);
  row('06:00 with the 60/day cap spent: calls', f.calls, 2 + LIST.length);
  row('...tallied under morning-briefing', tallyOf(kv, 'morning-briefing'), f.calls);
  row('...on-demand counter untouched', kv.raw[capKey], '60');
  // The printed before/after figure, at the docs' 40 names and the 60-name cap.
  for (const n of [40, 60]) {
    const names = Array.from({ length: n }, (_, i) => `A${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + i % 26)}`);
    kv = memKV({ ...base(), 'watchlist:tickers': JSON.stringify(names) });
    f = await tick(kv, `${D}T06:00:00-08:00`);
    row(`one briefing run at ${n} names: started / tallied / charged`,
        `${f.calls}/${tallyOf(kv, 'morning-briefing')}/${kv.raw[capKey] ?? 0}`, `${n + 2}/${n + 2}/0`);
  }
  // Jobs sharing one firing keep separate tallies, and a later tick adds to its own.
  kv = memKV(base()); claudeFails = true;
  await tick(kv, `${D}T13:15:00-08:00`); await tick(kv, `${D}T13:30:00-08:00`);
  claudeFails = false;
  row('close recap tried twice: tally', tallyOf(kv, 'eod-summary'), 2);
  await tick(kv, `${D}T11:30:00-08:00`);
  row('midday pulse: its own key', tallyOf(kv, 'midday-pulse'), 1);
  row('a job that made no call writes no key', Object.keys(kv.raw).filter(k => k.startsWith('claudetally:')).length, 2);
  // A tally that cannot be written may not cost the job anything.
  kv = memKV(base()); kv.failPut.add(`claudetally:${D}:morning-briefing`);
  await tick(kv, `${D}T06:00:00-08:00`);
  row('tally unwritable: the briefing is still stored', JSON.parse(kv.raw['daily:snapshot']).newsCards.length, 1);

  // The read route.
  kv = memKV({ ...base(), [capKey]: '7', [`claudetally:${D}:morning-briefing`]: '{"calls":42}', [`claudetally:${D}:eod-summary`]: '{"calls":1}',
    'claudetally:2027-01-07:eod-summary': '{"calls":9}' });
  NOW = at(`${D}T14:00:00-08:00`);
  const get = (tok) => hit(kv, `/admin/claude-tally?date=${D}`, { headers: { Authorization: `Bearer ${tok}` } });
  let r = await get('nope');
  row('tally read, wrong token', r.status, 401);
  r = await get('tok');
  row('tally read: scheduled / on demand / cap', `${r.body.scheduled.calls}/${r.body.onDemand.calls}/${r.body.onDemand.limit}`, '43/7/60');
  row('...that day\'s jobs only', Object.keys(r.body.scheduled.jobs).sort().join(','), 'eod-summary,morning-briefing');

  // Every dispatch hands its job the metered env. A `() =>` here goes uncounted.
  const sched = src.slice(src.indexOf('async scheduled(event, env, ctx)')).replace(/\/\*[\s\S]*?\*\//g, '');
  const sites = (sched.match(/dispatchJob\(/g) || []).length;
  row('dispatch sites in scheduled()', sites > 10, true);
  row('...all of them pass env => job(env)', (sched.match(/dispatchJob\([^;]*?env => /g) || []).length, sites);
}

console.log('\n== 16. THE SNAPSHOT\'S SECTOR MOVES ==========================================\n');
{
  const NAMES = { XLK: 'Technology', XLF: 'Financials', XLE: 'Energy', XLV: 'Health Care', XLY: 'Consumer Discretionary',
    XLP: 'Consumer Staples', XLI: 'Industrials', XLB: 'Materials', XLRE: 'Real Estate', XLC: 'Communication Services', XLU: 'Utilities' };
  const FUNDS = Object.keys(NAMES);
  const sec = iso => at(iso) / 1000;
  /* Closes by date, every fund on the same series. The session moves all differ, so
     a percent read against the wrong day's close cannot match by luck. */
  const CLOSES = { '2026-08-18': 80, '2026-08-19': 82, '2026-12-29': 90, '2026-12-30': 100, '2026-12-31': 103,
    '2027-01-04': 101, '2027-01-05': 104, '2027-01-06': 100, '2027-01-07': 102, '2027-01-08': 105 };
  const pct = (d, p) => Math.round((CLOSES[d] - CLOSES[p]) / CLOSES[p] * 10000) / 100;
  /** Spark for a quote stamped `quoteIso`: bars up to its own session. */
  const spark = (quoteIso, edit = null) => url => {
    const day = quoteIso.slice(0, 10), days = Object.keys(CLOSES).filter(d => d <= day).slice(-5);
    const syms = new URL(url).searchParams.get('symbols').split(',');
    let result = syms.map(symbol => ({ symbol, response: [{
      meta: { regularMarketPrice: CLOSES[day], regularMarketTime: sec(quoteIso), chartPreviousClose: 55, regularMarketChangePercent: 77 },
      timestamp: days.map(d => sec(`${d}T09:30:00-05:00`)), indicators: { quote: [{ close: days.map(d => CLOSES[d]) }] } }] }));
    if (edit) result = edit(result) ?? result;
    return new Response(JSON.stringify({ spark: { result } }));
  };
  const IDX = ['^GSPC', '^IXIC', '^DJI', '^RUT', 'ES=F', 'NQ=F', 'GC=F', 'SI=F', 'CL=F', '^TNX', '^VIX'];
  const INDEX_NAMES = ['S&P 500', 'NASDAQ', 'Dow Jones', 'Russell 2000', 'S&P Futures', 'NQ Futures', 'Gold', 'Silver', 'WTI Oil', '10Y Yield', 'VIX'];
  let seen = [];
  /* §17's series. Weekdays less the closures they cross, ending on the quote's own
     day; `val(back)` is the close `back` sessions before that day. */
  const SHUT = ['2026-09-07', '2026-11-26', '2026-12-25', '2027-01-01'];
  const sessions = (last, n) => {
    const out = [];
    for (let t = at(`${last}T12:00:00Z`); out.length < n; t -= 864e5) {
      const d = new RealDate(t).toISOString().slice(0, 10);
      if (![0, 6].includes(new RealDate(t).getUTCDay()) && !SHUT.includes(d)) out.unshift(d);
    }
    return out;
  };
  const ramp  = back => 621 - back;                                  // ..., 619, 620, then 621 on the quote's day
  const block = back => back <= 50 ? 300 : back <= 200 ? 500 : 9999; // 50 at 300 and 150 at 500 before it
  const trendSpark = (quoteIso, { n = 221, edit = null, price = {} } = {}) => url => {
    const day = quoteIso.slice(0, 10), days = sessions(day, n);
    let result = [['SPY', ramp, 621], ['QQQ', block, 310]].map(([symbol, val, px]) => ({ symbol, response: [{
      meta: { regularMarketPrice: price[symbol] ?? px, regularMarketTime: sec(quoteIso), chartPreviousClose: 55, regularMarketChangePercent: 77 },
      timestamp: days.map(d => sec(`${d}T09:30:00-05:00`)), indicators: { quote: [{ close: days.map((_, i) => val(n - 1 - i)) }] } }] }));
    if (edit) result = edit(result) ?? result;
    return new Response(JSON.stringify({ spark: { result } }));
  };
  const isTrend = url => new URL(url).searchParams.get('symbols')?.includes('SPY') ?? false;
  const world = (sp, charts = true, tr = trendSpark('2027-01-08T10:45:00-05:00')) => (url, init) => {
    if (!/finance\/(spark|chart)/.test(url)) return null;
    seen.push({ url, init });
    if (url.includes('/spark')) return isTrend(url) ? tr(url) : sp(url);
    if (!charts) return new Response('{}', { status: 404 });
    const i = IDX.indexOf(decodeURIComponent(url.match(/chart\/([^?]+)/)[1]));
    return new Response(JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: 101.25 + i, chartPreviousClose: 100 } }] } }));
  };
  const snap = async (clock, quoteIso, edit, kv = memKV(base())) => {
    NOW = at(clock); seen = []; market = world(spark(quoteIso, edit));
    return hit(kv, '/market/snapshot');
  };
  const of = (r, s = 'XLK') => r.body.sectors.find(e => e.symbol === s);
  const say = e => `${e.sessionDate} ${e.sessionState} ${e.changePct}`;

  console.log('     shape, cost, and the index half');
  const kv = memKV({ ...base(), 'market:sectors': JSON.stringify({ sectors: [{ etf: 'XLK', changePct: -9 }], ts: 1 }) });
  const stored = j(kv.raw);
  let r = await snap('2027-01-08T11:00:00-05:00', '2027-01-08T10:45:00-05:00', null, kv);
  row('eleven entries, names and order', j(r.body.sectors.map(e => [e.symbol, e.name])), j(Object.entries(NAMES)));
  const job = src.match(/const SECTOR_ETFS = \{([\s\S]*?)\n\};/)[1];
  row('...the same list as the sector job\'s', j([...job.matchAll(/'(\w+)':\s*'([^']+)'/g)].map(m => [m[1], m[2]])), j(Object.entries(NAMES)));
  row('one whole entry', j(of(r)), j({ symbol: 'XLK', name: 'Technology', price: 105, changePct: pct('2027-01-08', '2027-01-07'),
    marketTime: at('2027-01-08T10:45:00-05:00'), sessionDate: '2027-01-08', sessionState: 'current', reason: null }));
  row('Yahoo requests: charts + sparks', `${seen.filter(s => s.url.includes('/chart/')).length}+${seen.filter(s => s.url.includes('/spark')).length}`, '11+2');
  const sp = seen.find(s => s.url.includes('/spark') && !isTrend(s.url)), q = new URL(sp.url).searchParams;
  row('the sector spark asks for all eleven, five days', `${q.get('symbols')} ${q.get('range')}`, `${FUNDS.join(',')} 5d`);
  row('same 30-second edge cache as the charts', `${j(sp.init.cf)} ${j(sp.init.cf) === j(seen.find(s => s.url.includes('/chart/')).init.cf)}`, '{"cacheTtl":30,"cacheEverything":true} true');
  row('Claude calls', r.calls, 0);
  row('stored records, market:sectors included, unchanged', j(kv.raw), stored);
  const strip = (b, ...keys) => { const c = { ...b }; for (const k of keys) delete c[k]; return JSON.stringify(c); };
  const INDEX_HALF = {
    snapshot: IDX.map((ticker, i) => ({ ticker, name: INDEX_NAMES[i], price: 101.25 + i, changePct: 1.25 + i })),
    ts: NOW,
    _meta: { source: 'Yahoo Finance', ok: true, delayed: true, note: '11 symbols · 15-min delayed', asOf: null, ttlSeconds: 60, fetchedAt: new Date().toISOString() } };
  row('keys stripped: the index payload, byte for byte', strip(r.body, 'sectors', 'trend'), JSON.stringify(INDEX_HALF));
  row('`trend` stripped: index and sectors, byte for byte', strip(r.body, 'trend'), JSON.stringify({ ...INDEX_HALF,
    sectors: Object.entries(NAMES).map(([symbol, name]) => ({ symbol, name, price: 105, changePct: pct('2027-01-08', '2027-01-07'),
      marketTime: at('2027-01-08T10:45:00-05:00'), sessionDate: '2027-01-08', sessionState: 'current', reason: null })) }));
  const bytes = Buffer.byteLength(strip(r.body, 'trend')) - Buffer.byteLength(strip(r.body, 'sectors', 'trend'));
  console.log(`     sectors, added bytes, uncompressed: ${bytes}`);
  row('added bytes under 2,500', bytes > 0 && bytes < 2500, true);

  console.log('\n     which session a move belongs to');
  for (const [label, clock, quote, day, prior, state] of [
    ['pre-open, Friday 08:00 ET',           '2027-01-08T08:00:00-05:00', '2027-01-07T16:00:00-05:00', '2027-01-07', '2027-01-06', 'previous'],
    ['09:40, feed still on Thursday',       '2027-01-08T09:40:00-05:00', '2027-01-07T16:00:00-05:00', '2027-01-07', '2027-01-06', 'previous'],
    ['a quote stamped at the bell',         '2027-01-08T09:46:00-05:00', '2027-01-08T09:30:00-05:00', '2027-01-08', '2027-01-07', 'current'],
    ['intraday 15:59',                      '2027-01-08T15:59:00-05:00', '2027-01-08T15:44:00-05:00', '2027-01-08', '2027-01-07', 'current'],
    ['16:00, the close',                    '2027-01-08T16:00:00-05:00', '2027-01-08T15:45:00-05:00', '2027-01-08', '2027-01-07', 'closed'],
    ['after hours 18:00',                   '2027-01-08T18:00:00-05:00', '2027-01-08T16:00:00-05:00', '2027-01-08', '2027-01-07', 'closed'],
    ['Saturday',                            '2027-01-09T12:00:00-05:00', '2027-01-08T16:00:00-05:00', '2027-01-08', '2027-01-07', 'previous'],
    ['holiday, Friday 2027-01-01',          '2027-01-01T14:00:00-05:00', '2026-12-31T16:00:00-05:00', '2026-12-31', '2026-12-30', 'previous'],
    ['Monday after it: Thursday is before', '2027-01-04T11:00:00-05:00', '2027-01-04T10:45:00-05:00', '2027-01-04', '2026-12-31', 'current'],
    ['EDT, 15:59',                          '2026-08-19T15:59:00-04:00', '2026-08-19T15:44:00-04:00', '2026-08-19', '2026-08-18', 'current'],
  ]) {
    r = await snap(clock, quote);
    const want = `${day} ${state} ${pct(day, prior)}`;
    row(label, say(of(r)), want);
    row('  ...all eleven alike / Claude calls', `${r.body.sectors.filter(e => say(e) === want && !e.reason).length}/${r.calls}`, '11/0');
  }

  console.log('\n     what is missing is named, never omitted');
  const noon = ['2027-01-08T12:00:00-05:00', '2027-01-08T11:45:00-05:00'];
  const xle = fn => res => { fn(res.find(x => x.symbol === 'XLE').response[0]); };
  const gap = e => `${e.price}/${e.changePct}/${e.sessionState}/${e.reason}`;
  for (const [label, edit, want] of [
    ['fund absent from the answer', res => res.filter(x => x.symbol !== 'XLE'), 'null/null/null/Yahoo returned no quote for XLE'],
    ['fund with no price',          xle(x => { x.meta.regularMarketPrice = null; }), 'null/null/null/Yahoo returned no quote for XLE'],
    ['prior close empty: not two sessions back', xle(x => { x.indicators.quote[0].close[3] = null; }), '105/null/current/Yahoo returned no close for 2027-01-07, the session before 2027-01-08'],
    ['quote with no time',          xle(x => { delete x.meta.regularMarketTime; }), '105/null/null/the quote carries no time, so its session is unknown'],
    ['quote stamped before the open', xle(x => { x.meta.regularMarketTime = sec('2027-01-08T08:00:00-05:00'); }), '105/null/null/the quote is not stamped inside a regular session'],
  ]) {
    r = await snap(...noon, edit);
    row(label, gap(of(r, 'XLE')), want);
    row('  ...eleven entries, the other ten whole', `${r.body.sectors.length}/${r.body.sectors.filter(e => e.changePct != null).length}`, '11/10');
  }
  for (const [label, fn, why] of [
    ['spark answers 503',  () => new Response('{}', { status: 503 }), /^the sector quote request failed: spark 503$/],
    ['spark throws',       () => { throw new Error('network down'); }, /^the sector quote request failed: network down$/],
    ['spark answers HTML', () => new Response('<html>'), /^the sector quote request failed: ./],
  ]) {
    NOW = at(noon[0]); market = world(fn);
    r = await hit(memKV(base()), '/market/snapshot');
    row(`${label}: eleven nulls with the reason`, r.body.sectors.filter(e => e.price === null && e.changePct === null && why.test(e.reason)).length, 11);
    row('  ...HTTP status, and the indexes intact', `${r.status}/${r.body.snapshot.filter(s => s.changePct != null).length}`, '200/11');
  }
  market = world(spark(noon[1]), false);
  r = await hit(memKV(base()), '/market/snapshot');
  row('every index chart fails: the sectors are intact', `${r.body.snapshot.filter(s => s.price == null).length}/${r.body.sectors.filter(e => e.changePct != null).length}`, '11/11');

  console.log('\n== 17. SPY AND QQQ AGAINST THEIR AVERAGES ===================================\n');
  /* BY HAND, on a quote dated today and mid-session, so the last completed close is 620:
       SPY  50D = mean(571..620) = 595.5     200D = mean(421..620) = 520.5
       QQQ  50D = 300                        200D = (50*300 + 150*500) / 200 = 450
     Once today's 621 is complete: SPY 596.5 and 521.5. */
  const D8 = '2027-01-08', D7 = '2027-01-07';
  const tsnap = async (clock, quoteIso, opts) => {
    NOW = at(clock); seen = []; market = world(spark(quoteIso), true, trendSpark(quoteIso, opts));
    return hit(memKV(base()), '/market/snapshot');
  };
  const tr = (r, s = 'SPY') => r.body.trend.find(e => e.symbol === s);
  const avg = e => `${e.sma50}/${e.sma200} ${e.above50}/${e.above200} ${e.smaThrough} [${e.droppedNoClose}]`;

  r = await tsnap(...noon);
  const mt = at(noon[1]);
  row('SPY, whole entry', j(tr(r)), j({ symbol: 'SPY', price: 621, changePct: 0.16, marketTime: mt, sessionDate: D8, sessionState: 'current',
    sma50: 595.5, sma200: 520.5, above50: true, above200: true, smaThrough: D7, droppedNoClose: [], reason: null }));
  row('QQQ, whole entry', j(tr(r, 'QQQ')), j({ symbol: 'QQQ', price: 310, changePct: 3.33, marketTime: mt, sessionDate: D8, sessionState: 'current',
    sma50: 300, sma200: 450, above50: true, above200: false, smaThrough: D7, droppedNoClose: [], reason: null }));
  row('two entries, SPY first', r.body.trend.map(e => e.symbol).join(), 'SPY,QQQ');
  row('Yahoo requests / Claude calls', `${seen.length}/${r.calls}`, '13/0');
  const ts = seen.find(s => s.url.includes('/spark') && isTrend(s.url)), tq = new URL(ts.url).searchParams;
  row('its own request: symbols, range, cache', `${tq.get('symbols')} ${tq.get('range')} ${j(ts.init.cf)}`, 'SPY,QQQ 1y {"cacheTtl":30,"cacheEverything":true}');
  const tbytes = Buffer.byteLength(JSON.stringify(r.body)) - Buffer.byteLength(strip(r.body, 'trend'));
  console.log(`     trend, added bytes, uncompressed: ${tbytes}`);
  row('added bytes under 800', tbytes > 0 && tbytes < 800, true);

  console.log('\n     session labels, and which closes are complete');
  for (const [label, clock, quote, state, want] of [
    ['pre-open, Friday 08:00 ET', '2027-01-08T08:00:00-05:00', '2027-01-07T16:00:00-05:00', `${D7} previous`, `596.5/521.5 true/true ${D7} []`],
    ['intraday 15:59',            '2027-01-08T15:59:00-05:00', '2027-01-08T15:44:00-05:00', `${D8} current`,  `595.5/520.5 true/true ${D7} []`],
    ['16:00, the close',          '2027-01-08T16:00:00-05:00', '2027-01-08T15:45:00-05:00', `${D8} closed`,   `596.5/521.5 true/true ${D8} []`],
    ['after hours 18:00',         '2027-01-08T18:00:00-05:00', '2027-01-08T16:00:00-05:00', `${D8} closed`,   `596.5/521.5 true/true ${D8} []`],
    ['Saturday',                  '2027-01-09T12:00:00-05:00', '2027-01-08T16:00:00-05:00', `${D8} previous`, `596.5/521.5 true/true ${D8} []`],
    ['holiday, 2027-01-01',       '2027-01-01T14:00:00-05:00', '2026-12-31T16:00:00-05:00', '2026-12-31 previous', '596.5/521.5 true/true 2026-12-31 []'],
    ['Monday after it',           '2027-01-04T11:00:00-05:00', '2027-01-04T10:45:00-05:00', '2027-01-04 current',  '595.5/520.5 true/true 2026-12-31 []'],
  ]) {
    r = await tsnap(clock, quote);
    row(label, `${tr(r).sessionDate} ${tr(r).sessionState} ${tr(r).changePct}`, `${state} 0.16`);
    row('  ...averages and through-date', avg(tr(r)), want);
    row('  ...Claude calls', r.calls, 0);
  }

  console.log('\n     exactly at an average is not above it');
  for (const [px, want] of [[595.5, 'false/true'], [595.51, 'true/true'], [520.5, 'false/false'], [520.51, 'false/true']]) {
    r = await tsnap(...noon, { price: { SPY: px } });
    row(`SPY at ${px}`, `${tr(r).above50}/${tr(r).above200}`, want);
  }

  console.log('\n     short histories (n counts today\'s forming bar)');
  for (const [n, want, why] of [
    [201, `595.5/520.5 true/true ${D7} []`, null],
    [200, `595.5/null true/null ${D7} []`, 'the 200-day average needs 200 completed closes; Yahoo returned 199'],
    [51,  `595.5/null true/null ${D7} []`, 'the 200-day average needs 200 completed closes; Yahoo returned 50'],
    [50,  'null/null null/null null []', 'the 50-day and 200-day averages need 50 and 200 completed closes; Yahoo returned 49'],
  ]) {
    r = await tsnap(...noon, { n });
    row(`${n - 1} completed closes`, avg(tr(r)), want);
    row('  ...reason, with the price kept', `${tr(r).price} ${tr(r).reason}`, `621 ${why}`);
  }

  console.log('\n     an empty daily bar');
  const empty = back => res => { const c = res.find(x => x.symbol === 'SPY').response[0].indicators.quote[0].close; c[c.length - 1 - back] = null; };
  const day = back => sessions(D8, 221).at(-1 - back);
  for (const [label, back, want, why] of [
    // 600 leaves and 570 / 420 join: (29775 - 600 + 570) / 50 and (104100 - 600 + 420) / 200
    ['inside both windows', 21, `594.9/519.6 true/true ${D7} [${day(21)}]`, null],
    // 500 leaves and 420 joins the 200 only: (104100 - 500 + 420) / 200
    ['inside the 200 only', 121, `595.5/520.1 true/true ${D7} [${day(121)}]`, null],
    ['older than the 200: not listed', 201, `595.5/520.5 true/true ${D7} []`, null],
    // mean(570..619) and mean(420..619)
    ['the latest completed session', 1, `594.5/519.5 true/true 2027-01-06 [${D7}]`, `Yahoo returned no close for ${D7}, the session before ${D8}`],
    ['today\'s forming bar: not a completed session', 0, `595.5/520.5 true/true ${D7} []`, null],
  ]) {
    r = await tsnap(...noon, { edit: empty(back) });
    row(label, avg(tr(r)), want);
    row('  ...reason', tr(r).reason, why);
    row('  ...QQQ untouched', avg(tr(r, 'QQQ')), `300/450 true/false ${D7} []`);
  }

  console.log('\n     what is missing is named, and the two requests fail apart');
  const NONE = why => j({ price: null, changePct: null, marketTime: null, sessionDate: null, sessionState: null,
    sma50: null, sma200: null, above50: null, above200: null, smaThrough: null, droppedNoClose: [], reason: why });
  const rest = ({ symbol, ...e }) => j(e);
  r = await tsnap(...noon, { edit: res => res.filter(x => x.symbol !== 'SPY') });
  row('SPY absent from the answer', rest(tr(r)), NONE('Yahoo returned no quote for SPY'));
  row('  ...QQQ whole', avg(tr(r, 'QQQ')), `300/450 true/false ${D7} []`);
  r = await tsnap(...noon, { edit: res => { delete res[0].response[0].meta.regularMarketPrice; } });
  row('no price: averages kept, above null', `${tr(r).price} ${avg(tr(r))} ${tr(r).reason}`, `null 595.5/520.5 null/null ${D7} [] Yahoo returned no quote for SPY`);
  for (const [label, fn, why] of [
    ['503',    () => new Response('{}', { status: 503 }), 'the trend quote request failed: spark 503'],
    ['throws', () => { throw new Error('network down'); }, 'the trend quote request failed: network down'],
  ]) {
    NOW = at(noon[0]); market = world(spark(noon[1]), true, fn);
    r = await hit(memKV(base()), '/market/snapshot');
    row(`trend request ${label}: both null, with the reason`, r.body.trend.map(e => e.symbol + rest(e)).join(), ['SPY', 'QQQ'].map(s => s + NONE(why)).join());
    row('  ...status / indexes / sectors whole', `${r.status}/${r.body.snapshot.filter(s => s.changePct != null).length}/${r.body.sectors.filter(e => say(e) === `${D8} current ${pct(D8, D7)}` && !e.reason).length}`, '200/11/11');
  }
  NOW = at(noon[0]); market = world(() => new Response('{}', { status: 503 }), true);
  r = await hit(memKV(base()), '/market/snapshot');
  row('sector request fails: the trend is whole', `${r.body.sectors.filter(e => e.price == null).length} ${avg(tr(r))} ${tr(r).reason}`, `11 595.5/520.5 true/true ${D7} [] null`);
  market = null;
}

globalThis.Date = RealDate; globalThis.fetch = realFetch; globalThis.setTimeout = realTimeout;

process.exit(reportVerdict({
  label: 'daily slot merge', comparisons: t.comparisons, failures: t.failures, minComparisons: 366,
}));
