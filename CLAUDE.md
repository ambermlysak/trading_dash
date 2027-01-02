# CLAUDE.md

Guidance for Claude Code (claude.ai/code) working in this repository.

## What this is

A two-page equity research terminal — a macro landing dashboard (`dashboard.html`) and a
per-ticker deep-dive (`index.html`) — with a single Cloudflare Worker (`worker.js`)
handling all API proxying, Claude calls and KV persistence.

## Where everything is

**This file is the rules, and it is deliberately small so it loads whole.** It reached
178 KB on 2026-09-02 — past what a session loads, so every session was working from a
silently truncated copy of its own rules. **Nothing was deleted**; the narratives moved
to `docs/history.md`.

| file | holds |
|---|---|
| **`CLAUDE.md`** (every session) | **the rules, the Worker invariants, the active gotchas, the commands** |
| `ARCHITECTURE.md` | data sources, design decisions, the two pages, build position |
| `worker-internals` skill | endpoints, the **KV key + TTL table**, cron, data sources |
| `long-screen` skill | Lanes A–F, move coverage, the macro regime |
| **`docs/history.md`** | **incident narratives, superseded values with their dates, and the measurement write-ups behind the rules below** |
| `docs/rules-evidence.md` · `docs/failure-modes.md` | rules 1–7 · the named failure modes |
| `worker.js` | **every constant, threshold, weight and anchor — the source of truth** |

---

## ⚠ Read this before writing any code

**These rules take precedence over any general platform or skill documentation where the
two conflict** — general guidance does not know this account's plan limits or this
Worker's history. **Each has already caused a failure here**, the first three *silently*.

### 1. Subrequest budget: 10,000 per invocation, one pool

Workers Paid: **10,000 subrequests per invocation** (`limits.subrequests` raises it),
**per invocation, not per chunk** — chunking inside one handler has never bought
anything. **IT IS ONE POOL, and this rule has been wrong in BOTH directions:** external
`fetch()` **and** `env.REC_LOG.get/put/delete` and every R2 / D1 / DO binding count
against the same 10,000. **Do not restore the two-bucket table, and do not write a
comment claiming KV reads are free of the cap.**

**THE CAP IS NOT WHAT STOPS FAN-OUT. YAHOO IS.** Firing 22 tickers at once gets the
**Yahoo crumb rate-limited**, which the plan change did not touch. So `/api/long/batch`
and `/api/premium/batch` stay **KV reads that make no outbound fetch**, "Load all" stays
**strictly sequential**, and the deleted KV queue that drained the premium sweep **stays
deleted**. A per-item `catch` that cannot tell "this item failed" from "the budget is
gone and every remaining item will fail" reports partial data as complete at any
ceiling. **`ctx.waitUntil` gets no budget of its own.**

**MEASURE, DO NOT ESTIMATE, AND QUOTE `capCost`.** `INSTR` wraps `globalThis.fetch` and
`instrWrapBindings(env)` wraps every binding; `instrMark()`/`instrSince()` bracket a job
and the result rides as `_instr`. **`capCost` = `extFetches` + `bindingOps`** is the
figure the 10,000 meters — `extFetches` alone understates the batch paths, which cost
**one KV read per symbol** (22 names = 22, not 0).

**`_instr` IS A COUNTER DELTA, NOT A PER-JOB TOTAL — concurrent jobs contaminate each
other.** On a firing dispatching more than one job (the normal case on the cron path) a
per-job figure is an **upper bound on the job and a lower bound on the invocation**.
**Quote a per-job `_instr` only for a job that ran ALONE, and say which case you are
in**; otherwise quote `invocationCapCost`, or **quote the DERIVATION instead of the
counter** (`collectMarketMood`: 16 ext + 3 bindings = **capCost 19**).

**KNOWN GAP — the Cache API** counts against the cap and travels over neither counter;
nothing uses it today (verified by grep) and `cacheApiCounted: false` says so. **Any new
binding, or the first use of the Cache API, must be checked against the
instrumentation's coverage in the same commit**, and **a zero count with
`measured: false` means "not instrumented", not "made no calls"**. **Instrumentation may
never break what it measures**: a failure degrades to a missing `_instr`, never a
missing briefing.

> [`docs/history.md`](docs/history.md) · [`docs/rules-evidence.md`](docs/rules-evidence.md)

### 2. The cron expression is a coarse wakeup — put no calendar logic in it

The trigger is `*/15 12-22 * * *`: every 15 minutes, UTC hours 12–22, **every day**. It
decides *how often we wake up* and nothing else — which day, date and job is decided in
`scheduled()`, in code, against Pacific wall-clock time. **Do not put a day-of-week,
day-of-month or month back into the expression.** It once ended in `1-5`, and
**Cloudflare's day-of-week field is 1-indexed with 1 = Sunday**, so that meant Sun–Thu:
no job ran on a Friday and a Claude briefing burned every Sunday, unnoticed for weeks
because a cron that does not fire logs nothing. **`2-6` would be correct today and is
still the wrong fix** — a cron expression's semantics are not testable from this repo
and `scheduled()`'s are (`node cron-gate.check.mjs`).

**The gate skips NYSE holidays, not just weekends.** `NYSE_HOLIDAYS` is derived from
`NYSE_HOLIDAY_TABLE`, so the gate and `GET /api/calendar/holidays` cannot disagree, and
runs through `NYSE_HOLIDAYS_THROUGH` = **`2027-12-31`**. **Extend it before the runway
runs out** — past that date every weekday reads as open and the dispatcher logs a
`WARN`. **Early closes are NOT modelled — a known, deliberate gap**: the NYSE closes
10:00am PT the day after Thanksgiving and on Christmas Eve, so the 11:30am PT midday
pulse runs post-close and describes a finished session as live.

**A job whose UTC hour falls outside the window silently does not run for half the
year**, because `scheduled()` dispatches on **Pacific** time while the trigger is
**UTC**. **Before scheduling anything, check the target Pacific hour in BOTH regimes:**

```
PT hour  →  UTC under PDT (-7)  |  UTC under PST (-8)     the window is 12-22
 4:00am  →  11:00  ✗ OUTSIDE    |  12:00  ✓   <- the early edge
 5:00am  →  12:00  ✓            |  13:00  ✓
 5:30am  →  12:30  ✓            |  13:30  ✓   print-tape BMO pass 1
 7:15am  →  14:15  ✓            |  15:15  ✓   post-open read (retry 7:30)
 2:30pm  →  21:30  ✓            |  22:30  ✓   print-tape AMC pass 2 — the last job
 3:00pm  →  22:00  ✓            |  23:00  ✗ OUTSIDE  <- the late edge
```

**The hour range is the ONE thing in this expression allowed to change.** It widened
`13-22` → `12-22` on 2026-09-01 for the 05:30 PT print-tape pass, which is 12:30 UTC
under PDT and would otherwise have silently not run all summer. `longarch.check.mjs`
§6e READS the range from `wrangler.toml`, asserts the three calendar fields are `*`, and
re-derives every scheduled PT hour against it in both regimes.

### 3. Encoding: declare `charset=utf-8` on every JSON response

The Worker emits UTF-8 and its strings carry `–`, `—`, `·`, `≥`, `×`. Served as bare
`application/json` the charset is unstated, and a Latin-1 fallback renders `E2 80 93` as
`â` — the mojibake that appeared in the econ-calendar notes. `json()` sends `JSON_CT`
(`application/json; charset=utf-8`), and so must every hand-built
`new Response(JSON.stringify(...))`. **The bytes were always correct; only the
declaration was missing** — never "fix" it by replacing the characters with ASCII.

### 4. CORS preflight: any custom request header must be allowlisted

**Adding a custom request header to either frontend is a two-file change.** The browser
CORS-safelists exactly four request headers (`Accept`, `Accept-Language`,
`Content-Language`, `Content-Type`); anything else makes the request "non-simple" and
the browser **will not send the real request** unless the preflight response names that
header in `Access-Control-Allow-Headers`. `CORS_ALLOW_HEADERS` is declared next to
`ALLOWED_ORIGINS`, built from `AI_SECRET_HEADER` so the check and the advertisement
cannot drift. **Add any new header there in the same commit that adds it to the client.**

Two ordering rules in `fetch()`: **`OPTIONS` is answered before the origin 403 and
before any gate** (a preflight carries no custom headers by definition, so a gate
running first would reject its own preflight — **never move a check above that block**),
and **the preflight response must carry `Access-Control-Allow-Origin`, `-Methods`,
`-Headers`, `-Max-Age` and `Vary: Origin`**. A disallowed origin gets a bare 403.

**curl cannot catch this class of bug, and neither can I without a browser.** Open
`cors-check.html` **in a browser** from an allowlisted origin. There a **401 or 429 is a
PASS**; only a `TypeError` with no status is a CORS block.

### 5. The spend gate: `/api/claude` is gone

**Never reintroduce a path where the caller supplies prompt text.** Rate limiting does
not help: one request at an open LLM proxy is already worth stealing. A caller may name
only a *task* and a *ticker* — `POST /api/ai/:type/:ticker`, types in `AI_TASKS`, whose
`build()` gathers its own data and assembles the prompt from a template in `worker.js`.
The ticker is regex-constrained because it is the only caller-controlled value reaching
the prompt. **If a task needs caller input, constrain it to an enum in the Worker.**

**A PAGE LOAD NEVER GENERATES A BRIEF (my decision, 2026-12-31).** Briefs are written by
scheduled runs and by explicit manual routes only; a load that finds one missing, stale or
incomplete serves what is stored and says so. **Never add a generate-on-read to any GET.**
This file used to say every Claude path was gated: a bare `GET /api/market/sectors` was not,
and `/api/daily` charged 1 for a run of 2 + N calls. **Everything that can start a call:**

| starts a call | control |
|---|---|
| scheduled jobs | trading-day gate, per-job stamps; **tallied, never capped** |
| `POST /api/admin/refresh-daily` · `-eod` · `-midday` | `admin:token` bearer; charged per call started |
| `POST /api/ai/:type/:ticker` (the ticker page) · `GET /api/earnings/:ticker` (the earnings button) | `aiGuard`, **rejects** |
| `GET /api/market/sectors?refresh=1` · `/market/week-ahead?refresh=1` | `aiGuard`, **rejects**; without `refresh=1` both are KV reads |
| `GET /api/market/scanner?refresh=1` (catalyst tags) | `maySpend`, **degrades**; the bare list has no tags and says `catalystsTagged: false` |
| `GET /api/watchlist/batch` — **the one GET sent on load that can**: a name with no stored verdict | `maySpend`, **degrades** |

`requireSecret` guards the KV writes: `POST`/`DELETE /api/analysis/:ticker` ·
`POST /api/watchlist/save` · `POST /api/log-rec`. **A GET added to either page's load path
joins the `LOAD` list in `daily-slots.check.mjs` §11 in the same commit.**

The `maySpend` paths degrade rather than reject **on purpose**: their *data* must reach
the page regardless. **The gate FAILS CLOSED** — with `AI_GATE_SECRET` unset every AI
path 503s, so **AI features stay dark until you set the secret after deploying.**

**Ceilings are denominated in CLAUDE CALLS, not requests, and the difference is 30×.**
`AI_RATE_PER_IP_HOUR` (40) and `AI_RATE_GLOBAL_DAY` (60) — **the global one bounds the
bill**, since rotating IPs defeats the per-IP one. `aiGuard` takes a `cost`;
`/api/watchlist/batch` passes the number of analyses it will queue, and a request whose
cost would breach a ceiling is refused **entirely**. **`maySpend()` INCREMENTS**, so call
it only once the handler knows it will spend. **None of this is authentication.**
**The caps are for on-demand calls only**: scheduled work is never charged or blocked by
them (`cronMaySpend` is gone) and is counted per job in `claudetally:{PT-DATE}:{job}`, read
at `GET /api/admin/claude-tally`. One briefing run is 42 calls at 40 names, 62 at 60. The
admin routes respect the daily cap but not the per-IP one.

```bash
# generate one, then set it on the Worker
node -e "console.log(crypto.randomUUID().replace(/-/g,'') + crypto.randomUUID().replace(/-/g,''))"
npx wrangler secret put AI_GATE_SECRET
```

Then paste the same value into `DASH_KEY` at the top of the script block in **both**
`index.html` and `dashboard.html`. It is sent as `x-dash-key`.

### 6. `DASH_KEY` is only live once it is pushed to GitHub Pages

Editing `DASH_KEY` in the working tree changes nothing the browser sees: the pages are
served by **GitHub Pages from the last pushed commit**, so the fix is `git push`, not
the edit. This has produced the same dead end twice. **Both frontends carry their own
copy and must be updated together.** Separate the two questions — the symptom is one
401 either way:

| Question | Test | Fix |
|---|---|---|
| Does the key match `AI_GATE_SECRET`? | `curl -H 'x-dash-key: …' …/api/earnings/AAPL?facts=1` → 200 vs 401 | repaste / rotate the secret |
| Are the right bytes deployed? | `curl -s <pages URL>/index.html \| grep -m1 '^const DASH_KEY'` | `git push` |

**`?facts=1` is the probe to use**: it passes the gate *before* `handleEarningsAnalysis`
decides not to call Claude, so it tests the gate at **zero Anthropic spend** (it still
costs one unit of `AI_RATE_GLOBAL_DAY`). **Never probe with `POST /api/analysis/:ticker`
or `/api/watchlist/save`** — they pass the gate by *writing KV*, so a successful test
corrupts a card or reseeds what the crons spend on. **A 503 rather than a 401 means
`AI_GATE_SECRET` is unset on the Worker** — a config fault, not a key fault.

> The symptom → cause table: [`docs/history.md`](docs/history.md)

### 7. A job that never runs produces no evidence — log every dispatch decision

`scheduled()` logs on **every** invocation, skips included, with the PT date, PT weekday,
holiday verdict and branch taken (`[cron] 2026-09-07 Mon 06:00 PT · not a trading day
(nyse-holiday) · branch=none`) — **a no-op that logs "Sat — skipped" is falsifiable;
silence is not.**

**`Promise.allSettled` discards rejections**, so a truncated run reports `errors: 0`
while dropping a third of its work — that is how `build13FIndex` shipped 16 of 20
managers. Fan-out goes through `allSettledCounted(promises, label)`. **When adding a
scheduled job or a fan-out: give it a branch name in the log line and a counted
`allSettled`.**

**Every cron job goes through `dispatchJob(ctx, name, env => job(env))`** (never
`() => job(env)`: that misses the job's own metered `env` and its Claude calls go
uncounted), which catches
and logs `!! JOB-FAILED !!` naming the job — **never write a bare
`ctx.waitUntil(job(env))` in `scheduled()`.** The cost: **invocation status and
`errors: 0` are NOT evidence that any cron job succeeded**, only that nothing escaped
uncaught. The evidence is the job's own **per-job KV stamp** plus a grep for
`!! JOB-FAILED !!` — which **only fires when a job REJECTS**, so it is a **positive
signal, never a negative one**.

> **THE GREP HALF HAS NEVER BEEN RUNNABLE.** Workers Observability returns **403 with a
> valid token** and no Observability-Read token is provisioned. **Do not write a
> verification step that greps for `JOB-FAILED` until one exists** — a standard nobody
> can execute reads, at a glance, as one that was.

**EVERY DEDUP STAMP IS GUARDED ON THE RUN HAVING ACCOMPLISHED SOMETHING.** Five jobs used
to stamp after a run that did nothing — a clean 200, no `JOB-FAILED`, **and** dedupped
out of the day. The key → guard table is in [`docs/history.md`](docs/history.md); the
four non-obvious thresholds are **`ok === N`, not `ok > 0`** (IV sweep — per-ticker
writes are idempotent, so a retry fills gaps), **NOT `filled > 0`** (forward-returns —
most days 0 filled is correct *and* complete; the incomplete signal is an unreadable
chart), **`written + skipped === N`** (move-series — `skipped` is a complete outcome,
`absent` is not), and **an infrastructure `error` blocks the stamp while a DOMAIN status
does not** (`no-options`/`no-iv`/`no-expiries` are facts about the ticker).

**A PARTIAL RUN WRITES BUT DOES NOT STAMP** (`market-mood`, `top3`): a finding over the
readable names is still a finding, and the key is rewritten whole so a retry replaces
rather than duplicates. A run where **every** item failed writes nothing.

**`data.eod.complete === false` IS A THIRD RENDER STATE, and the test is never
`!data.eod.complete`** — a record with no `complete` field predates 2026-08-12 and is a
**REAL** summary. Its timestamp assignment must be **unconditional**: skipping it left
the previous render's line in place, so a failed generation appeared as a timestamped
market-close report. **A stale value is a worse lie than a blank one.**

Three telemetry facts, each of which has already been misread as evidence:

- **`iv:` `src` IS LAST-WRITER-WINS.** Four writers share `iv:{TICKER}:{DATE}` and
  `recordIvSample` rewrites the body whole, so **an absent `src` means pre-2026-08-12,
  not `'api'`** and counting `src: 'sweep'` is not sweep coverage. **Sweep completeness
  cannot be measured retroactively and a raw `iv:` count is actively misleading** —
  2026-08-10 showed 35 samples against a 33-name watchlist on a day it never ran.
- **There is no cron execution history unless `[observability] enabled = true` is in
  `wrangler.toml`**, and **absence of cron lines in a tail is not evidence** — it is an
  unreadable instrument, read as evidence for two hours. It must be in the file, not the
  dashboard (`wrangler deploy` overwrites dashboard-set values), and the top-level
  `enabled` **seeds** `logs.enabled`.
- **`workersInvocationsAdaptive` IS SAMPLED — NEVER ARGUE FROM ABSENCE.**
  `sampleInterval` took the values 1, 1.6, 1.667, 2, 2.5, 2.8 and 10 inside one two-hour
  window. **A present row (with `sampleInterval` 1) proves that invocation happened; an
  absent row proves NOTHING, ever.** Always select `avg { sampleInterval }` beside what
  you count. Its `subrequests` field **excludes KV binding ops**, so it is not `capCost`.

> The stamp-guard and 9-day `iv:` tables: [`docs/history.md`](docs/history.md)

## Deploy & develop

```bash
npm install

# First-time setup
npx wrangler login
npx wrangler kv namespace create REC_LOG   # NOT `kv:namespace` (deprecated).
                                           # Copy the id into wrangler.toml

# Secrets (deployed environment)
npx wrangler secret put AI_GATE_SECRET      # REQUIRED — gates every AI + KV-write
                                            #   path; without it they 503 (fail closed)
npx wrangler secret put ANTHROPIC_API_KEY   # required — all Claude synthesis
npx wrangler secret put FRED_API_KEY        # macro release dates + DGS3MO risk-free rate
npx wrangler secret put FINRA_CLIENT_ID     # official short interest
npx wrangler secret put FINRA_CLIENT_SECRET
npx wrangler secret put ALPACA_KEY          # optional — real-time prices, news archive
npx wrangler secret put ALPACA_SECRET

npx wrangler deploy
npx wrangler dev      # local, port 8787 by default
npx wrangler tail     # live logs from the deployed Worker
```

**`wrangler dev` cannot see deployed secrets.** It reads `.dev.vars`, **gitignored**
and so absent on a fresh clone — the most common source of confusion when testing
locally. Without it: **no premium candidate strikes at all** (no `FRED_API_KEY` →
`riskFreeRate()` null → every BS delta **suppressed rather than computed at `r = 0`**),
**econ calendar FOMC-only**, **short interest on the labelled Yahoo estimate**, **every
Claude-backed card empty**, and **Market Mood rendering its house TEMPLATE sentence
rather than an empty card** (the verdict is rules-decided, so only the phrasing
degrades and `sentenceSource` reads `template` — the fallback working, and why the
Claude half of that job cannot be exercised locally).

To test those paths locally, create `.dev.vars` with the same key names as the secrets
above (`AI_GATE_SECRET`, `ANTHROPIC_API_KEY`, `FRED_API_KEY`, `FINRA_CLIENT_ID`,
`FINRA_CLIENT_SECRET`), one `NAME="value"` per line. FINRA credentials are also read as
`FINRA_API_KEY`/`FINRA_API_SECRET`, a `finraToken()` fallback for the older names.

After deploying, set `API_BASE` near the top of both HTML files to the Worker URL. The
HTML is hosted on GitHub Pages, and **opening it from `file://` no longer works** — that
sends `Origin: null`, which the Worker rejects along with every other absent origin.
Serve over http locally (`npx http-server -p 8123`); `http://localhost:*` and
`http://127.0.0.1:*` are allowlisted.

There is no build step. **Twenty-two check scripts** (`*.check.mjs`) cover `worker.js`.
Every one **prints computed vs expected** rather than asserting, and extracts what it
tests **from `worker.js` by source**, because every named export there must be a
function or `workerd` refuses to boot. **`longarch` and `printtape` also IMPORT the
default export**, which is the ES-module parse `node --check` cannot perform.
**`postopen` imports NAMED function exports** and installs its fetch stub and fixed
`Date` BEFORE the import, because INSTR captures `globalThis.fetch` at module load.
**`plan` imports NAMED function exports** too, and hands every engine call its clock.
**`channel` does both**, with its fetch stub installed before the import; given a directory
of saved Yahoo chart responses it also prints each one's full block.

Floors (each script's `minComparisons`): **138 / 31 / 28 / 35 / 13 / 30 / 70 / 36 / 75 /
144 / 287 / 87 / 113 / 366 / 116 / 235 / 246 / 862 / 234 / 763 / 511 / 153** for moves / long-fixtures /
cron-gate / instr-bindings / bs-delta / nd2 / lane-e / lane-f / sweep-universe / macro /
mood / swing / earnings-timing / daily-slots / analysis-shape / top3 / longarch /
printtape / postopen / plan / channel / chanscan — **4,573** (daily-slots 256 → 303 on 2027-01-01 with §16, the snapshot's sector moves, and → 366 the same day with §17, its SPY and QQQ averages, offline; daily-slots 139 → 256 on 2026-12-31: §11–§15 import the default export and drive the page-load GETs, the brief retries, the admin routes and the call tally on a fixed clock, offline, so its floor IS its fixed count; channel 348 → 511 and chanscan 146 → 153 on 2026-12-31 with the Channels board's fields, §10–§15 and the stored rows, offline; chanscan 131 → 146 on 2026-12-28 with the cap raised to 1000: the main world sits at CAP + 320 and every cap figure is read from `CHANSCAN_MAX_NAMES` in worker.js's source, plus §14, a 760-name universe below the cap, one exactly at it and one past it; sweep-universe 67 → 75 on 2026-12-28, §6–§7 rewritten for the server-first watchlist bootstrap, offline, so its floor IS its fixed count; channel 307 → 312 on 2026-12-24 with BARFIX `dropReasons` on the no-close cases, → 348 with §9, BARFIX through the real batch handler; chanscan 122 → 131 with §13, BARFIX in the scan; plan → 641 on 2026-12-23 with the null-session gap rule (b8da174, which left this list at 603) → 712 on 2026-12-24 with the BARFIX helper, §31, and → 763 the same day with the plan engine on a rebuilt bar, §32; chanscan 83 new on 2026-12-19, → 86 the same day with the 4-day walk-back, → 95 with the first-run evidence fields, → 115 with the manual run and → 122 when its cutoff moved to 2:00pm PT, offline on a fixed clock, so its floor IS its fixed count; channel 177 → 227 on 2026-12-17 and → 274 on 2026-12-18 with `droppedNoClose` (0b83033, which left this list at 227), then → 307 the same day with the chart indicator settings, offline, so its floor IS its fixed count; plan 219 new on 2026-12-15 and 219 → 281 → 359 → 387 → 432 → 490 → 496 → 533 → 603 on
2026-12-16, offline on fixed clocks so its floor IS its fixed count; analysis-shape
80 → 108 → 111 → 113 → 116 the same day, its new §8 importing the default export to drive the real batch
and analysis handlers; the last full run that day observed 3,584 with 3 failing, all
`earnings-timing`'s live tape; printtape 543 → 862 on 2026-09-03, the two-gate
restructure; daily-slots 55 → 138 and longarch 241 → 246 on 2026-11-13, the post-open
slot; postopen 234 new and daily-slots 138 → 139 on 2026-11-16, the post-open defects —
`postopen` is offline on a fixed clock, so its floor IS its fixed count). A full run on
2026-11-16 observed **2,952, 1 failing** — the failure is `earnings-timing`'s live-tape
section (`anchored entries 8/40 = 20.0%` against an >80% expectation, a property of
Yahoo's payload that morning, not of the code), identical before that day's changes. **CORRECTED 2026-11-13: four of these numbers were OBSERVED totals, not
floors** — swing 91/87, daily-slots 68/55, analysis-shape 99/80, top3 240/235, which is
why the stated sum was 2,593 against a real floor sum of 2,552. The list is now read
from each file's `minComparisons`; re-derive it the same way rather than transcribing a
run's output. The gap between floor and observed is mostly the two scripts that read
**live** data (`swing`, `earnings-timing`), whose floors are deliberately their FIXED
counts so a quiet tape reports a verdict rather than a false NO VERDICT. **Never raise
either to an observed total.**

`channel-backtest.mjs` is research, not a check, and is also outside the total: its
`--selftest` prints its own pass count.
`node iv-capture.fixture.mjs` is a nineteenth script, deliberately outside that total,
and **`postopen.verify.mjs` / `postopen.crosscheck.mjs` are a twentieth and twenty-first
for the same reason**: both hit the live tape and the live clock, so neither can be a
gate. `postopen.verify.mjs` drives the real `scheduled()` at a chosen PT instant and
prints the whole record plus the prompt — **its `_instr` OMITS the Anthropic call**, which
it answers above the INSTR wrapper, so its `extFetches` is Yahoo only (that is how the
2026-11-13 "ext 3, capCost 10" figure undercounted); `postopen.crosscheck.mjs` re-reads the same
quantities from `v8/finance/chart` and recomputes the regression channel from a SECOND
implementation, so the numbers are checked against something other than the code that
produced them.

**`node --check` IS NOT A SUFFICIENT PRE-DEPLOY PARSE.** `worker.js` is an ES module
and `node --check` parses it as CommonJS, so it has returned exit 0 twice on a file
`workerd` would refuse to boot.

```bash
node --check worker.js         # NOT sufficient on its own
node cron-gate.check.mjs       # imports worker.js as an ES module — the cheap one
npx wrangler dev               # the real workerd startup validation
```

Three rules for the checks themselves: **a check that goes red on the calendar is worse
than no check** (any fixture compared against a freshness window gets a **relative**
timestamp); **a fixture must rebuild the CALL'S clock, not just its bars** (the hour is
an *input*, and when a heading claims a symmetry, count the assertions on each side
before believing it); and **`mood.check.mjs` uses a brace-matching `grabConst`** — copy
that version for any table holding prose.

> Per-script detail and the fixture incidents: [`docs/history.md`](docs/history.md)

## Architecture

### Worker invariants

**Every line here is a contract a session can violate in a single edit.** The annotated
originals, with the incident behind each, are in [`docs/history.md`](docs/history.md);
endpoints, the KV key/TTL table and the cron schedule are in `worker-internals`.

**Cost and Claude calls**

- `capCost` = `extFetches` + `bindingOps`; `extFetches` alone understates the long
  screen. `yahooSparkCloses` takes 20 symbols/request — `ceil(N/20)` fetches
- Never read `content[0].text` — Opus 5 thinks by default and slot 0 is `thinking`
- **`claudeText()` cannot tell a complete answer from a truncated one.** Use
  `workerClaude(…, { raw: true })` and check `stopReason === 'max_tokens'` wherever a
  cut-off answer would be stored or rendered as finished prose
- `max_tokens` caps thinking + answer together, not the answer alone

**Data honesty**

- IV is carried as **percent**; `bsDelta` takes **decimals**
- `ivRank` is null until 60 days of history exist, and nothing stands in for it
- The risk-free rate is FRED `DGS3MO`, **suppressed and never defaulted**
- SEC EDGAR needs a real contact email in `SEC_UA` or it 403s everything; verify every
  CIK against EDGAR before adding it to `SUPER_INVESTORS`
- Option-strategy gates are relative, never absolute; provenance badges are derived by
  `setBadge()`, never authored
- **Market Mood's states are decided by rules**; Claude may only rephrase the verdict,
  and `sentenceSource` says which the reader is seeing
- **`meta.chartPreviousClose` IS NOT THE PRIOR CLOSE ON A *RANGED* SPARK** — it is the
  close before the RANGE begins. Measured 2026-11-13 at `range=3mo`: NVDA reported
  225.30 against an actual prior close of 166.19, a **35.6%** error that renders as an
  overnight gap. On a `range=1d` CHART it *is* the prior close, which is why
  `generateDailySnapshot` may read it and `yahooSparkQuotes` may not; the latter takes
  `pairs[n-2]`. Same field name, two endpoints, two meanings. Spark's
  `regularMarketChangePercent` is **already a percent**; `quoteSummary.price`'s
  identically-named `{raw}` is a **fraction** and is ×10000 at every call site
- **PAGES TAKE SECTOR PERCENTS FROM `/api/market/snapshot`'s `sectors`, NEVER FROM
  `market:sectors`** (2027-01-01). The generated read is written at 06:00 PT, before the
  open, so its `changePct` is the PREVIOUS session's move all day: it is commentary with its
  own written time. `sectors` is price data: always eleven entries, a missing figure is null
  with a `reason`, and `sessionState` (`current`|`closed`|`previous`) with `sessionDate` says
  whose move it is. **Show a `previous` move under its date, never as today's.** The prior close
  is found by DATE, never by position
- **THE SNAPSHOT'S `trend` (SPY, QQQ) IS DECIDED IN THE WORKER** (2027-01-01): the page prints
  `sma50`/`sma200` and reads `above50`/`above200`, never re-deriving them. Completed sessions
  only, through `smaThrough`; exactly at an average is NOT above it; null means unknown, never
  false. An empty daily bar is dropped and listed in `droppedNoClose`. **It has its own spark
  request so it and `sectors` fail apart; do not merge the two**
- **A LEVEL PRINTED BESIDE A VENDOR PERCENTAGE MUST BE PRECISE ENOUGH TO RECONCILE.**
  The percentage is computed from unrounded values, so `toFixed(2)` on the level puts
  two figures side by side that no longer agree: `^TNX` printed *"now 5.13 … prior close
  5.10 … +0.47%"*, from which a reader derives +0.59% and concludes one of the three is
  wrong. None was — two decimals is lossy on a quantity trading in thousandths.
  `postOpenLevel()` is 4dp with trailing zeros trimmed, so 7521.83 is unchanged and
  5.127 reconciles
- **…AND FROM 2026-11-16 THE POST-OPEN PROMPT CARRIES NO VENDOR PERCENTAGE AT ALL.**
  Precision was not the whole defect: the 07:15 body printed *"VIX is 21.48, +11.36%"*
  beside a 19.3 prior close (= +11.30%), and a live probe that morning found Yahoo's
  `regularMarketChangePercent` off its own printed price and prior close by > 0.005 pt
  on **4 of 63** symbols (^VIX, SI=F, SMR, CEG — up to 0.175 pt). **Every percent handed
  to the model is derived by `postOpenPct` from the exact price and prior close printed
  beside it** (4dp levels, 2dp percent), for every index, future, sector, watchlist and
  named symbol; `vendorChangePct` survives on the quote for diagnosis and never reaches
  the prompt. `postOpenReconcile` re-derives all of them and records failures above
  `POSTOPEN_RECONCILE_TOL` (0.005); `postopen.check.mjs` §1 fails on one

**KV records**

- Do not declare a local `const TTL` — `TTL` is a module-level table
- **`/api/daily` is FOUR KEYS merged at read time** (`daily:snapshot` · `daily:postopen`
  · `daily:midday` · `daily:eod`). A run writes its own slot and may clear a sibling
  **only** on a PT-date rollover, via `purgeStaleDailySlots()` — never restore an
  unconditional `delete('daily:eod'/'daily:midday')`. All four carry `ptDate`; absent
  `ptDate` **and** unusable `ts` means STALE, which regenerates. **A NEW SLOT JOINS THE
  PURGE'S KEY ARRAY IN THE SAME COMMIT THAT CREATES IT** — a slot the rollover does not
  know about renders yesterday's reading under today's date, which is the failure the
  purge exists to prevent, reintroduced by omission
- **The purge runs only for a new TRADING day, after that day's briefing is written**
  (2026-12-31): a forced Saturday run deleted Friday's three other records. Neither brief
  writer puts a placeholder over a complete or unreadable record
- **`GET /api/daily` is a READ**: no Claude call, no KV write, no `waitUntil`.
  `snapshotStale` is the 12h rule, `null` with no briefing stored; the other slots are served
  either way
- **SCHEDULED BRIEFS GET THREE ATTEMPTS** (`BRIEF_TICKS`: 06:00/06:15/06:30 and
  13:15/13:30/13:45 PT), stamped in `briefrun:{slot}:{PT-DATE}` **before** the work. **A retry
  writes the brief only**; the verdicts and sector read run again only if no earlier attempt
  reached them (`fanoutStartedTs`). The third ticks are dispatched beside the branch chain
- **`market:sectors` is kept 2d and stale at 4h**, so a reader that needs a fresh record tests
  the age itself: Radar does (4h), the post-open read tests the PT date
- **`daily:postopen` — the 7:15am PT post-open read (schema 1, 2d).** A SECOND READING
  of the morning, never a replacement: it READS `daily:snapshot` and must never write
  it. `body · ts · dataAsOf · complete · baseline · ptDate · reason · inputs · _instr`.
  **`dataAsOf` is the freshest CASH-index `regularMarketTime`, not the run time** —
  futures quote overnight, so a futures timestamp would mask a dead cash feed.
  **`ts` is ALWAYS the real write time and never a `ts: 0` sentinel**, because the dedup
  carries a content term (`complete === true && ptDate === today`) instead; a refusal is
  a servable record AND a retryable one. **A SNAPSHOT OLDER THAN 06:30 PT IS A REFUSAL,
  NOT A DEGRADATION** — a pre-open price narrated as a post-open reading is wrong about
  which session it describes — and the refusal fires BEFORE the Claude call, so it costs
  nothing. `baseline` is `'06:00'` or `'none'`; `'none'` means today's briefing record
  was absent and the body must say so rather than compare against yesterday. A down
  source is NAMED in the body with `complete: false`, never replaced by a fallback.
  **`detail{}` (2026-11-16, ADDITIVE — schema stays 1, no field renamed)**:
  `{ movers:[{ticker,changePct}], levels:[{ticker,price,z,state}], plan:[{id,kind,item,
  claim,verdict,evidence}] }`, absent only on the two no-data refusals.
  `inputs.movers`/`inputs.atLevel` ARE `detail.movers.length`/`detail.levels.length`. A
  plan item the model did not score has `verdict: null`, **never a defaulted
  `'untested'`** — "not scored" and "judged untestable" are different facts
- **THE PLAN IS WHAT THE 06:00 RECORD SAYS, ITEM BY ITEM.** `postOpenPlanItems` extracts
  the list mechanically (tape expectations, levels named with a level word, sectors
  named, opportunity, avoid) from `headline`/`open`/`opportunity`/`avoid` and nothing
  else; the model returns exactly one verdict per id. The 2026-11-16 body scored
  "financials and energy" as a contradicted plan item the 06:00 text never named — that
  came from the **06:03 sector read**, which is a separate source, labelled "since the
  06:03 sector read", and never a plan item
- **`inputs.unsourcedNumbers` IS RECORD-ONLY.** `postOpenAudit` checks every numeric token
  in the body against the DATA half of the rendered prompt (not the payload object, which
  carries the unprompted vendor percent) plus an explicit allowlist (dates, the as-of and
  session clocks, gate constants). It changes neither `complete` nor `phase` until a week
  of live runs shows its false-positive rate. **Blind spot: it compares magnitudes, so a
  sign-flipped payload number passes.** Length/sentence/style limits are likewise
  recorded (`bodyChars`, `bodySentences`, `style`), never refused. **A sentence that
  starts with a digit does not split in the consumer's fold** (`/(?<=[.!?])\s+(?=[A-Z"'])/`)
- **`analysis:{TICKER}`: never read the key directly — go through
  `readAnalysisRecord()`**, or a legacy record reads as unanalysed and re-spends. Core
  `rating · confidence · recommendation · drivers[] · summary`; `factors{}`/`thesis` are
  synthesis-only and **omitted, never nulled**. Both writers also require
  `changedSince`/`basisAfterStop` (2026-12-15) — **outside** the `ok` core, since older
  records lack them. **Both prompts take price context from `tickerEvidence()` and the
  prior call from `analysisPlanContext()`** — do not re-add a writer-local copy, and never
  label `computeSR`'s output *Support*/*Resistance* in a prompt (it is the 20-session
  low/high; the wire names `support`/`resist` stay). **In the prompts the 20- and 5-session
  ranges are COMPLETED sessions only**, with today's forming bar on its own line; the wire
  and the watchlist batch keep their own `computeSR`, forming bar included. Any level added
  to a prompt joins the `levels` list in the same commit, or `levelUnsourced` flags a call
  for citing it. **Each SMA carries its direction over
  the last 5 COMPLETED sessions** (`SMA_DIR_SESSIONS`, flat under `SMA_DIR_FLAT_PCT` 0.1%).
  **The relative-volume figure is the last COMPLETED session's and carries its date**:
  undated, the model read it as today's and used it to dismiss today's move; mid-session the
  prompt also says today's volume is not supplied. **Yahoo's `debtToEquity` is a PERCENT**: label it so in every prompt. The `flags{}` sit beside the rating
  and **never alter it**. A check that lifts `readAnalysisRecord` by source must also lift
  `ANALYSIS_BASIS_AFTER_STOP`
- **A REBUILT DAILY BAR COMES FROM YAHOO'S OWN HOURLY BARS OR IT DOES NOT EXIST (BARFIX, 2026-12-24).** `barfixForChart` / `barfixRebuild` fill an empty daily entry only when every bar of that day's PUBLISHED regular session (`meta.tradingPeriods`; fallback `BARFIX_MIN_HOURLY_BARS` 6, recorded) is present, and only when the same response rebuilds the nearest intact daily dates (`BARFIX_SELFCHECK_DATES` 3) within `BARFIX_TOL_PCT` (0.25%) on high, low and close; otherwise nothing is rebuilt for the ticker and the reason is recorded. **Volume on a rebuilt bar is null — never the hourly sum** (26–37% short). **No fetch when nothing is wanted**: a normal day costs what it cost before. One hourly fetch per ticker per request or job (a caller-owned cache), one attempt. **Cost:** +R external fetches, R = names with an empty session in the window — the batch (`2N + ceil(N/20)` → `+ R`; 15 names: 31 normal, 46 with all 15 rebuilt), the scan (`+ R` ≤ S; ≈ 263 → ≈ 463 at R = S = 200) and each writer call with an open plan (`+1`). `channelParams` on the batch envelope carries `barfixMinHourlyBars · barfixTolPct · barfixSelfCheckDates · barfixStopBandPct · barfixMaxRange`. Every rebuilt bar carries `provenance` (`closeSource` `previousClose`|`hourly`, the dates checked, the worst diffs). Design: ARCHITECTURE.md *"Rebuilding an empty daily bar"*; evidence: `docs/history.md` *"The empty daily bar"*.
- **`plan:{TICKER}` IS CODE'S, THE RATING IS THE MODEL'S — never merge them.** Plan state
  (open/stopped/closed/unknown, the stop, the breach) is decided by the pure plan engine
  with no model judgment, and **nothing may override, cap or rewrite a rating from it** —
  a stop-out does not by itself turn BUY into HOLD. It lives in its own key because
  `analysis:`'s 2d TTL loses a Friday record by Monday; `PLAN_TTL` is 90d, refreshed on
  every write. **A stop may tighten and never loosen**, at most once per PT date and
  **never while the session is trading** (`planMayRatchet`: pre-open, or post-close from
  that day's completed bar — a stop tightened at 11am was tested against that morning's
  low and fabricated a stop-out); issue and re-entry are exempt. The breach scan reads bars **after `checkedThrough`** only — re-testing every bar
  since issue against a tightened stop fabricates a breach. Missing bars are
  **`unknown`, never `open`** — and that includes a session whose chart entry has NO CLOSE
  (`planNullSessionsFromChart`, 2026-12-23): the cursor stops before it, the reason names
  it, later sessions are still scanned, and a breach past it carries `breachUntested`. **Since
  2026-12-24 the two writers first try to REBUILD that session (`analysisBarfix`, one hourly
  fetch after the plan record is read)**: a rebuilt bar decides the stop unless its tested
  figure is within `BARFIX_STOP_BAND_PCT` (2%) of the stop, either side — then `unknown`,
  never called — and a call decided on one carries `breachRebuilt` / `rebuiltTested`. The
  rebuilt bars join the PLAN's bars only; the evidence the model reads is unchanged. **Nothing purges the key** and no POST/DELETE route can
  reach it; only the two analysis writers write it. Stop = `refClose` ∓
  `PLAN_STOP_ATR_MULT` (2) × ATR14 of completed sessions, a width nothing has calibrated.
  **`refClose` is the last completed close (`refKind: 'close'`), except for a plan issued or
  re-entered MID-SESSION, where it is the price the prompt showed (`'live'`, `refPt` = the
  issue date).** The cursor still starts at the last completed session, never at `refPt`.
  `lastCall.refClose` stays a completed close. Shape (schema 1):
  `schema · side · state · issuedPt · issuedInSession · refPt · refClose · refKind · atr14 · stop ·
  stopBasis · stopReason · checkedThrough · ratchetPt · stopHistory[≤10] · reentry ·
  priorStop · superseded · breachPt · breachExtreme · breachClose · breachPartial ·
  closedThrough · breachUntested · breachRebuilt · rebuiltTested · rebuildFailed · closedReason · closedPt · unknownReason · evaluatedPt · updatedTs ·
  lastCall · prevCall`. Transitions and gaps: ARCHITECTURE.md *"The plan record"*
- **THE PRIOR CALL IS READ FROM THE PLAN RECORD, NEVER FROM `analysis:`** (2026-12-16).
  `lastCall` `{rating, recommendation, changedSince, basisAfterStop, ptDate, refClose, ts}`
  is the newest call; `prevCall` is the newest from an **earlier PT date**, so a same-day
  second write still shows the previous day's. Every analysed ticker has a `plan:` record;
  a HOLD with no history is `state: 'none'`. **Do not raise `ANALYSIS_TTL` to solve a
  weekend gap**: its 2d is the watchlist's spend gate
- **THE ISSUE-DAY RULE.** A plan issued or re-issued mid-session (`issuedInSession`,
  decided by `planSessionInProgress` from `tradingDayStatus` + `ptMinutesOfDay`) never
  tests that day's low/high. While that session trades, the LIVE PRICE is tested; the first
  evaluation after its bar completes, however many days later, tests its **CLOSE**, once. A
  close through is a breach dated the issue day, `closedThrough: true`; a missing issue-day
  bar is `unknown`. Issued pre-open, the whole day counts. **Issued or re-entered AFTER THE
  CLOSE, no part of that day is ever tested**: `checkedThrough` starts at the issue date,
  by rule and not by looking for the bar, which Yahoo can omit that evening and return by
  morning
- **A FAILED `plan:` READ IS NOT "NO PLAN".** The writers then store no plan at all, or a
  KV blip would replace a live stop with a fresh one. On the wire (`planWire`): `null` = no
  key; a bare `{state:'unknown', reason}` = unreadable; otherwise the stored plan, **as of
  `asOf`** — no endpoint re-tests it, so a stop hit since the last write still reads `open`
- **The six flags** beside a rating, none of which alters it or is fed back to the model:
  `reentryUnexplained`, `levelUnsourced[]`, `levelMislabelled[]` (a price beside the wrong
  supplied label, in the recommendation OR the summary), `stopInCall`, `confidenceScaleSuspect`
  (confidence ≤ `ANALYSIS_CONFIDENCE_SUSPECT_MAX`; the number is stored as returned) and
  `counterTrend` (BUY below both SMAs, SELL above both, **decided from the price and SMAs as
  PRINTED in that prompt**, so it cannot contradict it;
  **omitted, not false**, without a 200D SMA).
  **Stop-out rules render only when the plan is stopped** (`analysisPlanRules`): no other
  prompt may contain "outcome" or "stopped out". `schemaEra: 'canonical-plan'` names records carrying them
- **Both writers fetch `range=2y`**: 1Y momentum needs 253 bars and `1y` returns ~251.
  **Cost**: nightly **capCost 9 per ticker** (ext 4 + bindings 5), 540 at the 60-name cap;
  watchlist batch `2N + 1` KV reads, **31 at 15 symbols** (was 16), ext `2N + ceil(N/20)`
- `moves:`, `mood:state`, `radar:`, `top3:`, `incomerow:`, `printtape:`, `plan:` schema checks
  stay **strict equality**; `calib:pooled` lives in the cron and must never move
- **A REFUSAL IS A DISTINCT STATE FROM AN EMPTY RESULT**: radar returns
  `candidates: null` and **never caches a refusal**, `top3`'s `entries: []` means the
  gates ran and nothing survived while absent means it did not run, and income returns
  `entries: null`

**Prefix discipline — a scanned prefix must not read a sibling as a ticker**

- `ivsweep:last` outside `iv:`, `top3sweep:last` outside `top3:`, `chanscansweep:last` outside `chanscan:`, `morningrows:last`
  outside every scanned prefix, `printtapeday:` outside `printtape:`
- Income rows are **`incomerow:`**, never `income:`; `longarch:` and `long:` are
  **disjoint**, which is why the archive is not `long:{TICKER}:{DATE}`
- **`income:tickers` is NOT a sweep universe** — `sweepUniverse()` reads
  `watchlist:tickers` and nothing else; folding the sleeve in enlarges three cron sweeps

**Freshness vs retention — always two different questions**

- **`LONG_ROW_TTL` 7d vs `LONG_FRESH_MS` 4h. Never raise freshness to "match"
  retention.** Retention outlives the weekend/holiday gaps the writer's own schedule
  creates; freshness decides the stale badge, the cache hit and the sweep's reuse gate.
  Three guards keep an aged row out of anything that ranks or scores: `top3Sweep`'s 4h
  non-`error` reuse gate, `top3Rank` dropping any row whose PT date is not today, and
  `readLongRow` retiring any row whose schema is not `LONG_SCHEMA`
- **A `status: 'error'` long row IS banked — a refusal is a finding — but NO PATH MAY
  TREAT ONE AS A SATISFIED CACHE.** The no-param path falls through to the refetch;
  **`?cached=1` is the one exception and must stay one**, being a no-fetch promise
- **THE YAHOO CRUMB HAS RETENTION AND NO FRESHNESS TERM.** `CRUMB_KV_TTL` 2d, reused
  **whatever its age**, because every 401/403 path re-acquires — a stale crumb
  self-corrects, a missing one guarantees a cold acquire. Those paths must call
  `getYahooCrumb(env, { force: true })`, which skips both caches and **overwrites** KV;
  `force` must appear **nowhere else**
- **A CRUMB FAILURE MUST CARRY WHAT YAHOO SAID.** Both acquisition strategies once
  swallowed their response (`if (r.ok)` plus a bare `catch (_) {}`), so every failure
  read as the one string *"all strategies exhausted"* and **the HTTP status was never
  captured anywhere** — not in KV, not in a log, so **not in a `wrangler tail` either.
  The instrument was missing, not the log line**, and that is why the two 2026-09-02 BMO
  passes are permanently unanswerable. `attempts`/`note()` now record each strategy's
  status into the warn **and** the throw, and the print-tape scan keeps the message
  instead of discarding it with `.catch(() => …)`, so `scanReason` in
  `printtapeday:{PT-DATE}` answers the question **durably**. It is **diagnostic only** —
  every push is unconditional, `note` cannot throw, and nothing reads it back as control
  flow. `no-status` means the response carried no `status`; it is **not** a 0
- **`TOP3_TTL` (7d) and `TOP3_SERVE_WALKBACK_DAYS` (5) are separate bounds; neither
  works alone.** **`readTop3` serves the NEWEST SURVIVING record**, unmodified and with
  no `served` marker. A KV throw ABORTS the walk; a schema mismatch reads as absent and
  the walk CONTINUES
- `premium:` and `mood:state` freshness and retention must not be equal either
- `/api/long/batch` is **`N + 2`** binding ops on the top3 hit path, at most **`N + 7`**
  on the miss — macro and `top3` are read in the envelope, never per row

**Sweeps and the cron**

- `scheduled()` gates on the Pacific trading day before dispatching
- **The IV sweep's unconditional overwrite IS the sampling design** — one sample per
  name per day at 13:15 PT. **Never add `skipIfPresent` to the cron path**
- The top-3 and 7am sweeps are **strictly sequential** — Yahoo crumb rate-limiting, not
  the cap. **`refreshLongTicker` does not throw on a Yahoo failure**; it returns
  `{ok:false, status:'error'}`, so a `try/catch` alone would stamp a broken run out of
  the day
- **The 7:00am PT `collectMorningRows` job RANKS NOTHING** — never `collectTop3`,
  `top3:{PT-date}` or `top3sweep:last`. That dedup is a PT-date compare, so a 7am stamp
  would make the 1:15pm firing skip and replace the day's post-close ranking with one
  priced off opening spreads. Own stamp `morningrows:last`; `h === 7 && m < 45`
- **The 7:15am PT post-open read is dispatched OUTSIDE the `if/else` chain**, on its own
  `postOpenDueAt(h, m)` test — the print-tape precedent, for the same structural reason
  and not as a stylistic echo. Its window `07:15–07:44` is a strict SUBSET of
  morning-rows' `h === 7 && m < 45`, so an `else if` placed after that branch is
  **unreachable code** whose only symptom is a permanently absent slot. Folding it INTO
  that branch is the other trap: it would tie this job to a window already widened once
  (30 → 45 min on 2026-09-02) for unrelated reasons. The decision is appended to the
  `[cron]` line (`branch=morning-rows + post-open-read`), so a missing read is
  falsifiable. **It shares the invocation with morning-rows' ~800-capCost sweep, so no
  per-job `_instr` from a normal firing is a measurement** — quote the derivation,
  `ceil((23+K)/20) + ceil(N/20) + 1` external (K ≤ 2 named tickers, so always 2 for the
  market half) and 7–8 bindings = **capCost 12–13 at N=40** (live 2026-11-16 ran ALONE —
  morning-rows had already deduped, `invocationCapCost` 12 = `capCost` 12 — at ext 5 ·
  bind 7) and **13–14 at the 60-name `sweepUniverse` cap** —
  0.14% of the 10,000. The 2026-11-13 "capCost 10–11" omitted the Anthropic call.
  **It touches NO crumb**: both spark pulls are the unauthenticated v7 endpoint, chosen
  deliberately because this is the hour whose crumb acquisition failed on 2026-09-02
- `longarch:{TICKER}:{PT-DATE}:{SLOT}` is written by the **cron sweeps only** — a
  fixed-clock write is a daily series, an on-demand one a record of what someone opened.
  The SLOT names when the snapshot was taken, the row's `ts` when its data was computed,
  and a reused row legitimately disagrees. Served verbatim, forward only

**`printtape:` — the rules that make the record honest**

- **NEVER COMPARE AN ACTUAL AGAINST A CONSENSUS FROM A DIFFERENT QUARTER** — same
  period-end date by **string equality**, or the unmatched half is
  `{status:'not-published'}`. The PRE-BANKED quarter NAMES the quarter; it does not
  relax the gate
- **`tape` is a PAIR of windows and the verdict reads `tape[tape.usedWindow]`** — the
  freshest by `quoteTime`, **re-derived after every merge, never carried**, nothing
  hoisted to the top level. **`consensusSource` and `consensusBankedTs` answer DIFFERENT
  questions**: a bank was *taken* vs where **this record's** figures came from
- **THE TEST IS TWO GATES AND `stage` IS THE ANSWER (schema 3).** Gate 1 — EPS beat AND
  the used window sold it — is free and structured; gate 2 is the revenue beat. `stage` ∈
  `not-run` · `refused` · `agree` · `candidate` · `divergent`, and **`divergent` is DERIVED
  from it, never assigned**: `printTapeStage` is the only decider and the job's
  `applyStage` the only assigner. **A `candidate` IS A FINDING, NOT AN ABSENCE** — it is
  not `printTapeComplete` and it does carry over. **`null` is still a REFUSAL, not a "no."**
  Measured on AVGO 2026-09-02: the revenue actual is not obtainable from Yahoo inside this
  feature's window at all (absent 14h after the print, NVDA's absent six days), so a single
  five-input test could only ever refuse
- **THE STAGE IS RE-DECIDED TWICE PER RECORD — after `mergePrintTapeRecord` AND after the
  release read** — because each supplies inputs the previous decision did not have. A stage
  that outlives its own cause is the defect schema 3 is downstream of
- **ONE Claude call per ticker per report, reaching BOTH halves.** It runs for a
  `candidate` or a `divergent` (not divergents alone — that was almost never reachable),
  gated on the **`releaseRead` stamp, set only when the model ANSWERED**, so a ceiling
  rejection stays retryable and an empty answer is never re-asked. **A model-extracted
  revenue passes three gates before it is believed**: a null guard, a units cross-check
  against the model's own `revenueValueText`, and a 4× plausibility band against the same
  quarter's consensus. **Its citation is resolved BY INDEX from the numbered coverage
  block — never from a URL the model wrote**
- **YAHOO IS THE LATER CROSS-CHECK, NEVER AN OVERWRITE.** A release figure stands; a Yahoo
  figure past 1% becomes `revenueConflict` carrying BOTH numbers. The gap-fill runs one way
  only — a Yahoo actual that landed first is never displaced
- **The carry-over reads YESTERDAY'S DAY INDEX, never a re-scan** (Yahoo rolls
  `earningsTimestampStart` forward within a day); a carried name with no `earningsTs` is
  REFUSED, and **`prevTradingDay`/`nextTradingDay` skip NYSE holidays**. **It appends its
  own entry to the REPORT DAY'S index whenever it SCREENED anything**, carrying
  `written:[tickers]` — AVGO's real 2026-09-02 index had both morning passes at
  `scanOk: false` and was answered the next morning, and with no entry a report day reads
  as one whose scans simply failed. **`scanOk` there is the prior-index read, not an
  eligibility scan** — the carry-over runs none

### Feature records and the two skills

**`printtape:` · `GET /api/income/*` · `GET /api/radar` · `top3:{PT-DATE}` ·
`long:`/`longarch:` · the Yahoo crumb** each have their own constants and gates, and
**the invariants above carry every rule from them a session can break in one edit.**
TTLs, schemas, endpoint gates and the cron schedule are in **`worker-internals`** —
**load it before editing any `/api` endpoint, KV key, cron job, sweep or external data
source**; it also holds Yahoo crumb auth, `bsDelta` and the FRED risk-free rate, SEC
EDGAR insider and 13F indexing, FINRA short interest, `primeTabs()` cost and the sweep
universe's refusal contract. **Load `long-screen` before touching `longRow()`, any lane
builder, `attachCoverage`, `expectancyFrom`, `probBeyondBreakeven`, `collectMoveSeries`,
`collectMacroState`, or the Long tab rendering** — it holds Lane F's direction inversion
(coverage is the probability of the WIN, the opposite of every other lane), Lane E's four
gates and tail split, Lane A's coverage refusal, the `moves:` schema-2 pair shape and
`macroRegime`'s sign convention.

Every threshold, weight and anchor (`TOP3_ANCHORS`, `TOP3_WEIGHTS`, `PRINTTAPE_PASSES`,
`RADAR_MIN_*`, `INCOME_*`) is declared at the top of its feature's block in
**`worker.js`**, the source of truth; the why is in
[`docs/history.md`](docs/history.md). **Do not restate a constant here** — a number
copied into this file can disagree with the Worker.

### Frontends

**Tab contents and the per-ticker card map are in `ARCHITECTURE.md` (*"The two
pages"*)**; below is only what a session can break in one edit.

`dashboard.html` has **six tabs**, deep-linkable by hash (`#market` default · `#midday` ·
`#scanner` · `#watchlist` · `#sectors` · `#long`; `#premium` → `#long`). `switchTab()`
only lazy-loads a tab whose data is still empty, and Sectors and Scanner use
stale-while-revalidate, so **no tab requires a click to show data**. **The Long tab is
the only one that fetches on interaction: expanding a row spends the subrequests.**

**The Swing column** is an OLS channel over the last `SWING_REG_BARS` (30) **completed**
daily closes, σ being the **standard error of the regression** — the spread of the closes
about the fitted line, *not* the stdev of the closes. **The Worker decides the signal**
and ships `swingThreshold`/`swingBars`; **the page never compares `swingZ` to a number of
its own.** Today's forming bar is excluded until the 4:00pm ET close and the line is then
read at x = 30, at **zero added subrequest cost**. Both it and the detector below fit
through `regressionFit()`; a check that lifts `swingChannel` by source must lift that too.

**The channel detector** (`channel` on every `/api/watchlist/batch` row, 2026-12-17,
Worker only; no page renders it yet) asks whether the name is in a range, where the price
sits in it, and whether it has turned. `channelRead()` is pure: the clock is passed in.

- **`state`, `call`, `confidence` and `conflict` are decided in the Worker. The page never
  re-derives one**, nor compares a shipped number to a threshold of its own;
  `channelParams` on the envelope exists so a tooltip can name the figures.
- **`state` is tested in this order:** `not_channel` (the gate, reasons named) → `breaking`
  → `turn_confirmed` → `at_rail` → `mid`. `call` exists only on `turn_confirmed`.
- **Structure is decided on completed bars.** Only `z`, the plan's reward:risk and
  `plan.extended` use the live price, and `channel.z` IS `swingZ`: it is read from `swingChannel`, not recomputed.
- **`channel: null` always carries `channelReason`**, never a zero for a missing
  measurement. **An entry with no close is not a session: `channelRead` drops it** before
  the forming-bar rule, as the Swing pairs do; a close with no high or low stays null with
  the bar and field named, and the close is never substituted. **Every non-null channel
  ships `droppedNoClose`**: the dates of the no-close entries dropped from the last
  `minBars` (36) sessions **and NOT rebuilt**, oldest first, `[]` when none, with a parallel
  **`dropReasons`** (one reason per date: the rebuild's own refusal, *"today's session: a
  forming or same-day bar is never rebuilt"*, or *"no rebuild was attempted for this date"*).
  **Since 2026-12-24 (BARFIX) the batch and the scan first try to rebuild each such entry**
  and write an accepted rebuild into the daily response BEFORE any reader sees it, so the
  swing pairs, the channel bars, RSI and the 20-session levels read ONE series and
  `channel.z === swingZ` still holds; the rebuilt sessions ship in **`repairedBars`**
  (their provenance blocks, `[]` when none). A rebuilt bar has no volume: it is left out
  of the 20-bar volume average, and a break decided on one cannot fire on volume —
  `breaking.volumeReason` names the date. It is a report, not a gate: it
  changes no state, call, confidence or plan. **A reading with a non-empty
  `droppedNoClose` is built on a shortened series**, and when the dropped date is after
  `asOf` the reading is behind the feed. A null volume disables only the one-close-on-volume break test, and
  `breaking.volumeReason` says so. An absent earnings date is an **unchecked** veto, which
  blocks `high`, **except for an ETF or mutual fund** (`quoteType` from the price module
  the row already fetches, and shipped on the row as `quoteType`, null when the module
  returned none), which reports none. An absent `quoteType` keeps the veto.
- **One helper, `channelRailBar()`, finds the rail-close bar**: the most recent close at or
  beyond the rail among the latest completed close and the `_TURN_LOOKBACK` (3) before it.
  The side, the stretch and the `back-inside` signal all read that answer; **never look for
  it a second way.** A name is on a rail's side when the live price is at the rail, or is
  past `_TURN_ZONE_Z` (1.0) with a rail close in that window. In the zone without a
  confirmed turn it is `mid`, with `side` still set.
- **The stretch is read ON THE RAIL BAR** (`stretch.asOf`, `stretch.barsAgo`), not the
  latest bar: by the next close back inside it still held on only 12 of 44 bars (23 names,
  2026-12-17), which made an after-close turn rare. With no recent
  rail close the block is NOT null: it is an object whose fields are all null (`rsi`,
  `stochK`, `stochD`, `cci`, `count`, `asOf`, `barsAgo`), so test `stretch.barsAgo == null`,
  and no turn can be confirmed, even at the rail.
- **Reward:risk is information and grades nothing.** Its 2.0 minimum was deleted 2026-12-17:
  from inside the void level at the rail the far figure is always at least 3.5. The grade
  asks instead whether the live price is beyond `plan.voidClose`. **It is SHOWN on the card
  again (my decision 2026-12-31, for now, reversing 2026-12-18)**: `plan.rrMid` ships at two
  decimals, as it always did, and the page rounds it to one. It stays out of the grade.
- **THE CHANNELS BOARD'S FIELDS (2026-12-31): THE PAGE DRAWS FROM THESE AND DECIDES
  NOTHING.** On every non-null block; none is an input to a state, grade, queue or the
  scanner's kept set. A block without them came from an older Worker or an older scan record.
  - `series` `{dates, closes, x}` + `evalX`: the `regBars` bars the line was fitted on, oldest
    first; the line at a bar is `mid + slopePerBar * (x - evalX)`. Rebuilt bars are in it,
    dropped ones absent; no highs, lows, volume or forming bar. **Draw the rails from `rails`**:
    redrawn from the rounded `mid` and `sigma` they can sit a cent or so off.
  - `near` `lower`|`upper`|null: a `mid` row at |z| ≥ `CHANNEL_NEAR_Z` (`nearZ`),
    **display-only**. It ships the same `plan` an at_rail row on that side does. Its `side` can
    be `mid`, so read the rail from `near`; its `plan.extended` is always true.
  - `checks` (at_rail, turn_confirmed and near rows, else null): `at_edge` · `tilt_ok` ·
    `touched` · `earnings_ok` · `turned`, in that order, `{key, pass, detail}`, with
    `checksPassed`. Each reads the variable the grade reads. **Five of five is NOT `high`**:
    that also needs a price inside the void level and an agreeing rating.
  - `pctToFloor` / `pctToCeiling`: signed percent from the live price to each rail, 1dp, null
    with `distanceReason`. With no live price the whole block is null instead.
- **A trade against the tilt cannot grade `high`.** `plan.againstTilt` is true when the
  lower rail of a `falling` channel is bought or the upper rail of a `rising` one sold, and
  false on a flat tilt. Such a turn grades `moderate` with a `tilt` entry naming the tilt
  and the slope. `plan.targetMidDriftPerBar` (= `slopePerBar`) says how far the midline
  target moves per bar, so the page states it without arithmetic. Both are on every plan.
- **`confidenceMissing` has a FIXED ORDER, and the page may rely on it**: the vetoes
  first (`earnings`), then the structural conditions in the order `touches`, `tilt`,
  `void`, then `verdict` last. Each `kind` appears at most once. A new condition takes a
  place in this list in the same commit that adds it.
- **`vetoes[]` always holds `{kind:'news', checked:false}`**: the Worker has not looked for
  a company-specific cause. There is no market veto: `macro:state` is display-only.
- **`conflict` is reported, never resolved**, and only at a rail. Only SELL opposes the
  lower rail and only BUY the upper. A rating past the 48h reader limit is no rating.
- **The thresholds are INITIAL VALUES, not scored against forward returns**, so no base
  rate ships. `CHANNEL_REG_BARS` / `_RAIL_Z` (the Swing column's own) · `_BAND_Z` ·
  `_VOID_Z` · `_ADX_MAX` · `_MIN_WIDTH_ATR` · `_TREND_DRIFT` · `_FLAT_DRIFT` ·
  `_MIN_TOUCHES` · `_HIGH_MIN_TOUCHES` · `_TURN_ZONE_Z` · `_TURN_LOOKBACK` · `_EARNINGS_VETO_DAYS` ·
  `_BREAK_VOL_MULT` · `_PERIOD` · `_BAND_BARS` · `_RSI_LOW` · `_STOCH_LOW` · `_CCI_ABS` ·
  `_MIN_VOTES` · `_MIN_BARS` · `_NEAR_Z` (display-only); values in `worker.js`.
- **THE INDICATOR SETTINGS ARE THE CHARTS' (decision 2026-12-18)**: slow stochastic (14-bar
  %K smoothed over 3, %D a further 3), CCI 14, MACD 9/21/9. ATR, ADX and RSI stay 14, and the
  RSI cut-offs stay 35/65. Before that they were fast %K(14)/%D 3, CCI 20 and MACD 12/26/9.
  `_STOCH_MODE` · `_STOCH_SMOOTH` · `_STOCH_D` · `_CCI_PERIOD` · `_MACD_FAST` · `_MACD_SLOW` ·
  `_MACD_SIGNAL` are the constants; `CHANNEL_PARAMS` (the envelope's `channelParams`) ships
  them with `rsiPeriod`, so the page can name them. **It was a readability decision, not an
  edge**: the backtest could not tell the two apart (V1 against V2). The chart settings
  confirm fewer turns (175 against 262 of 17,956 ticker-days). `_MIN_BARS` stayed 36.
- **KNOWN WEAKNESS: the turn test is mostly one fact.** A close back inside fires
  `back-inside` by definition and usually drags %K across %D with it (15 of 21 such bars,
  measured under the old fast stochastic), so two of three signals is close to one. All 5 of the 21 that passed the gate confirmed.
  The phase 2 backtest will score this rule against stricter variants: requiring both the
  %K cross and the MACD histogram turn, and requiring a close beyond the prior bar's high
  or low.
- **Cost: no added fetch or KV read.** It reads the 3mo chart response the batch already has.
- **`channelRead(bars, price, ctx, params)`: the 4th argument is RESEARCH ONLY, and the
  batch handler passes NONE.** Omitted, every value comes from `CHANNEL_PARAM_DEFAULTS`
  (the constants above, plus the periods the helpers used to hard-code), and the output is
  unchanged. Proven 2026-12-18: 2,760 readings of the full block compared against the
  pre-change worker, every state covered, 0 differences; `channel.check` still 274 with no
  fixture changed. It adds three named modes: `stochMode` `fast`|`slow`, `turnRule`
  `two-of-three`|`all-three`|`prior-bar`, and `touchRule` `total`|`each-rail`. An unknown key
  or mode throws, and `regBars` cannot change, because `z` IS `swingZ`. `CHANNEL_PARAMS` on
  the envelope carries the indicator settings but not the research-only keys (`atrPeriod`,
  `turnRule`, `touchRule`). **`channel-backtest.mjs` names the pre-2026-12-18 settings
  `legacy` (fast stochastic 14/3, CCI 20, MACD 12/26/9) and V1 reads it explicitly**, so
  V1 and V2 stay distinct and the published tables stay reproducible; V0 and V6 read the
  current defaults. Rerun on the saved 64-bar data: V1–V6 identical to the published
  rows; V0 856 → 855 events, because it now reads the chart settings. **Passing params
  from any production path is a behaviour change**, so it needs its own decision.
- **`channel-backtest.mjs` is research and SHIPS NOTHING.** It replays saved 2y bars
  through `channelRead` (`--fetch`, `--run`, `--selftest`) with no lookahead, and scores
  episodes against a per-ticker base rate. It is not a check, sits outside the floor
  total, and **no default changes on the strength of its output without a decision from me**.
  On the 2026-12-18 runs, no variant beat its base rate in hit rate or in mean return per
  trade (64-bar input: V1 51.2% against 54.2%, n 213). V1–V5's planned 1.0 reward:risk
  became a realised 0.65–0.81, because losses run past the void level. **`EXCLUDE` in
  the script keeps SNDK out of every pooled figure** until its price history is explained.
  The method, the tables and the honesty caveats are in `docs/history.md`.
- **THE OFF-WATCHLIST SCAN (`chanscan:{PT-date}`, `GET /api/channel/scan`, 2026-12-19;
  scheduled scans have published records since, the latest dated 2026-12-28, as Amber reports).** Once a trading day in the 2:00pm PT settled-bar window it reads
  every universe name NOT on `watchlist:tickers` through the same `channelRead` (default params,
  the clock passed in, no rating) and keeps `turn_confirmed` only. **The universe is a
  size-and-liquidity screen, not an index constituent list**: the crumb-authed screener with
  Radar's gates, paged, never `goldenCrossUniverse`'s `most_actives` fallback or its watchlist
  union. **`CHANSCAN_MAX_NAMES` caps the scan, the first that many in market-cap order after the
  watchlist is removed, and RAISING IT IS MY DECISION, made after I have seen the stats and
  `_instr` of at least two clean scheduled runs.** **It went 200 → 1000 on 2026-12-28, my
  decision**, on my manual scan of 2026-12-19 (200 names, 5.9 s, capCost 214, zero fetch
  failures, a universe of 760 after watchlist removal) and the scheduled records since, so the
  whole universe is scanned. It stays a real bound: past 1000 the scan is capped in market-cap
  order with `capped: true` and `stats.unscanned`. **The next change to this constant needs the
  same evidence: the stats and `_instr` of real runs at the current value**, above all a
  full-universe run's `wallMs` and `capCost`. The cost table is in the `worker-internals` skill. It is the safety check standing in for the
  per-name cost Step 0 could not measure (Yahoo 429'd it twice). A capped record says
  `capped: true` with `stats.unscanned`, so it never reads as a full scan. **`rows: []` on a
  complete record is a finding; `rows: null` is a refusal or an unreadable universe.** It is
  dispatched BESIDE the branch chain on `chanScanDueAt`, which equals the 2:00pm branch's window
  (`chanscan.check` §11), so the branch's job table stays the three jobs `longarch` §6c asserts.
  Its stamp is `chanscansweep:last`, set only on a complete scan. **`POST /api/admin/channel-scan` runs it
  by hand** (bearer `admin:token`, awaited, the stamp respected) and **refuses on a trading day before
  the settled-bar window opens, 2:00pm PT** (`CHANSCAN_WINDOW_START_MIN`, which `chanScanDueAt` also
  reads, so the two cannot drift): an earlier run would stamp the day and the settled run would skip. A
  weekend run writes and stamps its own PT date, so Monday's firing is not deduped. Cost, gates, record shape: the
  `worker-internals` skill; the design decisions: `docs/history.md`.
**Earnings session timing** (`earningsTs`, `earningsSession` — `bmo`|`amc`|`unknown`,
**never null** — and `earningsIsEstimate`) **decides a DEADLINE, not a label**: a wrong
answer moves a deadline by a whole session. The order in `earningsTimingFrom` is
**range → midnight guard → anchors → wall clock**, every step load-bearing. A second
*distinct* `earningsDate` entry means `unknown` (`new Set(raws).size > 1`, so a duplicate
must not trip it); a date-only placeholder is rejected on `utcSec === 0` **before any ET
reading**; then the fixed UTC anchors by **exact** equality (`12:30:00Z` → `bmo`,
`20:00:00Z` → `amc` — **Yahoo publishes a session flag encoded as a constant, so the ET
wall clock is the derived fiction**); then the ET windows. **`unknown` with a real date
is a valid answer**, `etMinutesOfDay` uses `hourCycle: 'h23'`, and **THE YAHOO FIELD IS
`isEarningsDateEstimate`** — the name in ARCHITECTURE #2 is not in the live payload.

Three deletions that must not be undone: **card 08 (dark pool) is absent BY DESIGN**,
deleted rather than renumbered so the gap is a deliberate scar; **section 07 is
swing-only**, because an ORB block and a VWAP line computed from *daily* bars were both
fabrications (**do not re-add either without an intraday feed**); and **the catalyst list
shows only events dated today or later**, because Yahoo's `exDividendDate`/`dividendDate`
are routinely the most recent *past* ones. Indicators are computed client-side from Yahoo
OHLCV; **implied vol is the exception**, from `/api/iv`.

### Data: real vs. stubbed

**Nothing is stubbed** — the dark-pool card was deleted outright rather than mocked, and
provenance comes from `_meta` on every response. **POP on the strategy cards** is
1 − |Δ| of the short strike, labelled a **delta-derived approximation under a lognormal
assumption, not a backtested frequency** — load-bearing, because "Hist Win" sits beside
it and is exactly the measured thing POP is not. **Debit structures render n/a** (their
break-even is not the short strike), and Hist Win stays suppressed pending a backtest.

## Design system

CSS custom properties in `:root` — **never hardcode colors or font stacks.** The token
list is the `:root` block at the top of `dashboard.html`.

## Git workflow

Commit and push automatically at the end of each completed task, without being asked.
One commit per logical task, not per file. Message format: short imperative summary
line, a blank line, then 2-4 bullets on what changed and why.

Do not commit:
- Mid-task, or when a task ended with something broken or unverified
- Work whose verification failed, or that you haven't tested
- Anything requiring my decision that I haven't answered yet

When a task ends with an open question or a known defect, say so and hold the commit until I respond.

Never use git push --force, never rewrite published history, never commit secrets or .dev.vars.

If a push fails, report the error rather than working around it.

**The privacy hook.** A command it blocks is **never altered, split, encoded, wrapped in a
script or re-sent in another form**: ask me to run it with `!`. **Editing `worker.js`
through the Edit tool is not a workaround and sends nothing anywhere.** **Anything else
that would reach a blocked command's result by another route is a stop and a question to
me first, not after.**

Deployment requires approval — do not run npx wrangler deploy without asking for approval.

Kill background processes when a task completes — no wrangler dev, wrangler tail or
http servers left running between tasks.

## Named failure modes

Twenty-two failure modes are named in this repo, each from a specific incident. **The
assertion is here; the narrative and post-mortem are in
[`docs/failure-modes.md`](docs/failure-modes.md)** under the same heading, except the
last thirteen, whose evidence is in [`docs/history.md`](docs/history.md).

- **No hit rate goes on screen without its base rate**
- **A single negative probe right after a deploy is UNCONFIRMED, not a failure**
- **Name the population a distribution was measured over**
- **A workaround adopted to make a test safe is evidence about production**
- **When you remove a fallback, audit what it was BOUNDING — not just what reads it**
- **The frontend is ALWAYS newer than the Worker for a while — render that state**
- **A newly rendered figure gets eyes on it before the commit is done**
- **An empty comparison is not a pass**
- **`return ''` in a render helper is where this hides — audit them all.** The question
  is one line: **is this withholding a CONTROL, or a FACT?** A control may vanish; a fact
  may not. `alignChip` and `candDetail` both returned `''` on a **computed refusal**, and
  `candDetail`'s branch hid **66 of 757 candidates, all carrying a reason**.
  **A REFUSED MEASUREMENT IS A FINDING, NOT AN ABSENCE.**
- **A whole-object rewrite is a DELETE of every slot the writer does not own.**
  `/api/daily` is **three KV keys merged at read time**, and `generateDailySnapshot`
  deleted the other two on **every** write — triggered by a *request*, not a cron.
  **"Deletes yesterday's" and "deletes on every run" are the same line of code until a
  date is in the record**, and **a slot with a self-heal and a slot without look
  identical the moment they are both deleted**: the blast radius is what cannot come
  back, a property of the *other* slots the writer never consults.
- **When a metric SELECTS using a vendor-supplied number, validate it against its own
  peers first — then check every other selector fed by the same source.** Yahoo quotes
  junk IV on deep untraded strikes (an AAPL 420 put at **195.72%** against an expiry ATM
  IV of 24.54%), and delta from it wins a delta target 34% above spot. `ivPlausible()` /
  `IV_OUTLIER_MULT` (4) is declared **above both callers** and passed each expiry's *own*
  ATM IV — the first fix was scoped to one screen and that was wrong.
- **Guard the null before the arithmetic: `x == null` and `x === 0` must never render
  the same way.** `(null * 100).toFixed(0)` is `"0"`, which printed *"hit rate 0% over
  n=12"*. **Check the guard that is already there before adding one.**
- **A status word that cannot fire is worse than no status word.** `no-leaps` was
  unreachable and blamed the wrong thing; it is now `no-expiries`.
- **A DOC'S DEPLOY-STATUS COLUMN IS A CLAIM ABOUT THE WORLD, NOT ABOUT THE REPO — verify
  it against a deployed ARTIFACT before believing it.** ARCHITECTURE.md's build table
  carried **`NOT DEPLOYED` on three rows that were all live** (6, 7 and 8), because the
  cell is hand-written at build time and nothing updates it at deploy time. It sent a
  session — and the prompt that started it — down a plan built on a false premise. **A
  commit date proves a build; only an artifact proves a deploy**, and the artifact is
  whatever the change *writes*: `yahoo:crumb` `expiration − ts` = **172800s** vs the old
  **3600s**, `long:AAPL` = **604800s** vs the old **86400s**. **`wrangler deployments
  list` dates a deploy but never says WHAT is in it.** Re-verify the cell in the same
  task that reads it.
- **AN UNCAPTURED STATUS CANNOT BE TAILED FOR.** *"Tail it and report what the upstream
  returned"* is unanswerable when the code never recorded it — `if (r.ok)` beside a bare
  `catch (_) {}` discards the status before any log could carry it, and the failure
  arrives as one undifferentiated sentence. **Before planning to observe a failure live,
  confirm the value you want is CAPTURED somewhere** — otherwise the tail runs, the
  failure reproduces, and it still says nothing. **A durable record beats a live tail**:
  a status folded into a KV record answers the question on every future occurrence,
  including the ones nobody is watching.
- **THE PROMPT MUST NOT DO BY WORDING WHAT THE CODE IS FORBIDDEN TO DO.** Code may not
  override, cap or rewrite a rating, and "do not rate it BUY" is a cap written in English.
  **No rule may tell the model which rating to choose, or forbid one, on the strength of one
  input; a rule may require it to state its basis.** The trend rule ended "outcome (2) is the
  honest answer", and outcome (2) says rate HOLD, so a stop-out instruction reached names
  with no stop-out: on 2026-12-16 NVDA went **BUY 62 → HOLD 68** and gave the rule back as
  its reason ("oversold in a downtrend is not reversal evidence"). **The HOLD boundary is
  stated symmetrically, on the evidence as a whole** (points down → SELL, points up → BUY,
  conflicts or gives no direction → HOLD): a one-sided version would push ratings one way.
  Stop-out outcome (2)'s "rate HOLD" is deliberate: it applies only after the model has
  itself decided nothing changed.
- **A STOP RECOMPUTED DAILY FROM A TRAILING LOW IS NOT A STOP.** In a downtrend the
  20-session low moves down by construction, so the level retreats ahead of price and is
  never reported as hit. NVDA's call said *"stop below 124"* on 2026-12-14, that session
  traded to 123.54 and closed 123.62, and the next pass said *"stop below 118"*. **A stop
  must persist, state its basis, only tighten, and be tested against price before the next
  call is made.**
- **A BAR WITH NO CLOSE IS NOT A SESSION: DROP IT, NEVER FAIL ON IT — and two readings of
  one response must agree on which entries are sessions.** From about 16:50 PT on
  2026-12-17 Yahoo's daily response carried a 2026-12-17 entry with a high and a low but no
  close; `channelRead()` treated it as a fatal gap and all 39 rows shipped `channel: null`
  (*"no close for 2026-12-17, inside the 36-bar window"*) while `swingZ`, whose pairs skip a
  null close, kept publishing. **A no-close entry is dropped before the forming-bar rule,
  so the channel reads the Swing pairs' sessions and `channel.z === swingZ`; the dropped
  dates are reported in `droppedNoClose`; a close with a missing high or low stays a gap
  and is never filled from the close.** Not reproduced; the shape is inferred from the reason.
- **A REBUILT BAR WRITTEN INTO ONE READER'S SERIES AND NOT ANOTHER'S BREAKS
  `channel.z === swingZ` (BARFIX, 2026-12-24).** The batch reads one daily response three
  ways (swing pairs, channel bars, RSI/levels). Repairing only the channel bars would move
  `channel.z` (AMZN on the 12-23 capture: 2.06 → 1.64) while `swingZ` stayed 2.06 — two
  numbers that are defined to be one. So `barfixApply` writes the rebuild into the RESPONSE,
  once, before any reader, and returns the very same object when nothing was rebuilt (a
  normal day is byte-identical, measured against b56dc53 on six series). **The 07:15
  post-open read is NOT repaired**: it takes its swing pairs from Yahoo spark
  (`yahooSparkQuotes`), so on a day with a rebuilt bar its swing state can differ from the
  batch's `swingZ`. Recorded in `docs/history.md` *"The empty daily bar"*, not fixed.
- **DROPPING A NO-CLOSE ENTRY IS RIGHT FOR A SERIES AND WRONG FOR A STOP TEST: a session
  the scan cannot see is a session the stop was never tested on.** **The clock detail
  (measured on fixtures, 2026-12-24):** on the FIRST pass after an empty session, with
  nothing after it, b8da174 holds the cursor before it and reads `open` (*"not a gap
  yet"*); it reads `unknown` from the next session on; the rebuild decides it on the first
  pass (open, or stopped on the rebuilt bar, unless the rebuilt extreme is inside the 2% band
  or the self-check fails). On 2026-12-23 Yahoo's
  daily response carried 2026-12-22 as an entry with **every field null** (AAPL, AMZN, AVGO,
  SPY, at 3mo and 6mo, through the deployed `/api/chart`), while the hourly series held all
  seven bars of the session. `planBarsFromChart` drops it, `planScan` walked the surviving
  bars, and `checkedThrough` would have moved from 2026-12-21 straight to 2026-12-23 the
  first time 12-23 completed — 30 of 30 live open plans sat at `checkedThrough: 2026-12-21`
  that morning. **A drop that is invisible to the reader that needs it is a skip**:
  `planNullSessionsFromChart` returns the dropped dates off the entries' own timestamps,
  and the scan holds its cursor before such a session and reads `unknown` until it has a
  bar. Evidence: [`docs/history.md`](docs/history.md) *"The null session"*. **Since 2026-12-24
  the rebuild resolves such an unknown plan, unless the rebuilt extreme is within the 2% band
  or the self-check fails** (then it stays unknown exactly as before).
- **A BAR REBUILT FROM HOURLY DATA IS GOOD ENOUGH FOR A STOP THAT IS FAR AWAY AND NOT FOR ONE
  THAT IS CLOSE: a 0.25% self-check bounds the typical error, not the worst.** On days that
  have both series, the hourly high and low usually equal the daily bar's exactly — and SHOP
  2026-12-18's rebuilt low sat **1.5% above** its daily low (APP 12-18 +0.57, CRWV 12-21 −0.84
  below: both directions). A stop 1% under a rebuilt low could have been traded through on
  the real tape. So the plan engine has its own band, `BARFIX_STOP_BAND_PCT` (2.0%), **never
  to be replaced by `BARFIX_TOL_PCT`**: inside it the session stays `unknown` with the reason
  *"the rebuilt <date> low is within 2% of the stop; hourly bars are not precise enough to
  call it"*. Outside it the rebuilt bar decides, and the decision carries its provenance.
  Evidence: [`docs/history.md`](docs/history.md) *"The empty daily bar"*.
- **A BROWSER-HELD WATCHLIST COPY OVERWROTE THE SERVER LIST: names removed elsewhere came
  back and names added elsewhere were dropped (2026-12-28, SMR).** Amber removed SMR through
  decision_dash twice and it returned both times. `dashboard.html`'s `initWatchlist()`
  returned early whenever localStorage held a list and never read the server, and
  `loadWatchlistBatch()` then pushed that copy through a passive `'sync'` save;
  `POST /api/watchlist/save` REPLACES `watchlist:tickers`, so every load of the Watchlist
  tab in a browser with an older copy rewrote the shared list. The `'sync'` guard asked only
  whether the browser held a list it had chosen, and a stale list it once chose passes that.
  **The server list is the source of truth and localStorage is a cache of it:** every load
  reads `GET /api/watchlist` first and a non-empty answer replaces the local copy; **a page
  load never writes** (there is no `'sync'` reason any more, only `'edit'` and `'seed'`); an
  add or remove reads the server list at click time, applies the one change to THAT list and
  saves it (decision_dash's `wlMutate` does the same), with one edit in flight and the
  response checked as `count === previousCount ± 1`; a failed read renders the local copy
  labelled possibly out of date and writes nothing; `'seed'` fires only when the read
  succeeded and held nothing. **`tickers: null` on HTTP 200 is NOT always an empty server:**
  `handleWatchlistList` returns it for a KV read failure too, and only its `reason` (*"KV
  read failed — …"*) tells them apart; the old bootstrap would have seeded the 22 defaults
  over the list on that answer. **Any page holding a copy of a list another page also
  edits must re-read before it writes, and must never write on load.** Evidence:
  [`docs/history.md`](docs/history.md) *"The watchlist a browser kept pushing back"*.

## Verification standard

Before reporting a task complete, state which checks were run and **print the actual
values** — "verified" without a number is not verification, for every numeric output,
every identifier taken from an external source and every calculation.

**Print, don't assert** — computed alongside expected, with deviations. The
Black-Scholes check was trustworthy because it printed 0.52160473 against 0.52200000.

**Check against a different source than the one being tested** — a formula against a
different algorithm, an identifier against the live API, a field name against the live
response. Documentation consensus is not verification: three sources agreed on the wrong
FINRA field name while the live API had the right one in our code.

**Name the verification method's blind spot.** curl cannot catch CORS preflight
failures; a DOM shim cannot catch CSS layout problems; local dev without `.dev.vars`
cannot exercise live-credential paths. When the method cannot reach the failure mode,
say so rather than reporting a pass.

**Verify against a second case.** One passing ticker is a coincidence; three is a
pattern.

## Before every task

Read CLAUDE.md first, and `ARCHITECTURE.md` or the relevant skill for anything it points
at — the record is spread across the files in *"Where everything is"* above and no one of
them is complete alone. **Do not work from assumptions carried over from earlier in a
session or from my prompt** — I have been wrong about what exists in this codebase
multiple times (a 13F override map that doesn't exist, a cached risk-free rate that
wasn't there, mock generators that were dead code, the term-structure sign). **If my
instruction contradicts the code, say so before acting.**

Check any change against **rule #1** (10,000 subrequests per invocation, **one pool** —
external `fetch()` and KV/binding calls both count) and **rule #2** (no calendar logic in
the cron expression, and any new Pacific hour must fall inside the UTC window under
**both** PST and PDT). Both have caused silent failures.

## After every task

**Update the docs in the same task, not later** — a new KV key, constant, secret,
endpoint or threshold goes into its file (see *"Where everything is"*) as it is created.
Docs that lag the code are how a session starts on false premises.

**Report what you could not verify, separately and explicitly** — that section has been
the most useful part of every report.

**Kill background processes** — no `wrangler dev`, `wrangler tail` or http servers.

## Adding a new failure mode

When a bug is found, add a rule naming the specific failure that produced it — **rules
tied to a concrete incident are followed; abstract ones are not.** The assertion goes
here; the narrative and the measurement go in [`docs/history.md`](docs/history.md) or
[`docs/failure-modes.md`](docs/failure-modes.md), so this file stays loadable.
