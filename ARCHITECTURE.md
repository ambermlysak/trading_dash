# Equity Research Terminal — Architecture & Data Sources

## Repo layout

```
trading_dash/
├── dashboard.html       # Macro landing view — 6 tabs (market, midday, scanner,
│                        #   watchlist, sectors, long)
├── index.html           # Per-ticker research page — hero + 14 numbered cards
├── worker.js            # Cloudflare Worker: Yahoo / SEC EDGAR / FINRA / FRED /
│                        #   Alpaca proxy, Claude calls, KV persistence, cron jobs
├── wrangler.toml        # Worker config: KV binding, cron trigger, secret inventory
├── bs-delta.check.mjs   # Black-Scholes delta check — prints computed vs expected
├── nd2.check.mjs        # Long tab P(BE)@exp = N(d2), theta, vega — three
│                        #   independent cross-checks, prints computed vs expected
├── long-fixtures.check.mjs # Long-screen paths live data cannot reach: the IV-rank
│                        #   gate branch, Lane A with two Januaries, the IV guard
├── moves.check.mjs      # Move coverage + expectancy — coverage vs brute force,
│                        #   all 8 payoff structures, the two expectancy guards,
│                        #   the independent-window floor, episode de-clustering
├── instr-bindings.check.mjs # The binding counter: shape detection, automatic
│                        #   pickup of a new binding, and its failure paths
├── cron-gate.check.mjs  # Cron trading-day gate check — weekends, NYSE holidays,
│                        #   both DST regimes; prints computed vs expected. Also the
│                        #   cheapest real ES-MODULE parse of worker.js — `node --check`
│                        #   parses it as CommonJS and misses duplicate declarations
├── swing.check.mjs      # Watchlist Swing column — the regression channel against
│                        #   two independent fits, the forming-bar drop, the x=29/30
│                        #   rule, the null path and both sides of the threshold
├── channel.check.mjs    # Channel detector — every indicator against a second
│                        #   implementation, each state and its mirror, the grades, the
│                        #   rail-close bar, the null paths, the real batch handler on stubbed I/O, and the
│                        #   Channels board's fields (series, near, checks, distances) with their size
│                        #   (`<dir> --old-vs-new` prints each saved name's state under the old and new indicator settings)
├── chanscan.check.mjs   # Off-watchlist channel scan — universe paging and every gate,
│                        #   the watchlist exclusion and the cap, turn_confirmed only,
│                        #   enrichment and the 25-row cap, consecutive-failure stop,
│                        #   dedup, walk-back, the dispatch window, all on stubbed Yahoo
│                        #   (`--dry-run <watchlist.json>`: 60 live names, no KV write)
├── channel-backtest.mjs # RESEARCH, ships nothing: replays 2y of saved Yahoo daily bars
│                        #   through channelRead (no lookahead) and scores it and six
│                        #   variants against a base rate. --fetch / --run / --selftest.
│                        #   Not a check: outside the floor total, and no result from it
│                        #   changes a production default
├── mood.check.mjs       # Market Mood — every candlestick predicate firing AND at
│                        #   a non-firing boundary, trend-context reclassification,
│                        #   the emotion cuts, the macro classifier, the stance
│                        #   table, the sentence guard, and every refusal path
├── earnings-timing.check.mjs # BMO/AMC/unknown — both fixed UTC anchors under
│                        #   both DST regimes, the ET wall-clock boundaries with
│                        #   the branch that decided each, the midnight-UTC guard
│                        #   and its ordering, the range branch, and a live
│                        #   re-probe of the watchlist's anchor distribution
macro.check.mjs       # macroRegime phase 1 — sign convention, both thresholds,
│                        #   hostileVia, date alignment vs brute force, all four
│                        #   states, and collectMacroState's cost with stub bindings
├── cors-check.html      # Open in a BROWSER to verify CORS preflight; curl cannot
├── package.json         # wrangler devDependency only; there is no build step
├── .dev.vars            # LOCAL SECRETS — gitignored, absent on a fresh clone
├── ARCHITECTURE.md      # this file
├── CLAUDE.md            # working rules; read its constraints block first
└── README.md            # quick start
```

Both HTML files are standalone: no bundler, no module system, no framework. Shared
logic between them is therefore either duplicated deliberately (`setBadge`) or
moved into the Worker and shipped in the payload (`volRegime`, gate thresholds).

## The two pages

**`dashboard.html`** — **six** tabs, all deep-linkable by hash:

| Tab | Contents | Data path |
|---|---|---|
| Market | Index/futures/commodities strip, 6am Claude briefing, **Market Mood** (candlestick emotion read over 4 index ETFs + 11 SPDR sectors, one verdict line with the per-symbol board on expand — sits directly under the brief), EOD card, Friday week-ahead, news cards, pre/post-market movers (≥ ±10%), IPO calendar, watchlist signals | loads on page load; mood is `mood:state` via `/api/market/mood`, one KV read |
| Midday | 11:30am PT pulse: session narrative, topics, next-day events, short-term ideas, big movers | `daily:midday` via `/api/daily` |
| Scanner | Momentum / HOD · Pre-Market Gappers · All Movers · **Golden Cross Setup** | first three `/api/market/scanner`; golden cross has its own endpoint and renderer |
| Watchlist | 15 columns, sortable, expandable rows, one consolidated Recommendation, and the **Swing** regression-channel read | `/api/watchlist/batch` |
| Sectors | 11 SPDR sectors, ETF change + Claude opportunity/avoid per sector | `/api/market/sectors`, a KV read: kept 2d, stale at 4h, rebuilt only by the briefing job or its Refresh button |
| **Long** | **The only options screen.** Six lanes — LEAPS / swing / debit verticals / calendars / straddle+strangle / defined-risk credit spreads. Collapsed rows, expand to fetch. Carries the **macro chip** in its header — one per screen, display only | `/api/long/batch` (KV only) + `/api/long/:ticker` on expand |

**There is no Premium tab.** It existed from 2026-08 until **2026-08-10**, when it
was merged into the Long screen as **Lane F** — short premium is secondary here and
now sits as one lane of six, ranked by the same expectancy as everything else. Its
row model, its naked CSP/covered-call pricing and `/api/premium/*` are all deleted;
the route returns **410** naming the replacement. The KV key `premium:{TICKER}`
survives but means something different — see the shared-header note below. It in
turn had replaced an "Options" V/OI recap, also deleted rather than moved.

**Long is the only tab that fetches upstream on interaction** rather than on load;
Sectors and Scanner paint a KV snapshot immediately and revalidate behind it, so no
tab requires a click to show data.

**The Watchlist tab's list is the server's, read first on every load (2026-12-28).**
`initWatchlist()` reads `GET /api/watchlist` before anything reads the list, and a
non-empty answer replaces the localStorage copy, which is only a cache. A page load never
writes `watchlist:tickers`. Add and remove read the server list at click time, apply one
change to it and `POST /api/watchlist/save` the result, one edit at a time, checking
`count === previousCount ± 1`. A failed read shows the cached copy, labelled possibly out
of date, and writes nothing. The defaults are seeded only when the read succeeded and held
nothing. It used to be local-first: a populated localStorage skipped the server read, and
`loadWatchlistBatch()` pushed that copy back on every load, which is how SMR, removed twice
through decision_dash, kept returning (CLAUDE.md, *"A browser-held watchlist copy overwrote
the server list"*). `index.html` holds no copy of the list and writes nothing to it.

**Painting is cheap, not free.** `primeTabs()` fires the Long batch read on every
page load, costing one KV read per symbol — 33 on the current watchlist — which
counts against the same 10,000 pool as an outbound fetch. A full dashboard page
load measured **capCost ≈ 133–140** across 12 requests on 2026-08-08 (≈90 in steady
state, once the sectors cache is warm); that figure predates the Premium tab's
deletion, which removed one batch read of ~22–33, so the current total is lower and
has not been re-measured. The cap meters per *invocation*, so
the figure that matters against 10,000 is the largest single request — ~47 for a
cold sectors rebuild, 22 for a batch read — not the page-load total.

**Provenance: all request-path, therefore isolated.** Every figure in this
paragraph comes from an HTTP request, and one request is one invocation running
one job, so none of it is exposed to the `_instr` concurrency contamination that
affects two-job cron branches (CLAUDE.md rule #1). The per-symbol figures scale
with the watchlist and **the saved list is now 35, not 22** — a batch read costs
35, and the page-load total rises with it.

**`index.html`** — per-ticker deep dive. Hero strip (price, change, market cap,
P/E, sector, exchange, AI verdict + confidence ring) over numbered cards:

```
01 Price & Performance            09 Analyst Opinion
02 Catalysts & Earnings           10 Super-Investor Holdings
03 Short Interest                 11 Technical Analysis
04 Insider Trades                 12 Sentiment Analysis
05 Options Volume · V/OI Screen   13 Fundamentals & Valuation
06 Recommended Option Strategies  15 Recommendation History
07 Swing Setups · EMA Crossover      News Flow
```

**08 is missing on purpose.** It was the dark-pool card, which was fabricated and
was deleted rather than renumbered. The gap is a deliberate scar; do not reuse the
number. 14 is the AI Synthesis card, which renders in the hero rather than inline.

---

---

## Data honesty rules

These govern every section below and every change to them. Each one exists because it was broken
in this codebase and shipped:

1. **Never display one quantity under another's label.** A 30-day close-to-close standard deviation
   was displayed and consumed as "IV" for months. It is historical vol; it is now `hv30`/HV30, and
   implied vol comes from the options chain via `/api/iv` or not at all.
2. **Never present a hardcoded or generated number as computed.** Strategy POP and "Hist Win" were
   literal strings (`'72%'`, `'78%'`) rendered in the same style as live figures. If a number is not
   computed, render `—` and say why on hover. POP is now genuinely computed (1 − |Δ| of the short
   strike, Black-Scholes delta from the Worker) — and **the card states what kind of number it is**:
   a delta-derived approximation under a lognormal assumption, not a measured frequency. That caption
   is not decoration. The stat sitting next to it, "Hist Win", is exactly the measured thing POP is
   not, and it stays blank until a real backtest exists.
3. **When a source is unavailable, render unavailable with a reason — never a fallback value.**
   IV rank returns `null` plus a `rankReason` below 60 days of history rather than a percentile of HV
   standing in for it. On screen a plausible stand-in is indistinguishable from the real thing.
4. **Every displayed number carries a source and an as-of timestamp.** "Computed from daily bars" is
   a source; so is "Yahoo `calendarEvents`". A figure whose provenance cannot be stated should not be
   on the page. Provenance alone was not enough: a 15-minute-delayed price, a 6-hour-cached P/E and a
   nightly Claude rating sat in one watchlist row with nothing distinguishing them. So `srcMeta()`
   also carries `ttlSeconds`, every badge renders **as of HH:MM** from `fetchedAt`, and it turns amber
   once the age passes the TTL. `delayed` and `stale` are deliberately separate: `delayed` is a
   property of the *source* (Yahoo is 15 minutes behind however recently we asked), staleness is a
   property of *our copy*. A badge can be both. Staleness is re-evaluated on a 30-second timer,
   because a "stale" flag computed only at page load announces itself at the one moment it is least
   likely to be true.
5. **A source may only be named by code that actually called it.** Provenance badges are generated
   from the `_meta` a fetch returned, never hand-written in markup. Two had already drifted: one card
   credited FINRA without ever calling it; another read "Sample" while running live data.
6. **A model's self-reported confidence is not a measurement.** It renders as Low/Moderate/High, never
   as a percentage. Numbers scored against realized outcomes (the Brier score) stay numeric.
7. **Constants that identify external records get verified, not recalled.** 7 of 18 hand-written
   super-investor CIKs were wrong, several pointing at real but unrelated managers. Same rule killed
   the hardcoded FRED release IDs.
8. **A non-zero-baseline chart is honest only when the baseline is visible.** Scaling a small-range
   series from zero is its own failure — six short-interest settlements spanning 4% all rendered at
   the same bar height, costing vertical space to say less than the text beside them. Zero is not a
   meaningful comparison for short interest or days-to-cover; the shape of the change is the signal.
   So `sparkline()` scales to the data range — and because a suppressed baseline exaggerates
   movement, it draws the **min and max on the axis as required elements, not options**. Never ship a
   truncated axis the reader cannot see.
9. **A metric that requires data the app does not have is not approximated — it is removed.**
   Opening-range breakout and VWAP were computed from daily bars, which cannot express either;
   they were deleted rather than caveated.
10. **A formula that does not describe the structure is not applied to it.** POP as 1 − |delta| holds
   for a short strike. For a debit spread or a long straddle the break-even is not the short strike,
   so the same formula would produce a plausible-looking number measuring nothing at all. Those cards
   render **n/a** with the reason, not a figure. The temptation is always to fill the cell — a blank
   looks like a bug and a number looks like work — but a wrong number is the more expensive of the two.
11. **"We have not looked yet" is not the same as "there is nothing there."** The since-deleted premium
   screen rendered four different situations as one dim red block: no row computed yet, no options listed,
   options listed but nothing priced, and a failed fetch. Only the third is a finding about the
   ticker; the first is a fact about our own scheduler and the fourth is worth retrying. Collapsing
   them cost the user the ability to act on any of them — and it made a scheduling gap look like a
   verdict on the stock. Every unavailable state now carries its own `status` and says which it is.
12. **A swallowed error is worse than a loud one when it changes what the data means.**
   `build13FIndex` needed ~61 SEC round trips against the Free plan's 50-subrequest cap then in
   force (this account is now on Workers Paid: 10,000 per invocation, one pool covering external
   fetches and KV/R2/D1 binding calls alike). It
   never failed — a
   per-manager `try/catch` absorbed the cap error and the function returned normally with 16 of 20
   managers, which was then written to KV and rendered as a complete answer. The dropped managers
   were stored in the same shape as a manager who genuinely filed nothing, so the card said "16/20
   managers filed" and attributed our budget overrun to them. **Verified by stubbing the fetch layer
   to throw the real cap error**: always the same last four, because the loop order is fixed. A
   `catch` that lets a loop continue is fine; one that cannot distinguish "this item failed" from
   "we ran out of budget and every remaining item will fail" is not. Two Sigma's real Apple position
   was missing from the card for as long as this shipped.
13. **A gate whose input does not exist yet must not read as a verdict.** `sellable` was
   `ivRank != null && ivRank >= 50`, so a null rank — the state for the first 60 days of collection —
   counted as failing. The whole screen greyed out for three months, which reads as "nothing here is
   worth selling" rather than "we cannot tell yet". The gate is now tri-state, falls through to the
   IV/HV30 proxy while the rank collects, and names the number that decided it on hover.
14. **An input that is unavailable is not defaulted to a convenient value.** Black-Scholes delta needs
   a risk-free rate. With FRED unreachable and nothing banked, every delta is **suppressed** rather
   than computed at `r = 0`: that substitution is worth about a full delta point at 30 DTE, which is
   enough to change which strike the screen selects, and it would be invisible on screen. Same rule as
   3, applied to an input rather than an output.
15. **The same rule applies to what the model is asked for, not just what the code computes.**
   The Midday Pulse had a "Day Trade" bucket. No bad calculation sat behind it — but the model was
   being asked for same-session ideas while holding only daily bars and a delayed quote, so any
   entry, stop or intraday timing it emitted was invented. The absence of a bad calculation is not
   the presence of a basis. It is now "Short-Term", horizon 2–10 trading days, and the prompt
   forbids intraday levels and timing outright. Before asking Claude for a number, check that the
   data to ground it is actually in the prompt.
16. **A `catch` must not absorb an infrastructure failure into a domain-failure shape.**
   `build13FIndex` wrapped each manager in a try/catch that logged and continued. When it hit the
   Free plan's 50-subrequest cap then in force, the error was swallowed four times and the function **returned normally with
   16 of 20 managers**, which was written to KV as a complete index. Worse, the dropped managers were
   stored in the *same shape* as a manager who genuinely filed nothing, so the card read
   **"16/20 managers filed"** — reporting our own budget exhaustion as a fact about the managers.
   The truth was "16/20 fetched, 4 dropped by our own cap." Two Sigma's real 5.9M-share AAPL
   position was missing from the card for as long as that shipped. A catch that lets a loop continue
   is fine; one that cannot distinguish "this item failed" from "we ran out of budget and every
   remaining item will fail" is not.
17. **An error message must not misattribute its own cause.** APP and CRCL rendered
   "no usable implied vol on the front expiry" — a specific, plausible claim about thin options on
   those two names. The real cause was subrequest exhaustion partway through the sweep. Both compute
   fine once the fan-out is removed. An error string that names a *domain* reason for an
   *infrastructure* failure is worse than a generic one, because it terminates the investigation:
   nobody re-checks a ticker the app has confidently declared untradeable.
18. **Verify identifiers against the source, never from memory or documentation consensus.**
   Two separate incidents. 7 of 18 super-investor CIKs were written from memory and pointed at real
   but *unrelated* managers — the "Third Point" CIK returned Two Sigma, "ARK" returned ValueAct.
   A wrong CIK does not error; it silently attributes one manager's book to another. Check
   `data.sec.gov/submissions/CIK{n}.json` and confirm both the name and that `13F-HR` appears.
   Separately, a **working** FINRA field name (`symbolCode`) was changed to a broken one (`symbol`)
   because three documentation sources agreed it should be `symbol`. The live API is the
   authority; documentation consensus is not evidence.
19. **A non-zero-baseline chart must label its min and max on the axis.** Suppressing the baseline
   exaggerates movement, so the reader has to be able to see the scale. `sparkline()` draws them as
   required elements, not options. (This is the visual half of rule 8; it is restated because it is
   the part that gets dropped when someone reuses the helper.)
20. **`CLAUDE.md` takes precedence over general platform or skill documentation.** Where generic
   guidance conflicts with a project rule here, the project rule wins. General documentation does
   not know this account is on Workers Paid, does not know which cron hours fall outside
   the trigger window, and does not know which of these numbers have already been wrong on screen.
21. **A vendor number that drives *selection* must be validated against its peers — and then every
   other selector fed by the same source must be checked too.** Yahoo quoted implied vol of 195.72% on
   AAPL's 2026-09-18 420 put against an expiry ATM IV of 24.54% — an 8× outlier on a strike with zero
   open interest. The Black-Scholes delta computed from it was 0.544, which beat the genuine
   near-the-money put for the Long tab's 0.55-delta target. Every number downstream — breakeven, BE/EM,
   P(BE), leverage, a 272.9% annualised carry — was then arithmetically correct and completely
   meaningless, describing a "0.55 delta swing put" struck 34% *above* spot. A bad input to a *display*
   shows up as one wrong cell; a bad input to a *selection* is invisible, because the output looks like
   a normal row.
   **The first fix covered only the Long screen, and that was the real mistake.** Premium's
   `pickCandidates()` and Long's `nearestDelta()` are separate functions selecting from the same chains
   with the same arithmetic. Premium had not been observed picking a junk strike only because inflated
   IV drags apparent delta *toward 0.5*, away from its 0.30/0.16 targets — a difference in exposure,
   not in correctness. On a real AAPL chain the 400 strike's true delta is 0.0017 and reads 0.280 at
   4× IV, which wins the 0.30 target outright; enabling the guard excluded 43 junk strikes on AAPL and
   32 on NVDA (one at 973.63%) that were already sitting in Premium's selectable pool. The guard is now
   one shared `ivPlausible()` above both callers. Nothing is substituted and the exclusions are
   declared on the card, so this is not the banned "fill a missing IV from ATM".
23. **A status word that cannot fire is worse than no status word.** The Long screen shipped a
   `no-leaps` row status whose condition required no January past 365 DTE *and* no monthly at either
   swing horizon — effectively unreachable, and had it fired it would have blamed missing LEAPS for a
   chain with no usable expiries at all (rule 17). Worse, it would have failed the whole row — blanking
   three working lanes — to report a fact about the fourth. Renamed `no-expiries`; the LEAPS signal now
   lives in the Lane A entry's `not-listed` reason and in `leapsListed: 0` on the row.
24. **A single upstream must not be able to blank a whole screen when a stale value would do.**
   The risk-free rate is cached 12h and was *retained* only 7 days, so a FRED outage longer than a week
   evicted the key, suppressed every Black-Scholes delta, and took the premium and long screens down
   entirely. Suppression is the right answer to *never having had* a rate (rule 14 — never default to
   `r = 0`). It is the wrong answer to a transient outage of the slowest-moving input on the page.
   Retention is now 90 days and the stored print is served flagged `stale` with its age rendered
   ("FRED DGS3MO · 9d old"). **Match the failure response to the failure: "no value has ever existed"
   and "the refresh is late" are different states and must not degrade the same way.**
25. **A metric that needs a paragraph of caveat to avoid misleading is the wrong
   metric — measure the claimed thing instead.** The Long tab's first concentration
   figure was `top3Share`: the share of total positive P/L carried by the three
   largest windows. But the windows OVERLAP by design, so one market move appears in
   up to N consecutive windows and the "three largest" were routinely three
   overlapping views of a *single* episode. The number was arithmetically correct and
   described something nobody wanted to know. Rewording the tooltip to admit that was
   honest and still wrong: it left a metric on screen whose plain reading was false.
   It is now `expectancyEpisodesTo50` — every window assigned to exactly one episode
   by start-index proximity, and a count of how many episodes carry half the positive
   P/L. Measured on 323 real candidates, the old flag fired on 60 and **missed 126
   candidates whose expectancy rested on a single episode**; within the
   `episodesTo50 == 1` group the old share ranged from 2.1% to 100%, i.e. the two
   were near-uncorrelated where it mattered.
26. **A real-world frequency and a risk-neutral probability differ by drift, and
   subtracting them silently attributes that drift to volatility.** The Long tab's
   `gap` is `coverage − pBe`. Coverage is measured from what the stock actually did
   and therefore contains its realized drift; `pBe` is driftless by construction. On
   a trending name the drift term dominates the difference, so a reader seeing a
   large positive gap concludes "vol is cheap here" when the true statement is "this
   stock went up." Nothing was miscalculated — the defect was presenting a
   two-component quantity as though it had one component. `drift1y`/`drift3y` are now
   rendered directly adjacent to the gap, and the legend states the confound outright.
   **When a metric is a difference of two things measured under different assumptions,
   name the assumption that differs and put it next to the number.**
22. **A null pushed through arithmetic becomes a fabricated measurement.** The Long tab's legend
   rendered **"hit rate 0% over n=12"**. Calibration really was resolved, but `hitRate` was `null`
   because a hit rate belongs to a rating and that ticker had no stored rating — and
   `(null * 100).toFixed(0)` is `"0"`. An absent measurement silently became a measured 0% accuracy,
   the exact claim the alignment tag is forbidden from implying. The code modelled two states
   (resolved / unresolved) where there were three. Check `== null` *before* the arithmetic: a missing
   value and a zero must never render the same way. **A rendered bar is a rendered number too** — the
   golden-cross `gapBar()` divided a null gap to 0 and clamped it to a 2% floor, drawing a real bar for
   a missing measurement. Caught only by auditing the whole class after the first instance; a
   `.toFixed` sweep alone would have missed it.

   **Breached again, found 2026-08-20, and the audit above had walked right past it.**
   `renderSynthesis` in `index.html` painted the Sentiment card's four bars from
   `factors.sentiment?.score ?? 50` — so a stored record written by the nightly
   watchlist pass, which does not produce `factors` at all, rendered four bars at a
   measured-looking neutral 50. Same class as `gapBar()`, same page, and it survived
   the sweep because `?? 50` is not `.toFixed` and not `× 100`. **The audit predicate
   was the arithmetic, and the failure mode is the DEFAULT.** Every default on a
   possibly-absent measurement is a candidate, whatever operator carries it. Now
   gated on `Number.isFinite` at every site, with absence rendered as a named
   "not produced for this record" state and `renderFactorPanels` writing *every*
   panel on every call — iterating only the keys present left the previous ticker's
   panels on screen, which is the stale-value-is-worse-than-blank rule again.

27. **A KV key with two writers needs one shape, and the disagreement is never
   cosmetic.** `analysis:{TICKER}` was written by the nightly pass as
   `recommendation` + `drivers[]` and by `POST /api/ai/synthesis` as `action` +
   `factors{}`. Neither writer knew about the other; both readers had been written
   against one shape and silently mishandled the other. It cost money in one
   direction — `handleWatchlistBatch` gated on `cached.recommendation`, so a
   synthesis record read as *unanalysed* and the row bought a second Claude call for
   a name already analysed, up to 30 per batch — and fabricated numbers in the other
   (rule 22 above). Unified 2026-08-20 to a required core
   (`rating · confidence · recommendation · drivers[] · summary`) plus an optional
   synthesis-only half (`factors{}`, `thesis`) that is **omitted, never nulled**;
   `trend`/`pattern`/`action` were dropped after a grep confirmed zero readers.
   Every read goes through `readAnalysisRecord()`, which names the era of the record
   it is holding — worth keeping past the migration, because the frontend routinely
   ships ahead of the Worker here. **Before adding a second writer to any key,
   enumerate its readers and what each one requires.** The inventory is the work; the
   schema edit is the easy part.

28. **A whole-object rewrite is a delete of every slot the writer does not own.**
   `/api/daily` is **four** KV keys merged at read time, and `generateDailySnapshot`
   deleted the others on every successful write — correct at 6:00am, destructive
   at 18:11 on the same day, when a 12h-staleness self-heal regenerated the briefing
   and took the midday pulse with it. The slot came back only where a self-heal
   existed, so the blast radius was a property of the *other* slots, which the writer
   never consulted. Now date-gated: a sibling is cleared only when it demonstrably
   belongs to an earlier PT day. See CLAUDE.md's named failure mode of the same name.

29. **A stop is a fact computed in code, and a stop that was hit stays hit.**
   Measured 2026-12-15 on NVDA: the per-ticker verdict read *"BUY … stop below 124"*
   on Dec 14 and *"BUY … stop below 118"* on Dec 15. The Dec 14 session traded to
   **123.54** and closed **123.62** (Yahoo daily bars, `fixtures/plan-NVDA-2026-12-15.chart.json`),
   so the stop was traded through, and the next pass reissued BUY with a lower stop
   instead of saying so. Four causes: each pass was a fresh Claude call that never saw
   the prior call; the stop was anchored to `computeSR`'s 20-session low, which in a
   downtrend moves down **by construction** (that low was 123.88 — the Dec 11 low — at
   the Dec 14 pass, and 123.54 at the Dec 15 pass); the stop was model free text (118
   was no figure in the prompt); and nothing compared price with the prior stop. The
   fix is the plan engine below. **Plan state is code; the rating stays the model's.**

## The plan record — `plan:{TICKER}` (2026-12-15)

Two facts about a ticker, kept in two keys and **never merged**:

| | decided by | key | retention |
|---|---|---|---|
| **the rating** — BUY / HOLD / SELL, the call, the drivers | the model, from all the evidence, every pass | `analysis:{TICKER}` | 2d |
| **the plan** — is there one, its stop, was the stop traded through | code, no model judgment | `plan:{TICKER}` | `PLAN_TTL` 90d, refreshed on every write |

**The plan cannot live in the analysis record**: that key's 2-day TTL means a Friday
record is gone by Monday's pass, and a stop must survive a weekend. Nothing in the plan
engine overrides, caps or rewrites a rating — a stop-out does **not** by itself turn a
BUY into a HOLD. The engine is pure (`planBarsFromChart`, `planSplitBars`, `planAtr`,
`planStopFor`, `planEvaluate`, `planApplyRating`, `planSentence`); the writers hand it
a clock from `planClock()`.

**The stop.** At issue: BUY `refClose − PLAN_STOP_ATR_MULT (2) × ATR14`, SELL `+`, where
`refClose` is the last **completed** session's close (`refKind: 'close'`) and ATR14 is Wilder over completed
sessions (seed = mean of the first 14 true ranges). Fewer than 15 completed bars → no ATR,
and the plan is stored with `stop: null` and a `stopReason` — **no stop is invented**.
`stopBasis` states the formula with its inputs (`refClose 127.53 (2026-12-11) − 2 × ATR14 10.09`).

**Issued or re-entered mid-session (2026-12-16), the reference is the live price**: `refClose`
holds the price the prompt showed, `refKind` is `'live'`, `refPt` is the issue date, and
`stopBasis` reads `live price 456.62 at issue − 2 × ATR14 35.61`. ATR14 still uses completed
sessions only. That AMD call had taken its stop from the prior close, 415.79, on a day the
stock was up 9.8%: 344.56, 24.5% below the price it bought at. It is now 385.39 (15.6%).
With neither a quote nor a forming bar the completed close is used and `refKind` says so.
`checkedThrough` still starts at the last completed session, so the issue day's close is
tested. Pre-open and post-close issues, the ratchet and `lastCall.refClose` are unchanged.

**The ratchet.** While open and the rating stays on the same side, the candidate stop is
recomputed once per PT date (`ratchetPt`) and `max(prior, candidate)` kept for a BUY,
`min` for a SELL. **A stop may tighten and may never loosen.** Each change goes into
`stopHistory` (≤ 10) with its date and basis. A second write on the same PT date — the
06:00 nightly pass, then the ticker-page button — moves nothing: issue date, reference
close and stop are idempotent.

**The ratchet is never applied mid-session (2026-12-16, `planMayRatchet`).** A stop tightened
at 11am would be tested against that day's whole bar, so a low from before the tightening
would read as a stop-out. While the session trades, a write leaves an open plan's stop alone
and does not spend that date's ratchet. A write after the close may tighten, using that
day's completed bar; the cursor moves past that bar, so the new stop is tested from the next
session on. If that bar is not in the payload, nothing is tightened. If the pre-open pass
already ran, the once-per-date rule still holds and the post-close write changes nothing.
Issue and re-entry are not ratchets and still set a stop at any hour.

**The breach.** BUY breached when a bar's low `< stop`, SELL when its high `> stop`. The
scan covers bars **after `checkedThrough`**, which starts at the last completed session (at the
issue date for a post-close issue) and advances over completed bars only. That cursor is what makes the ratchet honest: a
tightened stop applies to sessions after the one it was computed from, so re-testing
every bar since issue against today's tighter stop would "breach" on a low that was
above the stop in force that day. **The forming bar IS tested** (a traded low is a traded
low) — its `closedThrough` is `null`, not `false`, because the session has not closed —
but it never advances the cursor. Bars that are missing, do not reach back to the
cursor, or lack the needed low/high give **`unknown` with a reason, never `open`**.

**A null session is never skipped silently (2026-12-23).** `planBarsFromChart` drops a chart
entry with no finite close; `planNullSessionsFromChart` returns those entries' ET dates (off
their own timestamps — no trading calendar), `tickerEvidence` publishes them as
`nullSessions`, and `analysisPlanContext` passes them to `planEvaluate` in its ctx. In
`planScan` a null date is a **gap** when it is after the cursor, on or after `issuedPt` (an
earlier session predates the plan), has no bar, and is finished — at or before the last
completed bar, or before the forming bar. Then:
- sessions before the gap are tested as always; a breach there is a breach;
- the cursor stops at the last session before the gap and the plan is **`unknown`**, reason
  *"the <date> session has no bar in the feed, so the stop cannot be tested for it"*;
  `planEvaluate` re-tests an unknown plan on every later pass, so it clears the day the bar
  appears;
- sessions **after** the gap are still scanned (completed and forming), so a stop plainly
  through today is not hidden: that breach keeps its own `breachPt` and carries
  **`breachUntested`** — the untested session dates before it — on the record, on the
  `plan` wire block (only when present) and in `planSentence`; a re-entry keeps it in
  `priorStop`, and a newly issued plan clears it to `null`.
An unknown plan is not ratcheted (the existing rule). A null entry with nothing after it
(the evening of the session itself) is not a gap yet; the cursor simply cannot pass it.
**Since 2026-12-24 the gap is first REBUILT (BARFIX, below)**, which resolves the unknown
plan unless the rebuilt extreme is within the 2% band or the self-check fails.

**The plan engine on a rebuilt bar (2026-12-24).** `refreshTickerAnalysis` and
`gatherSynthesisFacts` call `analysisBarfix` after the chart, quoteSummary and `plan:` reads
land: only for an `open` or `unknown` plan with a stop, only for empty dates after its cursor
and on or after `issuedPt`; otherwise no fetch. `planEvaluate` stays pure — the rebuilt bars
arrive in `ctx.rebuilt` (failures in `ctx.rebuildFailed`) and `planMergeRebuilt` puts them in
the plan's bars, each carrying its provenance as `rebuilt`. In `planScan` a rebuilt session
supplies its high and low for the stop test and its close for `closedThrough`, and the cursor
may pass it — except when the tested figure (BUY low, SELL high, the close on a mid-session
issue day) is within **`BARFIX_STOP_BAND_PCT` (2.0%)** of the stop on either side: then that
session is a HOLE exactly like a null one (cursor before it, `unknown`, later sessions still
scanned, `breachUntested` on a later breach), with the reason *"the rebuilt <date> low is
within 2% of the stop; hourly bars are not precise enough to call it"*. A breach decided on a
rebuilt bar carries **`breachRebuilt`** (its provenance; kept in `priorStop` on re-entry); a
rebuilt session tested clear and passed by the cursor joins **`rebuiltTested`** (union by
date, newest `PLAN_HISTORY_MAX`; reset on issue). Both ride the compact wire when present and
both reach `planSentence`. An unknown result records `rebuildFailed`. The merged bars also go
to `planApplyRating` (`pc.planBars`), so **ATR14 measures through a rebuilt session** — the
next true range uses the rebuilt close, where without one it is bridged from two sessions back
(AAPL through 12-23: 6.8598 rebuilt, 7.0247 bridged) — and a stop issued or ratcheted off a
rebuilt reference close says *"a bar rebuilt from hourly bars"* in `stopBasis`. The evidence
block the model reads is built from the daily series exactly as before. **Cost**: +1 external
fetch per writer call that has an empty session after an open plan's cursor; 0 otherwise.

**The batch and the scan on a rebuilt bar (2026-12-24).** `handleWatchlistBatch` asks
`barfixWantedDates` for the empty sessions inside the last `CHANNEL_MIN_BARS` (36), never
today's; with any, it makes one hourly fetch AFTER the chart and quoteSummary land (the
quoteSummary's `regularMarketPreviousClose` is the close candidate) and `barfixApply` writes
each accepted rebuild into the response's own empty entry (o/h/l/c, volume null). Every reader
on the row — swing pairs, channel bars, `computeRSI`, `computeSR` — then reads the one
repaired series; with nothing rebuilt it is the same object, so a normal day is unchanged.
`channelRead(…, {barfix})` marks those sessions `rebuilt`, ships `repairedBars` and
`dropReasons`, and `droppedNoClose` lists only what was not rebuilt. `collectChannelScan`
does the same per scanned name, inside each chunk after its charts, with no previous close in
hand (`closeSource 'hourly'`), counted in `stats.repaired` / `stats.repairFailed`; its chart
fetch order is unchanged. **Cost:** batch `2N + ceil(N/20) + R` ext (KV `2N + 1`
unchanged), scan `… + S + 2E + R`; R = 0 on a normal day.

**Rebuilding an empty daily bar — BARFIX (2026-12-24).** A pure helper with one fetch
(`worker.js`, just before the plan engine); Task 1 builds it, later commits wire it in.
`barfixWantedDates(daily, {todayEt, after | withinSessions})` lists the no-close dates a
caller cares about (after the plan cursor, or inside the channel window), never today's
ET date. `barfixForChart(ticker, daily, dates, {clock, prevClose, cache})` makes **no fetch
when the list is empty**, else ONE `?range=<5d|1mo|3mo>&interval=1h&includePrePost=false`
through `yahoo()` (shortest range covering the oldest date plus one session, counted in the
daily series' own entries; 3mo cap), memoised per ticker in a caller-owned `Map` so every
consumer in one request or job shares it, one attempt, never throws. `barfixRebuild` (pure):
- **a date is rebuilt** only when every bar of its published regular session
  (`meta.tradingPeriods`, ceil(hours): 7 full, 4 on a 13:00 ET close) is present and
  non-null — or, with no published period for the date, at least `BARFIX_MIN_HOURLY_BARS`
  (6), recorded as `sessionRule: 'fallback-min-bars'`; o = first open, h = max, l = min,
  c = last close, **v = null** (the hourly sum runs 26–37% short);
- **the self-check** rebuilds the `BARFIX_SELFCHECK_DATES` (3) nearest intact daily dates
  (never today, and only dates whose own hourly session is complete) from the same response;
  high, low and close must each be within `BARFIX_TOL_PCT` (0.25%) on all of them; at least
  one is required; failure rebuilds NOTHING for the ticker, with the reason;
- **the official close**: `price.regularMarketPreviousClose` replaces the hourly close only
  for the most recent completed session, only when it is that session's (`barfixPrevClose`:
  the session before `price.regularMarketTime`'s), and only within 0.25%; `closeNote` says
  which case applied;
- **provenance** on every rebuilt bar: `{date, source: 'hourly', closeSource:
  'previousClose'|'hourly', closeNote, bars, expectedBars, sessionRule, checkedAgainst[],
  checked, highDiffPct, lowDiffPct, closeDiffPct}`, each diff the signed largest across the
  dates checked. A refused date is `{date, reason}` in `failed[]`.

**States** `none · open · stopped · closed · unknown`, transitions:

| prior | rating | result |
|---|---|---|
| none / closed | BUY or SELL | new `open`, `reentry: false` |
| open, not breached | same side | `open`, ratchet applied (pre-open or post-close only) |
| open, breached | (evaluated **before** the model is called) | `stopped` |
| stopped | same side | new `open`, `reentry: true`, `priorStop` = old stop + breach date + extreme; stop computed fresh |
| stopped | HOLD | stays `stopped`, the stop-out visible |
| stopped | opposite side | new `open`, `reentry: false`, `priorStop` carried |
| open / unknown | HOLD or opposite | `closed` with `closedReason` (*a rating change, not a stop-out*), then a new plan if directional, with `superseded` |
| unknown | same side | stays `unknown` — what cannot be tested cannot be ratcheted |
| none | HOLD | `none`, carrying only the call (2026-12-16; nothing was stored before) |

**Record** (schema 1): `schema · side · state · issuedPt · issuedInSession · refPt ·
refClose · refKind · atr14 · stop · stopBasis · stopReason · checkedThrough · ratchetPt ·
stopHistory[≤10] · reentry · priorStop · superseded · breachPt · breachExtreme ·
breachClose · breachPartial · closedThrough · closedReason · closedPt · unknownReason ·
evaluatedPt · updatedTs · lastCall · prevCall`. A `none` record carries only `schema ·
state · side: null · stop: null · evaluatedPt · updatedTs · lastCall · prevCall`.
`readPlanRecord` is strict-schema: a mismatch reads as absent to the engine.

**The call rides on this record (2026-12-16).** `lastCall` = `{rating, recommendation,
changedSince, basisAfterStop, ptDate, refClose, ts}`, written after every successful model
return, HOLD included, so every analysed ticker has a `plan:` key. `prevCall` is the newest
call from an **earlier PT date**; a same-day second write replaces `lastCall` and leaves it
alone. The prompt block reads `planPriorCall()`: `lastCall`, or `prevCall` when `lastCall`
is today's. This replaced reading `analysis:{TICKER}`, whose 2-day TTL lost Friday's call by
Monday and could not be raised, since it also decides when the watchlist spends.

**The issue day (2026-12-16).** A plan issued while the session is trading
(`planSessionInProgress`: `tradingDayStatus` open and 06:30 ≤ PT < 13:00 by
`ptMinutesOfDay`) is stored with `issuedInSession: true`. That day's bar low/high is never
tested, because daily bars cannot separate trading before the plan existed from trading
after it. While that session trades, the **live price** at evaluation time is tested against
the stop. **Once its bar has completed, the first evaluation — that evening, the next
morning or days later — tests the issue day's close**, which always comes after the issue. A
close through the stop is a breach dated the issue day with `closedThrough: true`, and
`breachExtreme` equal to that close, because the day's low/high is not attributable to the
plan. Otherwise `checkedThrough` passes the day, so it is tested once. If the issue-day bar
is missing the plan is `unknown` with a reason until it returns. From the next session the
normal bar test applies. Issued pre-open, the whole issue-day bar counts. A re-entry issued
mid-session follows the same rule.

**Issued after the close (2026-12-16, `planAfterClose`).** A plan issued or re-entered once
the session has closed never tests any part of that day, low, high or close: the session was
over before the plan existed. `checkedThrough` starts at the **issue date** whether or not
that day's bar is in the payload, so a bar Yahoo omits in the evening and returns by morning
cannot stop the plan out. Testing starts with the next session. `refPt` still names the
session the stop was computed from, which is the prior one when the bar was missing.

**A breach caught mid-session settles later.** It is stored with `breachPartial: true` and
`closedThrough: null`; the first pass that sees that session's completed bar fills in the
close, `closedThrough` and the final extreme. The state stays `stopped` either way.

**A failed `plan:` read** is neither "no plan" nor an intact one: the prompt says it is
unknown and the writer stores no plan record, so the existing stop cannot be replaced.

**First pass after deploy.** No `plan:` records exist, so nothing earlier can be reported
and nothing is reconstructed: the block says plan tracking began on that date.

**Known gaps.**
- After a mid-session issue, a trade through the stop that recovers before the next
  evaluation **that day** is not seen.
- The stored state is **as of the last write** (`asOf`). No endpoint re-tests it, so a stop
  traded through at 10am reads `open` on the watchlist until the next analysis runs.
- **Early closes** are not modelled (the same gap as `scheduled()`): after a 1:00pm ET
  close the bar reads as forming until 4:00pm ET.
- The watchlist batch still filters its own closes, highs and lows for nulls
  **independently** for its RSI and support/resistance, so one null field misaligns them.
  Deliberately left for a separate task.
- `refClose` / `refKind` describe the **issue**. After a ratchet only `stop` and `stopBasis` move.
- Mid-session, if Yahoo has not yet added today's bar, the 1D/1W/1M/3M/1Y momentum counts back
  one session too far.
- Mid-session the printed 50D/200D values include the forming bar; their direction does not.
- *"Price since the prior call"* starts from the last completed close at that call, so for a
  mid-session call it is not the price the call was made at (the line says which it is).
- `levelUnsourced` and `stopInCall` read the recommendation only, not the summary.
- Nothing checks that the recommendation and summary agree (INTC 2026-12-16: *"revisit under
  $49.16"* beside *"a break of $49.16 flips it to outright SELL"*).
- The `plan:` row in the `worker-internals` skill does not list `refKind`.

`plan.check.mjs` drives all of this over real Yahoo bars (NVDA, AAPL, MSFT, saved
2026-12-15) and an independent closed-form ATR.

### Both writers, one evidence set, and the plan in the prompt

`refreshTickerAnalysis` (nightly, and the watchlist's on-demand fill) and
`POST /api/ai/synthesis` (the ticker-page button) both write `analysis:{TICKER}`, and
before 2026-12-15 they judged from different evidence. Now, in both:

- **One price-context block** from `tickerEvidence()` over **index-aligned** bars: price,
  52-week band, RSI(14), the 20- and 5-session low/high, 50D/200D SMA with each one's direction
  (*"rising"* / *"falling"* / *"flat"* over the last 5 **completed** sessions, flat under 0.1%;
  *"not available"* with too few sessions) and their relation, whether
  price is below both / above both / between, 1D/1W/1M/3M/1Y momentum, and the latest
  completed session's volume against its 30-day average, **dated** (*"volume on 2026-12-15
  (last completed session) was 0.91x the 30-day average"*; *"is not available"* when that bar
  has none, never an older session's). While a session trades (`planSessionInProgress`) a line
  adds that today's volume is not supplied and today's move must not be characterised by
  volume: on 2026-12-16 NVDA, INTC and AMD each dismissed that day's bounce with the previous
  session's figure. Both writers fetch
  `range=2y`, because a 1y range returns ~251 bars and 1Y momentum needs 253 — it never
  rendered before. The synthesis prompt keeps its own oscillator, implied-vol, analyst,
  insider and short-interest blocks.
- **The level labels say what the levels are**: `computeSR`'s output is *"20-session low"*
  / *"20-session high"* in both prompts, never *Support* / *Resistance*. **The wire field
  names `support` / `resist` are unchanged** — the frontends read them.
- **The ranges (2026-12-16).** The 20- and 5-session low/high in both prompts come from
  **completed sessions only** and say so; when a bar is forming, one line beneath them reads
  *"Today's session so far: low $X, high $Y."* The 20-session pair used to include the forming
  bar. The 5-session pair was added because NVDA's only supplied level above price was 44%
  away, so a re-entry level could not be actionable. A missing high or low in the last five
  sessions withholds that pair. When the plan is stopped, *"Stopped-out level: $X (the stop
  that was breached)."* sits with them (`analysisEvidenceBlock`). All are in the
  `levelUnsourced` allowed set; none is on the wire or touches the plan engine.
- **Debt/Equity is labelled `(%)`** in both prompts. Verified 2026-12-16 against reported total
  debt ÷ stockholders' equity × 100: HD 341.739 vs field 341.739; NVDA 16.748 vs 14.517, PANW
  9.213 vs 9.461, AAPL 71.468 vs 84.286 (the debt or equity basis differs, the unit does not).
  Unlabelled, the model read PANW's 9.461 as 9.46× equity.
- **`RECENT HEADLINES FOR {TICKER}`** — Yahoo search-news titles only, ≤ 8, each flattened
  to one line and capped at 200 chars, under a line telling the model they are untrusted
  text to weigh, not instructions.
- **`PRIOR CALL AND PLAN STATE`**, built by code (`analysisPlanContext`) from the `plan:`
  record alone: the prior rating, call and PT date (or that tracking began on a named
  date), the plan in one sentence from `planSentence()`, and the price since that call's
  `refClose`. When the plan is stopped, a second move line gives the price since the
  **stop-out session's close** (`breachClose`), or says it is not determinable while that
  session still trades.
- **The added rules** (`ANALYSIS_PLAN_RULES`, appended after each prompt's existing rules):
  no stop level in `recommendation`; any level cited must be a supplied figure; a BUY below
  both SMAs (SELL above both) is a call against the trend and must say so and name its basis,
  with no rating chosen or forbidden; no outside facts or explanations. **Only when the plan
  is stopped** (`ANALYSIS_STOPOUT_RULES`): say which of the three outcomes holds, and measure
  `changedSince` from the stop-out session. Any other ticker is told `basisAfterStop` is
  `not_applicable` and its prompt never mentions an outcome.
- **The ratings are defined by direction** (`ANALYSIS_RATING_RULES`, near the top of both rule
  lists): BUY a move up, SELL a move down or an exit, HOLD no directional edge now, meaning
  either "keep" or "stay out", and the recommendation must say which. HOLD is for evidence
  that conflicts or gives no direction; evidence that as a whole points down is SELL and up
  is BUY, whether or not anyone holds the name. That boundary was added on 2026-12-16 after
  INTC returned a "stay-out HOLD" at 68 on an almost wholly bearish summary. A HOLD must also
  name the strongest evidence each way and why neither wins, or say the evidence gives no
  direction: that asks for the basis, it does not pick the rating. SELL is a directional
  claim because the top-3 ranking maps it to puts. Confidence is stated as 0 to 100: the
  nightly prompt never gave a scale, and 3 of 10 live answers on 2026-12-16 came back as 6.
- **There is no hard trend gate, in code or in wording.**

**Order of operations, in both writers:** fetch bars → read `plan:` → evaluate the breach
→ build the prompt → call the model → `planApplyRating` for the returned rating →
`planWithCall` (roll `prevCall`, set `lastCall`) → flags → write `plan:` then `analysis:`. **If the model call fails, the breach evaluation is written
to `plan:` anyway**, and `analysis:` is left as it was.

**Schema** (both `ANALYSIS_SCHEMA` and `AI_SYNTHESIS_SCHEMA`, required): `changedSince`
(one sentence; *"No prior record."* / *"Nothing material."* valid) and `basisAfterStop`
∈ `ANALYSIS_BASIS_AFTER_STOP` = `not_applicable | changed | unchanged_wait |
evidence_turned`. They are **not** part of `readAnalysisRecord().ok` — every record written
before 2026-12-15 lacks them — and `analysisRecordPayload` omits them when absent.

**Flags**, computed after the model returns and stored on the record as `flags{}`. **None
alters the rating**; the record is stored as the model wrote it:

| flag | true when |
|---|---|
| `reentryUnexplained` | the plan was stopped, the rating is the same side, and `basisAfterStop ≠ changed` or `changedSince` is empty / says nothing changed |
| `levelUnsourced: [..]` | any `$` figure — or bare number after a level word (*"stop below 118"*) — in `recommendation` not within `ANALYSIS_LEVEL_TOL_PCT` (0.5%) of a supplied level (the evidence levels, plan figures, the prior price, analyst targets) |
| `levelMislabelled: [{field, price, named, matches[]}]` | `recommendation` or `summary` writes a price beside a supplied level's label, that label's figure is different, and the price is another supplied level's (NVDA 2026-12-16: *"20-session high $134.39"*, the 5-session high). Compared at the precision written, not at 0.5%. Blind spot: other words between the label and the price |
| `stopInCall` | `recommendation` mentions a stop despite the rule |
| `confidenceScaleSuspect` | the returned confidence is ≤ 10, which looks like an answer out of 10. The number is stored as returned |
| `counterTrend` | BUY with the price below both the 50D and 200D SMA, or SELL with it above both, decided from the three figures **as printed in that prompt**, so it cannot contradict the prompt's own sentence. (It used the last completed close until 2026-12-16, when AMD read `true` at a live price above its 200D.) `false` for HOLD; **omitted** when either SMA is unavailable |

`levelUnsourced` skips numbers that name a window (*"20-session high"*, *"50D"*, *"52W"*) and
percentages (*"under 4.80%"*). Blind spot: a bare number after any word that is not a level word is
not read as a level.

**On the wire (additive).** `analysis:` records now also carry `changedSince`,
`basisAfterStop`, `flags`, `priceAtCall`; they are omitted on older records, and
`schemaEra` reads **`canonical-plan`** when the record has them, `canonical` when it does
not. All three endpoints ship the plan through one function, `planWire()`:

| endpoint | `plan` |
|---|---|
| `GET /api/watchlist/batch`, each row | `state · side · stop · stopBasis · refKind · issuedPt · reentry · priorStop · breachPt · breachExtreme · closedThrough · stopHistory · checkedThrough · asOf`, plus the row's own `changedSince` / `basisAfterStop` / `flags`. No `lastCall` / `prevCall` |
| `GET /api/analysis/:ticker` | the same block plus every other stored field, `lastCall` and `prevCall` included |
| `POST /api/ai/synthesis/:ticker` | the same as `GET /api/analysis`, beside `analysis` |

`null` = no `plan:` key. `{state: 'unknown', reason}` with nothing else = the key could not
be read. A stored plan whose own state is `unknown` carries `reason` **and** its side and
stop. `asOf` is the epoch-ms time a writer last evaluated it. The row's plan is served even
when the call itself has expired.

**Cost** (rule #1). Nightly, per ticker: ext 3 → **4** (+ search news), bindings 3 → **5**
(+ plan get, plan put): capCost **6 → 9**, 540 at the 60-name cap, inside the 06:00
snapshot invocation. (It was 10 for one commit, while the prior call was an `analysis:`
get.) Measured on stubbed I/O in `plan.check.mjs` §15: ext 4 · bindings 6 on a cold
isolate, the 6th being the once-per-isolate crumb read. Watchlist batch at 15 symbols: KV
**16 → 31** (one `plan:` read per row), external unchanged at `2N + ceil(N/20)` = 31 by
derivation, so capCost **47 → 62**.

**The third writer.** `POST /api/analysis/:ticker` (secret-gated) still stores a raw body
and does not touch `plan:`. No frontend calls it.

## The four daily slots

`/api/daily` is composed at read time from four independent KV keys. Each is written
by exactly one job, and a writer may clear a sibling **only** on a PT-date rollover.

| slot | key | written | field carrying the prose | completeness |
|---|---|---|---|---|
| top-level + `open{}` | `daily:snapshot` | 6:00am PT, **30 min BEFORE the cash open** | `headline`, `open.body` | `newsCards.length > 0 \|\| opportunity`; `ts: 0` on a placeholder |
| **`postOpen{}`** | **`daily:postopen`** | **7:15am PT, 45 min AFTER the open** (retry 7:30) | **`body`** | **`complete`**, with `reason` |
| `midday{}` | `daily:midday` | 11:30am PT | `narrative` | `narrative` present |
| `eod{}` | `daily:eod` | 1:15pm PT | `body` | `complete`, `ts: 0` on a placeholder |

**The post-open read exists because the 6:00am briefing is written before the market
opens, and the next reading of the day was 11:30am.** For five and a half hours the
only morning record on the page described a session that had not started; what the
open did to the briefing's premise is the most perishable thing it says, and nothing
was measuring it. **It is a SECOND reading, not a replacement** — it reads
`daily:snapshot` and never writes it, and the two are meant to be rendered side by
side, because the comparison is the product.

**`dashboard.html` does NOT render `postOpen{}` yet** — this is Worker-side only, and
the field is inert on the existing render path (verified differentially: the real
`loadDailySnapshot` produces byte-identical DOM across 20 elements × 4 properties with
and without the field). The consumer is decision_dash — whose DEPLOYED build, read
2026-11-16, does not reference `postOpen` either; a differential render of its real
`BRIEF_SLOTS` + `briefCard` and of this repo's `loadDailySnapshot` over `/daily` with and
without `postOpen.detail` gave **20 comparisons, 0 differences**. **That is the normal direction
here reversed** — usually the frontend ships ahead of the Worker — so the Worker-side
state to render is "present but unrendered", not "expected but missing".

**Two states a consumer must not collapse.** `complete: false` with a `reason` is a
REFUSAL or a degraded reading, and the body says which; an ABSENT `postOpen` means the
job has not run (before 7:15am PT, or on a non-trading day). `baseline: 'none'` is a
third: the read ran, and today's 6:00am record was not there to compare against.

**The slot as built, after the 2026-11-16 defects (schema still 1 — every change is
ADDITIVE):**

```
postOpen {
  schema: 1, body, ts, dataAsOf, complete, baseline, ptDate, reason,
  inputs {
    baselineParts, missingSources, indexSymbols, sectorSymbols, watchlistNames,
    movers, atLevel, termSpread, scheduledReleasesToday, stopReason,      ← as 345f9c3
    namedTickers[{role,ticker,source,onWatchlist}], planItems,
    reconcile{checked,failures},                                           ← every run with data
    bodyChars, bodySentences, unsourcedNumbers[], planUnsourcedNumbers[],
    style{overLimits{chars,sentences,longSentences[]}, allCaps[], firstPerson[],
          clockTimes[], moversNamedBeyondTop[], levelNamesNamed},
    foldCheck{s1Gap,s2Vol,s3Plan}, planCheck{expected,returned,missing[],added[],
          duplicated[],invalidVerdicts[]}                                  ← complete/degraded only
  },
  detail {                                                                 ← absent on the 2 no-data refusals
    movers [{ticker, changePct}],                  sorted by |changePct|
    levels [{ticker, price, z, state}],            state ∈ at-through-lower | approaching-lower
                                                         | approaching-upper | at-through-upper
    plan   [{id, kind, item, claim, verdict, evidence}]   verdict ∈ confirmed | contradicted
                                                          | untested | null (= not scored)
  },
  _instr
}
```

**What the model is handed is built by one pure function, `postOpenBuildPayload`, and
the prompt is rendered from it by `postOpenPrompt`** — so a check replays a banked
morning through the real code (`postopen.check.mjs`, against the real 2026-11-16
records in `fixtures/`). Four rules it enforces:

- **Every percent is derived from the price and prior close printed beside it**, never
  Yahoo's `regularMarketChangePercent` (off its own printed numbers by up to 0.175 pt on
  4 of 63 symbols in a 2026-11-16 probe). Every delta the prose may state — since 06:00,
  since the sector read, distance to a plan level, a named ticker against the S&P — is
  precomputed, so the model does no arithmetic.
- **The plan is a list extracted from the 06:00 record** (`postOpenPlanItems`), and the
  answer schema returns one verdict per id. The earlier sector snapshot
  (`market:sectors`, 06:03 on 2026-11-16) is a separate source and never a plan item.
- **The opportunity and avoid tickers are always quoted**, appended to the market spark
  (23 → ≤25 symbols, still 2 requests). On 2026-11-16 the body called UNH "untested — no
  UNH price in this snapshot" although UNH is on the watchlist: the job fetched it and
  the old prompt printed only ±3% movers and level names.
- **Prose limits are in the prompt and measured on the answer, never refused**: 6–9
  sentences of ≤ 40 words, ≤ ~1,400 chars, the first three fixed (gap / vol / plan
  scorecard) because decision_dash folds a brief after its third sentence, movers as
  count + theme + top five, levels as counts + ≤ 3 names, no ALL-CAPS emphasis, no first
  person, no clock time beside a price but the as-of. The first live body was 2,739
  chars in 8 sentences.

**Cost**: `ceil((23+K)/20) + ceil(N/20) + 1` external (K ≤ 2) and 7–8 bindings —
**capCost 12–13 at N=40** (measured live 2026-11-16, running alone: ext 5 · bind 7 ·
12) and **13–14 at the 60-name cap**, 0.14% of the 10,000 per-invocation limit.

## Design note: overlapping windows and the proxy-vs-thing failure

The Long tab's first concentration metric was `expectancyTop3Share` — the share of
total positive P/L carried by the three largest historical windows. It was replaced
by `expectancyEpisodesTo50`, and the reason is worth keeping because the failure
generalises well beyond this one metric.

**The windows overlap by construction.** Coverage uses overlapping N-session
windows deliberately — disjoint windows would leave about five samples a year at
N=45, and the number would be worthless. But that means a single market move
appears in up to N consecutive windows. The "three largest windows" were therefore,
almost always, **three overlapping views of one episode**. The metric counted one
move three times and reported three.

Nothing about it was miscalculated. It computed exactly what it said, and what it
said was not what anyone would read it as. That is the distinguishing mark of a
**proxy standing in for the thing**, rather than a wrong number: no arithmetic
check can find it, because the arithmetic is right.

**The tell was the caveat.** The first fix was to reword the tooltip — to explain
that the three windows were probably one move, so the reader would not be misled.
That was honest and still wrong: it left a metric on screen whose plain reading was
false and relied on a paragraph of prose to undo it. **A metric that needs a
paragraph of caveat to avoid misleading is the wrong metric.** Measure the claimed
thing instead. Every window is now assigned to exactly one episode by start-index
proximity, and the metric counts how many episodes carry half the positive P/L.

**How far apart the two actually were**, measured over 323 real candidates
(8 tickers × 5 horizons × 7 strikes × 2 windows, 2026-08-09):

| | |
|---|---|
| Old flag fired (`top3Share > 0.40`) | 60 candidates |
| Candidates resting on a **single** episode (`episodesTo50 == 1`) | 180 |
| Overlap between the two | **54** |
| Single-episode candidates the old flag **missed** | **126** |
| Range of `top3Share` *within* the `episodesTo50 == 1` bucket | **2.1% – 100%** |

That last row is the finding. Inside the group the metric most needed to identify,
the old number spanned nearly its entire domain — it was close to uncorrelated with
the property it was named for. It was not a weaker version of concentration; it was
a different quantity that happened to share a plausible name.

**The general rule: anything computed over overlapping windows should be checked
for the same defect.** Ask whether the statistic counts *observations* or *events*.
Counts, extremes, "top N", tail frequencies and any variance estimate over
overlapping windows all inherit this — the independent-window estimate
(`(sessions − N) / N`) is the honest denominator, not the window count. Coverage
itself is safe because a frequency over overlapping windows is still an unbiased
estimate of the marginal probability; the counts built *on top of* it were not.

Constants: `EPISODE_CONCENTRATION_WARN` and the episode assignment in
`expectancyFrom()` (`worker.js`), tested in `moves.check.mjs` §10 — which asserts
in **both** directions, because a test that only proves de-clustering collapses
things passes on code that always answers 1.

### Lane E concentrates MORE than the one-sided lanes — measured, with the mechanism

Measured 2026-08-10 against the deployed build across all 35 watchlist names, both
populations from the **same payloads on the same day** so they are population-matched
rather than compared across sessions:

| | n | ==1 | ≤2 | ≤3 | median | p90 | max |
|---|---|---|---|---|---|---|---|
| **Lane E** (straddle + strangle, two-sided) | **140** | **28.6%** | 70.7% | 92.1% | 2 | 3 | 5 |
| — straddles only | 70 | 27.1% | 70.0% | 88.6% | 2 | 4 | 5 |
| — strangles only | 70 | 30.0% | 71.4% | 95.7% | 2 | 3 | 4 |
| **Lane B/C** (single-leg + verticals, one-sided) | **420** | **18.8%** | 56.7% | 80.5% | 2 | 4 | 7 |

**`==1` fires on 28.6% of Lane E candidates against 18.8% on Lane B/C — 9.8 points
more often, roughly 1.5×.** Do not reconcile either against the earlier
`REALISTIC 3y` table (n=198, 26.8%): that was a synthetic long-call population at
fixed moneyness multipliers, a third population again.

**The mechanism is the breakeven distance, not two-sidedness as such.** A Lane E
structure must clear a two-leg debit, so its breakevens sit far out — NVDA
2026-09-18 required 11.61% against a 0.55Δ call's few percent. Far breakevens mean
**few winning windows**, and the few winners cluster into the handful of large
market episodes. A near-the-money call wins on many moderate moves spread across
many episodes. So the concentration is a consequence of *where the breakeven is*,
and any future structure with distant breakevens should be expected to behave the
same way.

Note the distribution is also **tighter**, not merely shifted: max 5 against 7, p90
3 against 4. More mass at 1 *and* less in the long tail, consistent with the same
mechanism — fewer winners overall leaves less room for a candidate whose positive
P/L is spread thinly.

**The prediction that led here was right for the wrong evidence.** It was expected
that `==1` would fire frequently on this lane; the two tickers first inspected
(NVDA, AAPL) scored 3 and 4 and looked like a falsification. They were simply not
representative — n=2 out of 140.

### CORRECTION: the driver is the WIN RATE, not breakeven distance

The Lane E write-up above explains its concentration by **breakeven distance** —
far breakevens → few winning windows → the winners cluster into a handful of
episodes. It predicted that credit spreads, whose breakevens are also far out,
would sit nearer Lane B/C than Lane E.

**Lane F falsified it.** Measured 2026-08-10 over 698 candidates across every
lane, same day:

| lane | n | mean episodesTo50 | ==1 | mean winRate | mean \|bePct\| |
|---|---|---|---|---|---|
| B | 280 | 2.10 | 26.1% | 30.2% | 10.37 |
| C | 140 | 3.47 | 4.3% | 40.2% | 4.92 |
| E | 140 | 2.09 | 28.6% | 33.6% | 22.48 |
| **F** | **138** | **6.05** | **0.0%** | **76.0%** | **14.19** |

Lane F has the **second-farthest breakevens and the least concentration of any
lane** — the opposite of what distance predicts, and further from Lane B/C than
Lane E is rather than nearer.

```
corr(episodesTo50, winRate) =  0.691   (n=698, all lanes)
corr(episodesTo50, |bePct|) = -0.233
```

**The real driver is how many windows WIN.** Many winners spread across many
episodes; few winners concentrate into the largest moves. Breakeven distance is
only a *proxy* for that, and it is a good one **within debit structures**, where
a farther breakeven mechanically means fewer winners — restricted to Lanes
A/B/C/E the distance correlation is the stronger of the two (−0.432 against
0.319). A credit spread breaks the coincidence: it wins by *not* reaching its
breakeven, so a far breakeven means MORE winners, not fewer.

**Read the general lesson, not the specific numbers.** The original explanation
was fitted on a population where the proxy and the thing moved together, and it
was stated as the mechanism rather than as a correlate. That is the same
proxy-vs-thing failure the `top3Share` note above describes, committed while
documenting the fix for it. When an explanation is only ever tested where two
candidate causes agree, it has not been tested.

**Consequence worth knowing:** `EPISODE_CONCENTRATION_WARN = 1` **never fires on
Lane F** — 0 of 138. That is correct rather than a coverage gap: a structure that
wins 76% of the time does not rest its expectancy on a single market episode.

### The up-tail share tracks drift ÷ σ, not drift — a general result

This is **not a Lane E detail.** It applies to any coverage figure read against
realized drift, which includes the `gap` confound on every lane.

Measured across all 35 stored `moves:` series at a fixed ±10% required move, N=45,
3y window (2026-08-10):

```
corr(up-tail share, drift ÷ σ) = 0.902
corr(up-tail share, raw drift) = 0.038
```

**Raw drift is the wrong x-axis and the near-zero correlation says so.** A fixed
threshold is a large move for a quiet name and a trivial one for a wild one:

| ticker | σ (45-session) | 3y drift | up-tail share |
|---|---|---|---|
| JPM | 6.4% | 5.7% | **89%** |
| QUBT | 62% | 75.5% | **49%** |

JPM has a *tenth* of QUBT's drift and a far more lopsided split. So "on a trending
name the up-tail carries the coverage" is only true relative to that name's own
volatility — a big trend on a wild name can still split evenly, and a small trend
on a quiet one need not. The first draft of the Lane E legend asserted raw drift
and was corrected by measuring it.

Five of 35 names are lopsided past 80/20, all upward: **JPM (89%), TSM (89%),
AVGO (84%), NVDA (81%), AAPL (80%)**. One is lopsided downward: CRCL (26%), the
only name with negative 3y drift (−9.9%).

## Design note: expectancy always resolves on 3y — and why the 1y fallback was deleted

`attachCoverage()` runs expectancy on `h.sorted3y` and **nothing else**. It briefly
had a `|| h.sorted1y` fallback. That branch could never be taken, and this is a
structural property rather than an observation about current data.

**The branch was removed rather than commented, because a branch that provably
cannot fire is a false statement about the code.** It advertised a fallback that
did not exist, and a comment could not repair that: the next reader would have had
to re-derive the argument below to know whether the comment was still true. Worse,
if the horizon set or the window definitions ever changed, the dead branch would
have quietly become live with nothing covering it. What stands in its place is an
explicit invariant check in `attachCoverage()` — which *reports* the divergence
instead of silently scoring nothing — plus `moves.check.mjs` §11, which sweeps 13
series lengths across every shipped horizon and fails if a resolved 1y ever
outlives an unresolved 3y.

The 1y series is built as `c3y.slice(-min(len, 252))` — a *suffix* of the 3y one.
So:

- if the 3y series holds **≤ 252** sessions the two arrays are **identical**, and
  they resolve or fail together;
- if it holds **> 252**, then `len(3y) > len(1y)`, and since
  `independent = (len − N) / N` is increasing in `len`, `independent3y >
  independent1y` at every horizon.

Either way `sorted3y === null` implies `independent3y < 4` implies
`independent1y < 4` implies `sorted1y === null`. **3y resolves whenever 1y does.**
Confirmed exhaustively: 154 ticker × horizon pairs across the watchlist **as it
stood at 22 names (2026-08-09)**, **0 cases** where 3y is null and 1y is not; 242
scored candidates, 172 on 3y, **0 on 1y**, 70 unresolved. The argument is
structural rather than empirical, so a larger watchlist does not weaken it — but
the population is named because it is not the current one (33).

**`coverage1y` AND THE 1y EXPECTANCY PATH ARE DIFFERENT THINGS, AND THEY WILL BE
CONFLATED.** Keep them apart:

- **The `cov 1y` column is fully alive.** `coverage1y` calls
  `coverageAt(h.sorted1y, …)` **directly**, several lines before the expectancy
  block and nowhere near the deleted fallback. It renders a number on **88** of the
  horizons the watchlist reaches. The 1y-versus-3y comparison the screen exists to
  show is completely unaffected — nothing about it was removed or weakened.
- **Only the 1y *expectancy* path was dead**, and only that was deleted.

The one real consequence is for calibration: the "51% of 1y candidates flag" figure
from the concentration work describes a population that **never reaches the
expectancy code at all**. `EPISODE_CONCENTRATION_WARN = 1` is calibrated on the 3y
distribution (27%), which is the only one that ever renders — so the threshold is
correct for a stronger reason than was originally given.

Any change to `MOVES_1Y_SESSIONS`, the slicing, `MOVES_HORIZONS`, or the
independence rule must re-derive the suffix argument above. The check in §11 will
catch a divergence, but it will report it as a failure, not fix it.

## Decision: the alignment tag does not reorder, and why

The Long tab's directional alignment tag renders and has **no sort influence**.
`affectsSort` is false everywhere. This is a **data-driven disable, not dead code**
— the machinery is intact and lights up again if the measurement changes.

Read off the shipped `calib:pooled` record via `directionalRead()` on deployed rows,
2026-08-11 (`pooledAsOf: 2026-08-10`, 300 resolved outcomes), against the base rate
for the same population and window:

| outcome | rate | base rate | edge | benchmarked n |
|---|---|---|---|---|
| sign-scored BUY (`fwd20 > 0`) | **50.5%** | **60.5%** | **−10.1 pts** | 109 |
| magnitude-scored BUY (`fwd20 ≥ median abs move`) | **20.2%** | **33.7%** | **−13.5 pts** | 109 |

50.5% reads as a coin flip. It is a **negative edge**: these names drifted up, so
`P(fwd20 > 0)` over the same 20-session windows is 60.5%, and the rating
underperformed simply being long. The magnitude test — the one that actually
matters for buying options, since "went up at all" does not pay a debit — is worse.

> **SUPERSEDED, 2026-08-11.** This table read **53.3 / 61.4 / −8.1** and
> **17.3 / 34.3 / −16.9** at **n=75, 290 resolved**. Those figures came from an
> **ad-hoc analysis script, not from `recCalibration()`** — they carry the same
> date as the live pooled record and still disagree with it. The values above are
> what the shipped code emits, cross-checked against a hand recount (NVDA 9/19 =
> 0.4737, matching the endpoint exactly) and a brute-force rebuild of
> `baseRatesFrom` from raw closes (median |20d| 7.34% and `P(20d ≥ median)` 0.3575,
> both exact). Do not restore the old numbers from a stale reading; the full note,
> including the **unexplained population gap that remains open**, is under "No hit
> rate goes on screen without its base rate" in `CLAUDE.md`.

**Both outcomes score below their benchmark, so any sort influence would reorder
candidates on a measured non-edge.** That is worse than reordering on nothing: the
ordering carries an implicit claim the data contradicts. The re-enable condition is
`edgePts > 0` on the cell in use — a rate that *beats* its base rate on a population
clearing both floors — not a rate that merely exists.

**The caveats matter as much as the figures**, and are recorded verbatim:

> n=76 is small; the base rate is computed over a 3y window overlapping the period
> the recommendations were made, so it isn't clean out-of-sample; the watchlist is
> survivor-biased upward, which inflates base rates and makes the signal look
> worse; and 173 of 290 entries are HOLD, which is excluded — so the measured
> signal is thin.

(The n in those caveats was 76 at the time of that analysis; the shipped
computation now reports **109 benchmarked of 300 resolved**. The caveats stand —
they are about the *shape* of the evidence, and a thin, survivor-biased,
HOLD-dominated log at n=109 is thin in exactly the same ways it was at n=76.)

Two floors guard the figures behind this. `REC_CALIB_MIN_N` (10) gates the total
resolved count; **`REC_RATING_MIN_N` (10) gates each rating's own cell**, because a
ticker can clear the total while a rating rests on one observation — PLTR had 32
resolved entries of which 31 were HOLD, leaving BUY n=1 and a card rendering a
confident **100%**. AAPL (n=2), AMD (n=1) and CAVA (n=1) did the same, and the
pooled record added a SELL cell at n=4. All are now null with a reason naming the
count.

## Section-by-section data source map

**Everything on both pages runs on real data.** There are no mock generators left
in the codebase — the last two (`mockShortInterest`, `mockUnusualOptions`) turned
out to be dead code their cards never called, and the one genuinely fabricated
section (dark pool) was deleted rather than replaced.

The "Pro upgrade" column is gone. Free official sources — SEC EDGAR, FINRA, FRED —
now cover every row that column existed to fix, and keeping a paid recommendation
next to a working free source invites replacing something that already works.
Where a paid feed would still add something real, it is named in the notes.

| # | Component | Source today | State | Worth paying for? |
|---|---|---|---|---|
| 1 | Price, SMA 20/50/200 | Yahoo `chart`, 15-min delayed; Alpaca overlays real-time when keyed | **real** | Polygon Starter ($29) for true real-time |
| 1 | 5D/1M/1Y/5Y performance | Yahoo `chart` historical | **real** | — |
| 2 | Next earnings date | Yahoo `calendarEvents.earnings.earningsDate[0]` | **real** | — |
| 2 | Macro catalysts (FOMC, CPI, PPI, PCE, jobs, retail) | **FOMC** from the Fed's published calendar (hand-maintained `FOMC_MEETINGS`); **all statistical releases from FRED**, IDs resolved by name at runtime | **real** | — |
| 3 | Short interest, 6 settlements | **FINRA** consolidated short interest — the official biweekly figure. Yahoo single-snapshot fallback, labelled an estimate and badged Yahoo | **real** | Ortex ($35–80) for daily rather than biweekly |
| 4 | Insider trades | **SEC EDGAR Form 4** — real transaction codes, so an open-market buy (`P`) is distinguishable from a grant (`A`) or option exercise (`M`) | **real** | — |
| 5 | Options volume · V/OI screen | Yahoo chain volume + open interest | **real data, but not flow** — no side classification, no sweep detection. The card says so. | Unusual Whales ($48) for true flow |
| 6 | Option strategies + POP | Rule-based from RSI + `volRegime()` + analyst upside; POP from Worker-side Black-Scholes delta on each strike's own IV | **real** | — |
| 7 | Swing signals (EMA crossover) | Computed client-side from Yahoo daily closes | **real** | — |
| 7 | ~~Day-trade signals (ORB, VWAP)~~ | **Removed.** Both were computed from *daily* bars, which cannot express either — "ORB High" was just yesterday's high | **not shipped** | Polygon Starter ($29) for intraday bars would make them possible |
| 8 | ~~Dark pool prints~~ | **Deleted.** Fabricated, and no free source exists | **not shipped** | Unusual Whales dark-pool tab |
| 9 | Analyst targets + recommendations | Yahoo `financialData` + `recommendationTrend` | **real** | — |
| 9 | Recent upgrades/downgrades | Yahoo `upgradeDowngradeHistory` | **real** | Benzinga Pro ($177) for a firehose |
| 10 | Super-investor 13F | **SEC EDGAR 13F-HR**, 20 verified manager CIKs, index built 4 managers per cron firing | **real, partial mapping** — ~2 in 3 positions resolve to a ticker; card states how many managers are indexed and when the last full pass completed | WhaleWisdom ($30) for full CUSIP coverage |
| 11 | Technical indicators (RSI, MACD, Bollinger, Stoch, CCI, **HV30**) | Computed client-side from Yahoo OHLC | **real** | — |
| 11 | **Implied volatility** (ATM IV front/back, term structure, IV/HV30) | **Yahoo options chain via `/api/iv`** — *not* OHLC. IV cannot be derived from price history; the thing that used to be called "IV" here was a close-to-close stdev and is now labelled HV30 | **real** | — |
| 11 | IV rank | Worker-collected daily IV samples in KV (`iv:{TICKER}:{DATE}`) | **collecting** — null until 60 days, never estimated | Historical IV surface (ORATS / IVolatility) for instant history |
| 11 | Option greeks (delta) | **Computed** — Black-Scholes in the Worker; Yahoo's chain carries no greeks. Risk-free rate from FRED `DGS3MO` | **real** | Broker greeks (tastytrade / IBKR) |
| 11 | Support/resistance | Local extrema detection, 60-bar lookback | **functional** | — |
| 11 | Chart + 30d projection | TradingView Lightweight Charts + linear regression | **functional** | — |
| 12 | Sentiment | Claude synthesis over news headlines + real insider data | **real** | RavenPack ($$$$) |
| 13 | Fundamentals + valuation | Yahoo `financialData` + `defaultKeyStatistics` | **real** | FMP ($14) for 30+ years of history |
| 13 | Peer comparison | Claude infers sector context in synthesis | **partial** | FMP `sector-pe` |
| 14 | Overall rating + confidence | Claude synthesis, JSON schema; confidence renders Low/Moderate/High, never a % | **real** | — |
| 15 | Recommendation history + calibration | Cloudflare KV forward log; `fwd5`/`fwd20` filled by a 2pm PT cron; hit rate and Brier score once n ≥ 10 | **real** | — |
| 16 | News flow | Alpaca news when keyed, Yahoo `search` otherwise | **real** | Benzinga ($177) |
| — | ~~Premium screen (dashboard)~~ | **DELETED 2026-08-10.** Became Lane F of the Long screen. See the aROC note below | — | — |
| — | Long screen (dashboard) | Yahoo chain via `/api/long/:ticker`, one ticker per request: six lanes, ask-based debit (bid-based credit on F), breakeven, BE/EM, extrinsic %, leverage, annualised carry, theta, vega, `P(BE)@exp` from N(d2). Reuses `premium:{TICKER}`'s slower-moving fields when fresh (4 external fetches) and refetches them when not (8) | **real** — Lane D's breakeven/BE/EM/P(BE)/carry are **suppressed**, not estimated | ORATS for a historical IV surface; a term-structure model would unlock Lane D |
| — | **Market Mood (Market tab)** | **Yahoo `/v8` daily OHLC** — 4 index ETFs (SPY/QQQ/DIA/IWM) + the 11 SPDR sectors, one chart fetch each, banked by the 2:00pm PT cron into `mood:state`. Candlestick patterns are exact OHLC predicates against named ratio thresholds; single-candle reversals are direction-classified by trend context (SMA20 position + prior 5-session return), so the same geometry reads `hammer` in a downtrend and `hanging-man` in an uptrend. Per-symbol score → emotion enum; a weighted blend (indexes ×2, sectors ×1) → macro state; a fixed table → stance | **real, and HYBRID** — every *state* is rules-decided. **One Claude call a day rewrites the already-decided verdict as one sentence and can never change it**: the prompt says so, the schema returns only a sentence, and `moodSentenceUsable()` rejects an answer naming a different state. A fixed template per (state, breadth) pair is the fallback, and `sentenceSource` says which is on screen. **Scored against nothing** — `usedForRanking: false`, it sorts and gates nothing. **KNOWN WATCH:** piercing line and dark cloud cover test the open against the prior *close* rather than the prior low/high — loosened so they can fire on ETFs at all, and **untested against live data**; watch for OVER-firing (see below) | — |
| — | **Income sleeve (`GET /api/income/*`)** | **Yahoo `quoteSummary`** (`summaryDetail` / `defaultKeyStatistics` for yield, payout ratio and the published ex-div date) **plus `/v8/finance/chart?events=div`** for the payment history, plus one spark per 20 names for the live price and the 200-day trend. Saved list in `income:tickers` — a three-field allowlist, `{ ticker, addBelow, category }`, where `category` is the Diversify tab's user-assigned enum (`income`/`cyclical`/`value`/`defensive`) — rows cached as `incomerow:{TICKER}` | **real, and MECHANICAL** — **no Claude call anywhere in the feature and no cron touches it**. Three refusals are load-bearing: `trailingAnnualDividendRate` is a **fabricated 0 on every ETF** and is nulled rather than shipped (SCHD and JEPQ both report 0 while paying), a **non-payer renders "no dividend" rather than zeros**, and a **variable distribution renders growth and cut as n/a with the reason** — decided by the measured `zeroFrac` classifier, not by a variance threshold, which was falsified. The published ex-div date ships with `exDivIsPast` and **the next one is never estimated from cadence**. **Tax character is omitted, not nulled** — it is not derivable from any Yahoo module | Nasdaq/FactSet distribution feed for declared-but-unpublished ex-div dates on funds, which Yahoo never carries |
| — | **Radar (`GET /api/radar`)** | **Yahoo predefined screeners** (`day_gainers`, `most_actives` — their rows already carry `marketCap` / price / volume / `averageDailyVolume3Month`, so the gates run with zero extra fetches) **plus the `opportunity` picks already banked in `market:sectors`**, priced by one batched `/v7/finance/quote` call. Optionability from one `/v7/finance/options` chain per finalist. Cached as `radar:{PT-date}` | **real, and MECHANICAL** — **no Claude call anywhere on the path**; every `why` string is assembled from the numbers that qualified the name, so it is a restatement of the gates rather than generated prose. Fewer than 5 is the correct output on most days and the count is whatever survives. An unreadable `watchlist:tickers` **refuses** (`candidates: null`, never `[]`) because the exclusion cannot be applied; a failing *source* is named on `sources[]` with `complete: false`, so a thin day and a broken source are distinguishable. **Scored against nothing** — it ranks by `rvol` and has not been measured against forward returns | A verified S&P 500 constituent source would unlock the v2 golden-cross sweep |
| — | **Print vs tape (`GET /api/printtape`)** | **Yahoo `quoteSummary`** — `earningsTrend.0q` for the quarter's EPS *and revenue* consensus, `earnings.earningsChart` for the actual EPS and its `periodEndDate`/`reportedDate`, `earnings.financialsChart` for actual revenue, `calendarEvents` as a consensus cross-check, and the `price` module's `postMarket*` / `preMarket*` fields for the tape — **one request per reporting name**, plus `ceil(N/20)` batched `/v7/finance/quote` calls to find who reports today. Implied move is read from the existing `long:{TICKER}` row. Banked as `printtape:{TICKER}:{ET-date}`. **Since 2026-09-01 the consensus is read a whole trading session EARLY** — a PRE-BANK pass at 13:15 PT for names reporting in `nextTradingDay(today)` — because Yahoo's `earningsTrend.0q` rolls forward once the actual is ingested and the reported quarter's REVENUE consensus then exists in no module at all. Measured: MDB's `0q` read `2026-07-31` at 20:42 UTC on 2026-09-01 and `2026-10-31` at 21:30 UTC, **48 minutes apart**. And **prior-session AMC names rejoin the next morning's BMO passes**, because both AMC passes sit inside the 90 minutes after the print while Yahoo's actuals lag it by hours to days. **Since 2026-09-03 (schema 3) the test is TWO GATES**: gate 1 is free and structured — EPS beat AND the used tape window sold it — and a name that passes is a **`candidate`**; gate 2 is the revenue beat, and its actual comes from **ONE Claude call over the news window** (`printTapeReadRelease`, which extracts the revenue figure *and* the guidance class together), with Yahoo kept as the later cross-check. MEASURED on AVGO 2026-09-02: EPS actual and both tape windows landed by the 14:30 PT pass and `revActual` was **still absent from `financialsChart` at the 06:15 PT carry-over 14 hours later** — NVDA's was absent six days on — so **the revenue half is not obtainable from Yahoo inside the window at all** and a single five-input test could only ever refuse | **real, and REFUSAL-HEAVY BY DESIGN.** An actual and a consensus are compared **only within one quarter**, by string equality on the period-end date — measured 2026-09-01, 42 min after three names reported, Yahoo had the consensus for the quarter ending 2026-07-31 and the actual for the one ending 2026-04-30, and pairing them prints a **13% MISS that never happened**. `stage` is five-valued (`not-run`/`refused`/`agree`/`candidate`/`divergent`) and `divergent` is DERIVED from it: `null` is still a refusal carrying its reason, never a "no". **A `candidate` is a FINDING, not an absence.** The release-extracted revenue passes three gates before it is believed — a null guard, a units cross-check against the model's own second statement of the figure, and a 4x plausibility band against the consensus for the same quarter — and a later Yahoo figure that disagrees by more than 1% is recorded as a `revenueConflict` with both numbers rather than overwriting. **Extended-hours VOLUME is omitted with the reason shipped** — no Yahoo field carries it and the v8 1m feed is indistinguishable from the closing auction (4 of 5 names put their whole post-window figure on the 20:00Z boundary bar at closing-auction share; pre-market read 0 on every bar for 5 of 5) | A real 8-K / press-release feed would let the release read parse the release itself rather than the news window — it is still the only revenue source inside the window, and its coverage is only as good as `newsStatus`; a logged history of outcomes would let `baseRate` stop being `not-measured` |
| — | **Swing column (Watchlist tab)** | **Computed** — OLS linear-regression channel over the last 30 **completed** daily closes from the `?range=3mo&interval=1d` chart `/api/watchlist/batch` already fetches, so **zero added subrequests**. σ is the standard error of the regression (residuals about the line), not the stdev of the closes. Today's forming bar is dropped until the 4:00pm ET close; the line is then read one bar forward, because `regularMarketPrice` belongs to today's session | **real, and INFORMATIONAL** — `swingSignal` is decided in the Worker against `SWING_Z_THRESHOLD` (1.5) and shipped decided; it sorts and gates nothing else, and **has not been scored against forward returns**. Below 30 completed bars all four fields are null and the cell renders `—` | — |
| — | **Channel detector (`channel` on each `/api/watchlist/batch` row; no page renders it yet)** | **Computed** from the same `?range=3mo&interval=1d` response, highs, lows and volume included, so **zero added subrequests**. The Swing column's regression line, gated by ADX(14), drift, width in ATRs and distinct rail touches; then RSI(14) / slow Stochastic (14,3,3) / CCI(14) for the stretch, read on the most recent close at the rail, and a slow-Stochastic cross, MACD(9,21,9) histogram and close-back-inside for the turn (the indicator settings match the charts since 2026-12-18; they were fast %K, CCI 20 and MACD 12/26/9), which can be confirmed up to 1σ from the line for 3 bars after that close. Earnings date, instrument type and rating come from the row's own fetches; the instrument type also ships on the row as `quoteType` (null when the price module returned none), so a page can say why a fund carries no earnings veto. A plan records whether it trades against the channel's tilt, which caps the grade at moderate, and how fast its midline target moves | **real, and INFORMATIONAL** — `state`, `call`, `confidence` and `conflict` are decided in the Worker and shipped decided. It sorts and gates nothing. **Every threshold is an initial value, not scored against forward returns**, and no base rate ships. Whether a move has a company-specific cause is listed as not checked. Below 36 completed bars, or with a null high or low inside that window, `channel` is null and `channelReason` says why. **An entry with no close is not a session and is dropped**, exactly as the Swing pairs drop it, so `channel.z` and `swingZ` read one series (it was fatal until the 2026-12-17 blackout). Every non-null channel reports those dropped dates within its last 36 sessions in `droppedNoClose` (oldest first, `[]` when none); a non-empty list means the reading is built on a shortened series, and a date after `asOf` means it is behind the feed. It gates nothing. **For the Channels board (2026-12-31, built, not deployed that day)** the block also carries `series` and `evalX` (the fitted bars), `near` (display-only, `CHANNEL_NEAR_Z` 1.2, published as `nearZ`, with a `plan` on those rows), `checks`/`checksPassed` and `pctToFloor`/`pctToCeiling`. The page draws from them and decides nothing; zero added fetches or KV calls, about 0.8–1.5 KB more JSON per row | — |
| — | **Off-watchlist channel scan (`GET /api/channel/scan`, `chanscan:{PT-date}`; scheduled records published since, the latest dated 2026-12-28, per Amber)** | **Yahoo custom screener** (crumb-authed, Radar's gates in the query, paged by market cap) for the universe, then **one `?range=3mo&interval=1d` chart per name**, read by the same `channelRead` with no rating; `turn_confirmed` rows only, the first 25 enriched with one `quoteSummary` (earnings date, sector) and one option chain (`RADAR_MIN_CHAIN_OI`). A **size-and-liquidity screen, not an index list**, capped at `CHANSCAN_MAX_NAMES` (**1000 since 2026-12-28**, was 200) after the watchlist is removed, so today's universe is scanned whole | **computed** — the thresholds are the detector's, unscored against forward returns; Step 0 met a 429, and the universe (760 off-watchlist) and the 200-name cost (5.9 s, capCost 214, 0 failures) come from Amber's manual run of 2026-12-19; **a full-universe scan has not been measured** | — |
| — | Macro regime chip (Long tab header) | **Yahoo spark** — SPY, QQQ, `^VIX`, `^VIX3M`, 10y, one request/day banked by the 1:15pm PT cron into `macro:state`. SPY/QQQ trend from `smaCrossState(50,200)`; term structure = `^VIX` − `^VIX3M`, 5-session trailing mean | **real** — thresholds derived from 2,293 historical sessions; **phase 1 is display only and ranks nothing** | — |
| — | Long screen · `cov` / `gap` / `E[R]` / `E[$]` | **Measured** from `moves:{TICKER}` — 3y of Yahoo daily closes banked by the 2pm PT sweep (2 external fetches for the whole watchlist), then overlapping N-session windows. `cov` is an empirical frequency, `p(be)` beside it is modelled; `E[R]` is mean P/L over those windows ÷ capital risked | **real** — 1y/3y never averaged; horizons the history cannot support return null naming the numbers; `gapBaseline` null this release | ORATS for a historical IV surface would let `pBe` be checked against a *measured* IV rather than only against realized moves |

## Known watch: Market Mood's two loosened predicates

**`moodIsPiercingLine` and `moodIsDarkCloudCover` are the only two candlestick
predicates in the set that were relaxed from their textbook form**, and they are
the only two that have never fired on live data. Both are recorded here because
the failure they can produce is silent.

**What was relaxed.** The classical definitions require the second bar to open
past the prior bar's **low** (piercing) or **high** (dark cloud) — a true gap
through the extreme. Index and sector ETFs essentially never gap that far, so
the strict form would have been a predicate that cannot fire, which is the
`no-leaps` failure this codebase already shipped once (honesty rule 23). Both
now test the open against the prior **close** instead, which is a genuine
piercing/dark-cloud reading and a materially wider window.

**Only fixtures have exercised them.** The first live run — 15 symbols,
2026-08-12 — produced marubozu, engulfing, three-white-soldiers, spinning-top and
the direction-neutral shadow names. **Neither of these two fired.**

**The failure mode is OVER-firing, not silence.** Each carries ±2, so if they
trip on ordinary two-day chop rather than on real reversals, per-symbol scores
skew toward `caution` / `optimism` and away from `neutral`, and the macro blend
drifts with them. Nothing errors and no cell looks wrong — the board simply reads
more decisive than the tape did. That is the same shape as the proxy-vs-thing
failures elsewhere in this file: arithmetic that is correct and a claim that is
not.

**How to check, once `mood:state` has history.** Count each of the two against
the **engulfing** rate. Engulfing reads the same two bars and is the strict
version of the same idea, so it is the correct comparator rather than the whole
pattern set. A rate materially above engulfing's is the signal to tighten back
toward the prior extreme. `mood.check.mjs` §1 pins both the firing case and the
non-firing boundary for each, so tightening is a deliberate fixture change and
not a threshold nudge.

## Design note: the naked-margin aROC denominator, and why it is gone

The deleted premium screen ranked every row by **annualised return on capital**:

```
roc  = credit / (strike × 100 − credit)
aroc = roc × 365 / dte
```

On the put side that denominator is the cash a cash-secured put ties up, which is
defensible. **On the call side it was the naked-margin equivalent** — the capital
a broker would hold against an uncovered short call. The screen said so in its
legend, and the legend was the problem rather than the fix.

**It is the wrong denominator for the person using this dashboard.** Nobody sells
uncovered calls here; a short call is sold against shares. For a share-holder the
capital at risk is not the naked-margin requirement — it is the position already
owned, whose cost basis this codebase does not know and cannot know. So the number
was computed against a capital base the user did not have, for a structure they
would not put on, and then used as the **primary sort key** for the whole screen.

Three distinct faults, worth separating because only the first is obvious:

1. **Not comparable across sides.** Put-side aROC and call-side aROC used
   different capital bases, so ranking them in one list ordered by an inconsistent
   unit. A row could outrank another purely by being on the other side.
2. **Not comparable to anything else in the app.** Every other return figure is
   over capital genuinely at risk. This one was not, so it could not be read
   against `E[R]` or against a debit structure's return.
3. **It flattered exactly the structures with unbounded risk.** Naked margin is
   far smaller than the loss a short call can actually produce, so the worse the
   tail, the better the number looked. A ranking metric that rewards unbounded
   risk is not a weak metric; it points the wrong way.

**Lane F's replacement is `returnOnRisk = credit / (width × 100 − credit)`** —
credit over the real, bounded max loss, identical in construction on both sides,
and the same quantity `expectancyFrom` divides by. It is **not annualised**,
deliberately: annualising invites comparison across DTEs that the expectancy sort
already handles properly, and the `× 365 / dte` factor was doing most of the work
in the old ranking.

**Do not reintroduce an annualised ROC against a naked or share-based denominator.**
If a covered-call view is ever wanted it needs a real cost basis, which means
position awareness this app does not have — see the position-unaware note on Lane F.

## If you ever want to pay for data

The free stack now covers everything except intraday bars and true options flow.
What is left is genuinely not obtainable free:

| Service | Cost | What it would actually add |
|---|---|---|
| Polygon.io Stocks Starter | $29/mo | **Intraday bars.** The only thing that would bring back opening-range breakout and VWAP, which were deleted because daily bars cannot express them. Also real-time rather than 15-min-delayed prices. |
| Unusual Whales | $48/mo | **Real options flow** — side classification and sweep detection, which the V/OI screen explicitly does not do. Also a dark-pool feed, the one deleted section with no free substitute. |
| WhaleWisdom Premium | $30/mo | **Full CUSIP→ticker coverage** for 13F, taking mapping from ~2 in 3 to complete and resolving dual-class properly. |
| FMP | $14/mo | 30+ years of fundamentals and a real peer screener. |
| ORATS / IVolatility | $$ | **Historical IV surface** — would make IV rank meaningful immediately instead of after 60 days of self-collected samples. |
| Ortex | $35–80/mo | Daily short interest rather than FINRA's biweekly settlement. |

Nothing here replaces something already working. SEC EDGAR, FINRA and FRED are
free, authoritative, and already wired.

## Cloudflare Worker setup

### Bindings

```toml
# wrangler.toml
name = "stock-research-worker"
main = "worker.js"
compatibility_date = "2024-09-01"

[[kv_namespaces]]
binding = "REC_LOG"
id = "<your-kv-namespace-id>"

[triggers]
crons = ["*/15 12-22 * * *"]
```

The expression is a coarse wakeup only — every day, no calendar logic. `scheduled()`
gates on the Pacific trading day (weekends + `NYSE_HOLIDAYS`) and dispatches by
Pacific wall-clock. The UTC hour range must still cover the target Pacific hours
under **both** PDT and PST. See rules #2 and #7 in `CLAUDE.md`: a `1-5` in the
day-of-week field meant Sun–Thu, not Mon–Fri, and no job ran on a Friday for weeks.

### Secrets

```bash
npx wrangler kv namespace create REC_LOG    # NOT kv:namespace — deprecated syntax

npx wrangler secret put ANTHROPIC_API_KEY   # required — all Claude synthesis
npx wrangler secret put FRED_API_KEY        # macro release dates AND the DGS3MO risk-free rate
npx wrangler secret put FINRA_CLIENT_ID     # official short interest
npx wrangler secret put FINRA_CLIENT_SECRET #   (FINRA_API_KEY / _SECRET also accepted)
npx wrangler secret put ALPACA_KEY          # optional — real-time price + news archive
npx wrangler secret put ALPACA_SECRET
npx wrangler deploy
```

SEC EDGAR needs no key, but `SEC_UA` in `worker.js` must carry a real contact
email or EDGAR 403s every request.

**`wrangler dev` does not see deployed secrets** — it reads `.dev.vars`, which is
gitignored. A local run without it shows no premium candidate strikes (no
risk-free rate → deltas suppressed), a FOMC-only econ calendar, Yahoo-estimate
short interest, and empty Claude cards. That is the expected degradation, not a
bug.

Then set `API_BASE` at the top of **both** HTML files to your Worker URL and push
to GitHub Pages.

### Endpoints

All return `application/json; charset=utf-8`, all CORS-enabled via
`ALLOWED_ORIGINS`, all carrying `_meta` for the provenance badge.

```
GET  /api/quote/:ticker            Yahoo quoteSummary (multi-module) + Alpaca overlay
GET  /api/chart/:ticker            ?range=1y&interval=1d
GET  /api/options/:ticker          ?date=<unix>
GET  /api/iv/:ticker               ATM IV front/back, term structure, IV rank, HV30, POP ladder
GET  /api/premium/*                REMOVED 2026-08-10 — returns 410. Became Lane F of the Long screen.
GET  /api/watchlist                The saved list; read FIRST on every dashboard load (server is the source of truth)
GET  /api/long/batch?symbols=      Long screen — no fetches; 1 KV read/symbol + 1 macro read (33 = capCost 34)
GET  /api/long/:ticker             One ticker (?refresh=1 forces, ?cached=1 never fetches).
                                   NO-PARAM: a cached row inside LONG_FRESH_MS is served UNLESS its
                                   status is `error` — a fresh error row is not a satisfied cache,
                                   the same gate top3Sweep has always applied, added 2026-09-02 after
                                   40 of them were served as fresh for 4h. ?cached=1 is a NO-FETCH
                                   promise and still serves the error row, which renders as a finding.
GET  /api/long/:ticker?date=&slot= THE ARCHIVE READ — one banked cron-sweep snapshot from
                                   longarch:{TICKER}:{PT-DATE}:{SLOT}, served verbatim. slot is
                                   `open` (7:00am PT sweep) or `eod` (1:15pm PT, the default).
                                   No Yahoo touch, no cache write, no macro read — today's regime
                                   beside a row from four sessions ago is two days' facts under one
                                   header. A miss is a 404 carrying the refusal shape and NAMING THE
                                   KEY IT PROBED, never an empty 200.
GET  /api/insider/:ticker          SEC EDGAR Form 4, last 90 days
GET  /api/short/:ticker            FINRA consolidated short interest (Yahoo fallback)
GET  /api/13f/:ticker              Super-investor 13F, from the KV reverse index
GET  /api/earnings/:ticker         Last report: numbers, price reaction, call coverage
GET  /api/search?q=apple           Ticker search
GET  /api/news/:ticker             Alpaca news → Yahoo fallback
GET  /api/peers/:ticker            Yahoo recommendationsBySymbol
POST /api/claude                   REMOVED — returns 410. Was an unauthenticated LLM passthrough.
POST /api/log-rec                  {ticker, rating, confidence, price, factors}
GET  /api/track/:ticker            Rating history + calibration
GET  /api/daily                    Morning briefing + post-open + midday + EOD, MERGED at read
                                   time from FOUR keys (daily:snapshot / daily:postopen /
                                   daily:midday / daily:eod). Each writer touches only its own
                                   key; a sibling is cleared ONLY by a new trading day's briefing.
                                   A read: never generates (2026-12-31). snapshotStale = over 12h
GET  /api/market/snapshot          Index / futures / commodities strip, plus sectors[]: the eleven SPDR
                                   funds' moves with their session. The ONLY source for sector percents;
                                   /market/sectors is written commentary. trend[]: SPY and QQQ with their
                                   50- and 200-day simple averages, computed here from one year of
                                   Yahoo spark daily closes, completed sessions only, never stored
GET  /api/market/movers            Pre-market and day movers (≥ ±10%)
GET  /api/market/ipos              Upcoming IPO calendar
GET  /api/market/mood              Market Mood — KV read only, 0 fetches, no Claude
GET  /api/market/sectors           11 SPDR sectors + Claude picks   (?refresh=1 generates, gated)
GET  /api/market/scanner?preset=   Momentum scanner, 5 Pillars      (?cached=1; ?refresh=1 tags catalysts)
GET  /api/market/golden-cross      Golden-cross setups, EMA + SMA   (?cached=1)
GET  /api/market/econ-calendar     FOMC + FRED release dates
GET  /api/market/week-ahead        Friday-only week preview         (?refresh=1 generates, gated)
GET  /api/radar                    Off-watchlist discovery — <=5 quality names, no Claude call
                                     (?trail=1 emits the elimination trail, ?refresh=1 rebuilds)
GET  /api/income/list              The saved income sleeve (income:tickers), origin-gated
POST /api/income/save              Persist the sleeve — secret-gated, snapshots income:prev
GET  /api/income/batch?symbols=    Dividend rows: yield, payout, history, growth, cut, events
GET  /api/printtape?date=          PRINT vs TAPE — banked earnings-divergence records for one ET
                                     date (default today). KV assembly only, no fetches, no writes.
                                     requireSecret (x-dash-key), NOT aiGuard — it cannot spend.
                                     meta.stages groups the day's tickers by the five schema-3
                                     stages, read off the records rather than the pass entries
GET  /api/calendar/holidays?date=  NYSE full-day closures with names, plus isTradingDay /
                                     prevTradingDay / nextTradingDay for the given ET date. PURE
                                     computation: no fetches, no binding ops, nothing written.
                                     requireSecret. Exists so a consumer stops walking back by
                                     weekday — over Labor Day 2026-09-07 the session before
                                     2026-09-08 is FRIDAY 2026-09-04
GET  /api/watchlist/batch          Bulk fundamentals + RSI + SMA cross + Claude analysis
GET  /api/watchlist/auction        Closing-auction block trades
POST /api/watchlist/save           Persist the watchlist for the cron jobs
GET|POST|DELETE /api/analysis/:t   Per-ticker Claude verdict cache. GET normalises through
                                   readAnalysisRecord() and 404s an unusable record
POST /api/admin/refresh-daily      Bearer-token gated (admin:token in KV). One Claude call; ?full=1 adds
                                   every verdict + the sector read; ?force=1 on a closed day
POST /api/admin/refresh-eod        Bearer-token gated. One call; ?force=1 as above, or before 13:00 PT
POST /api/admin/refresh-midday     Bearer-token gated. One call; ?force=1 as above
GET  /api/admin/claude-tally       Bearer-token gated. Scheduled calls by job, and the on-demand count
POST /api/admin/channel-scan       Bearer-token gated; manual run of the 2:00pm channel scan, deduped
                                   by chanscansweep:last, 409 on a trading day before 2:00pm PT (the window start)
```

---

## Recommendation track record — how it works

This is the section the spec asked for explicitly: *"History of recommendations and price action so user can see where the analysis was good/bad."*

The prototype implements **forward-logging from day one**:

1. `synthesize()` runs on every ticker page-load, but the Worker writes **at most one entry per
   ticker per US/Pacific trading day** to `rec:{TICKER}` — a same-day call overwrites the newest
   entry instead of appending:
   ```json
   { "ticker": "PLTR", "rating": "BUY", "confidence": 78, "price": 187.34,
     "factors": {...}, "ts": "2026-05-01T14:23:11Z", "d": "2026-05-01",
     "fwd5": null, "fwd5Close": null, "fwd20": null, "fwd20Close": null }
   ```
   Appending on every load produced a dozen rows for one trading day, which weighted the log by how
   often a ticker was browsed rather than how often the call was right.
2. A 2pm PT cron (`fillForwardReturns`) resolves `fwd5` / `fwd20` — percent return vs the entry
   price — 5 and 20 trading sessions later, keeping the realising close alongside for audit.
3. The Recommendation History card (section 15) reads the list back with per-entry forward returns
   and current price.
4. Calibration appears once **10 entries have a resolved 20-session outcome**: hit rate by rating
   (HOLD excluded — it makes no directional claim), mean fwd5/fwd20 by rating, and a Brier score
   over the confidence values. Below that threshold the endpoint returns nulls and a reason string,
   and the card renders the reason rather than a number (honesty rules 2 and 3).

**For backfilling history**: the underlying signals (RSI/MACD/Bollinger/analyst targets) are all reproducible from Yahoo's historical data. A backfill script could synthesize "what would Claude have said on date X" by pulling Yahoo data as-of date X and replaying. Worth a session — maybe 100 lines of Node.

**For automation**: schedule the Worker via Cloudflare Cron Triggers (free) to refresh ratings nightly for a watchlist of tickers. That builds the track record while you sleep.

---

## Build position — steps 1–4 SHIPPED, step 5 next

This is the authoritative record of where the build stands. **All four steps below
are live in production as of 2026-08-11.** Nothing in this document describes them
as planned; if you find language that does, it is stale and wrong.

**This file is authoritative for build position, data sources and design decisions —
not for the whole system.** The record is six files, and this is one of them:
`CLAUDE.md` (rules, Worker invariants, workflow — resident every session),
`ARCHITECTURE.md` (this file), `.claude/skills/worker-internals/SKILL.md` (Worker
endpoints, KV keys and TTLs, cron, external data sources),
`.claude/skills/long-screen/SKILL.md` (Lanes A–F, move coverage, macro regime),
**`docs/history.md` (the incident narratives, superseded values and measurement
write-ups moved out of `CLAUDE.md` on 2026-09-02, when it reached 178 KB and was past
what a session loads whole)**, `docs/rules-evidence.md` (the measured runs behind rules
1–7), and `docs/failure-modes.md` (the incident record behind the named failure modes).
The two skills load on demand, not every session.

| step | what it was | status |
|---|---|---|
| **1** | **`moveCoverage`** — measured historical move frequency, `moves:{TICKER}`, coverage / gap / drift / expectancy / de-clustered episode concentration | **SHIPPED** 2026-08-09 |
| **2** | **Pooled calibration + magnitude-scored outcome** — `calib:pooled`, per-rating floor, base rates beside every rate | **SHIPPED** 2026-08-10 |
| **3** | **Lane E** — straddle + strangle, two-sided coverage and P(BE), the hold-to-expiry caveat | **SHIPPED** 2026-08-10 |
| **4** | **Premium merged into Long as Lane F** — defined-risk credit spreads; the standalone Premium tab, its row model and `/api/premium/*` deleted | **SHIPPED** 2026-08-10 |
| **5** | **`macroRegime` phase 1** — SPY/QQQ trend + VIX level + VIX term structure, one chip in the Long tab header, **display only: no sort, no gate, no blend** | **SHIPPED** 2026-08-11 |
| **6** | **The daily top-3 options ranking** — `top3:{PT-DATE}`, a fourth job on the 1:15pm PT branch: a sequential watchlist sweep through the `/api/long/:ticker` path, a gated ranking over Lanes B and C directed by that day's `analysis:` verdict, and one KV read folded into `/api/long/batch`'s envelope beside `macro`. **No new endpoint and no new page-load fetch.** Every component subscore is stored, so the 0–100 score is decomposable rather than a bare number. **Serving window fixed 2026-08-26**: `readTop3` reads today's key and, on a miss, walks back calendar days — the record is written at 1:15pm PT, so today-only reading served `null` every trading morning while a valid record sat in KV. **Completed 2026-08-31**: the walk was reaching for keys retention had already thrown away, so `TOP3_TTL` went 36h → **7d** and `TOP3_SERVE_WALKBACK_DAYS` 3 → **5**, taking the unreachable probe depths from 1 to 0 and giving Monday morning (and the morning after any market holiday) a servable record for the first time. `top3sweep:last` now ages with it via `TOP3_SWEEP_STAMP_TTL` = `TOP3_TTL`. The record is served **unmodified**, with no `served` marker; `ptDate` / `asOf` date it — the aged-not-suppressed semantic `macro:state` already uses on the same envelope. `/api/long/batch` is therefore `N + 2` on the hit and at most `N + 7` on the miss (measured N=2 on 2026-08-31: 4 / 7 / 9, `extFetches 0` throughout) | **SHIPPED** — built 2026-08-25, serving window fixed 2026-08-26, TTL + walk depth completed 2026-08-31, deployed by 2026-09-01 (verified 2026-09-02: `top3:2026-09-01` expiration − write = 604800s = `TOP3_TTL` 7d, and the record exists, so the 1:15pm ranking ran) |
| **7** | **Long-row retention, the 7:00am PT row sweep, and the `longarch:` sweep archive** — one class of fix for two findings on Monday 2026-08-31. (a) `LONG_ROW_TTL` **24h → 7d**: at 24h a Friday 1:15pm write was evicted on the Saturday and no cron runs at a weekend, so the whole Options surface read “not loaded” until Monday 1:15pm. The binding case is a Thursday 1:15pm write read on the Tuesday after a Friday+Monday closure — ~115h ≈ 4.8d — plus headroom for one missed cron; the same figure and the same class of gap as `TOP3_TTL` and `MOVES_TTL`. **`LONG_FRESH_MS` stays 4h** — retention only, and verified that nothing which ranks or scores can reach an older row (`top3Sweep` reuses only inside 4h and only a non-`error` row, `top3Rank` drops any row whose own PT date is not today, `readLongRow` retires any row whose schema is not `LONG_SCHEMA`). (b) A **7:00am PT sweep-only branch** dispatching `collectMorningRows` — the same sequential watchlist sweep, so rows exist for the trading morning instead of only after 1:15pm. It **ranks nothing**: no `collectTop3`, no `top3:{PT-date}`, no `top3sweep:last`, because that dedup is a PT-date compare and a 7am stamp would silently replace the day’s post-close ranking with one priced off opening spreads. Own key `morningrows:last`; one job on the branch, so its `_instr` **is** a measurement. (c) **`longarch:{TICKER}:{PT-DATE}:{SLOT}`** — both cron sweeps bank every swept row verbatim, 7d, so a Monday-vs-Friday disagreement (Friday’s GOOGL Lane B Oct 360 call at E[R] 165% against Monday’s 14–19% on the same expiry) is a diff between two stored records rather than an argument about a row that was overwritten. Cron sweeps only, read by `GET /api/long/:ticker?date=&slot=`, and it only runs **forward** from its first deploy. Checked by `node longarch.check.mjs` (**166 comparisons at this change**; 183 after the 2026-09-01 cron rewrite and **234 after step 8 below** — the floor is always the exact count) — the only script in the suite that both extracts by source and imports the module, because half of what is at stake is structural (who may write which key) and half is routed behaviour. Both failure directions driven: reverting the TTL reddens 7 comparisons, making the 7am job stamp `TOP3_SWEEP_KEY` reddens 5 | **SHIPPED** 2026-08-31 (verified 2026-09-02: `long:AAPL` expiration − `ts` = 604800s = `LONG_ROW_TTL` 7d, where the pre-fix value was 86400s) |
| **8** | **The Yahoo crumb, the fresh-`error`-row cache, and the third morning firing** — three fixes from one measured incident, 2026-09-02 ~07:05 PT, in root-cause order. Both `morning-rows` firings failed **all 40** watchlist tickers with `Yahoo crumb unavailable (all strategies exhausted)`, banked 40 `status: 'error'` long rows (banking them **is** by design — a refusal is a finding), and every read path then served those rows as **fresh for 4h**. (a) **ROOT CAUSE — crumb retention.** `CRUMB_TTL` was 50 min in isolate memory and the `yahoo:crumb` KV copy expired at 3600s. The last writer of a trading day is the 1:15pm PT sweep, so the 7:00am PT sweep sits **17.75h downstream** and **could never reuse a crumb on any day** — it had to acquire cold at 10:00am ET, the peak of Yahoo's anti-bot pressure on datacenter IPs. **`CRUMB_KV_TTL` is now 2d and a banked crumb is reused whatever its age**, in memory and in KV: `yahooAuth` and both screener callers already re-acquire on a **401/403**, so a stale crumb self-corrects on first use while a *missing* one guarantees a cold acquire. **THE ASYMMETRY IS THE FINDING and it is not "1:15pm was fine"** — 1:15pm's own nearest predecessor is 6.25h back, which the 1h TTL also could not span, so it acquired cold too; what differed was the **hour**. A failed cold acquisition now falls back to the bank with a `console.warn` naming its age and throws only when **nothing** is banked. (b) **The latent bug longer retention armed, fixed in the same commit:** the 401/403 paths cleared `_crumbCache` but not the KV copy, so the "re-acquisition" read the same dead crumb back and retried with it. `getYahooCrumb(env, { force: true })` skips both caches and **overwrites** KV; all **three** 401/403 sites use it and nothing else may. (c) **AMPLIFIER 1 — a fresh `error` row is not a satisfied cache.** `top3Sweep`'s reuse gate has always refused them; `handleLongTicker`'s **no-param** path did not. It now falls through to the refetch. **`?cached=1` still serves the error row** — a no-fetch promise, and the row renders as the finding it is. (d) **AMPLIFIER 2 — one more morning retry.** `h === 7 && m < 30` gave two firings and both burned on the same transient fault, leaving the branch out of retries at 07:20 with the next writer six hours away. Widened to **`m < 45`** — three firings, 7:00 / 7:15 / 7:30 — a change to `scheduled()` and **not** to the cron expression, which already wakes us at `:30`. It is **no longer the same width as the 1:15pm window** (`m >= 15 && m < 45`: 30 min, two firings), and both halves are now pinned from source. Checked by `node longarch.check.mjs`, **183 → 234 comparisons** (floor raised deliberately to 234): §5g the serve rule both ways, §6f the window width re-derived from the dispatch lines, §9 the crumb. **Six failure directions driven**, and two of them are about the instrument rather than the code — §9b's crumb-value assertion *passes* under its own fault (only the fetch count catches it, because the new fallback hands the same crumb back), and §6f was **reading a comment instead of the dispatch line** until the revert was driven against it. (e) **THE STATUS WAS NEVER CAPTURED — added 2026-09-02 after the fix.** Both acquisition strategies swallowed their response (`if (r.ok)` + a bare `catch (_) {}`) and the print-tape scan discarded the error with `.catch(() => …)`, so the failure was legible only as *"all strategies exhausted"*: **the two BMO passes that day are permanently unanswerable, and no `wrangler tail` could have answered them either — the instrument was missing, not the log line.** `attempts`/`note()` carry each strategy's status into the warn and the throw, and `scanReason` in `printtapeday:{PT-DATE}` now keeps it **durably**. Diagnostic only: unconditional pushes, `note` cannot throw, nothing reads it back. **234 → 241 comparisons**, §9e/§9e2, **two further revert directions driven** — stripping the throw clause reddens 6, and dropping strategy A's non-ok capture alone reddens 2 | **SHIPPED** 2026-09-02 — crumb fix deployed 15:09:15Z (verified: `yahoo:crumb` expiration − ts = 172800s = `CRUMB_KV_TTL`, where the old code wrote 3600s). **The §(e) status capture is BUILT, NOT DEPLOYED** |
| **9** | **The print-vs-tape TWO-GATE restructure (`PRINTTAPE_SCHEMA` 2 → 3)** — from one measurement on AVGO's real 2026-09-02 AMC record, read back out of the deployed Worker on 2026-09-03 and cross-checked against `/api/earnings/AVGO?facts=1`. The EPS actual (3.32 vs 3.238) and both tape windows landed by the 14:30 PT pass; **`revActual` was still absent from `earnings.financialsChart.quarterly` at the 06:15 PT carry-over, 14 hours after a 20:00Z print**, and NVDA's was absent six days after its own. **The revenue half of the test is not obtainable from Yahoo inside this feature's window at all**, so a single five-input test could only ever return `null` — correct, and useless, on a name whose EPS and tape were fully read. (a) **TWO GATES.** Gate 1 is free and structured (EPS beat AND the used window's `changePct <= -3.0`, both out of the response the pass already fetched); gate 2 is the revenue beat. `stage` ∈ `not-run`/`refused`/`agree`/`candidate`/`divergent`, `divergent` is DERIVED from it and never assigned, and `printTapeStage` is the only decider. **The gate-1 short circuit is a LOGICAL one**: when gate 1 is fully readable and negative, the AND cannot be rescued, so the record ANSWERS — AVGO's turns from `divergent: null` into `stage: 'agree'`, its pre-market having sold **2.9871%** against a **3.00%** gate, **0.0129pp short**. **A `candidate` is a FINDING, not an absence** — on the record within 90 minutes of the print instead of behind a `null` that would not resolve for days. (b) **THE RELEASE READ supplies gate 2.** One Claude call now extracts the revenue actual *and* the guidance class together, and runs for a `candidate` as well as a `divergent` — at zero extra cost, because it is the same call, and because on the measured evidence `divergent === true` was almost never reachable: the input the verdict waited on was the input the call could have fetched. `releaseRead` stamps it, set only when the model ANSWERED, so a ceiling rejection stays retryable and an empty answer is never re-asked. **Three gates before the figure is believed** — a null guard, a units cross-check against the model's own second statement of the same number ("15.95" for $15.95bn is nine orders of magnitude and reads downstream as an ordinary miss), and a 4× plausibility band against the same quarter's consensus, which is `ivPlausible` applied to a model-extracted number. **The citation is resolved BY INDEX from the numbered coverage block, never from a URL the model wrote.** (c) **Yahoo is the LATER CROSS-CHECK, never an overwrite**: a release figure stands, a Yahoo figure past 1% becomes `revenueConflict` carrying both, and the gap-fill runs one way only. (d) **The carry-over appends its own entry to the REPORT DAY'S index whenever it SCREENED anything** (was: only when it measured), carrying `written:[tickers]` and a `scanOk` that describes the prior-index read rather than an eligibility scan it never runs — AVGO's real `printtapeday:2026-09-02` had both morning passes at `scanOk: false` and was answered the next morning, and with no entry that day reads as one whose scans simply failed. Cost re-derived in §18: a release read is **6** (4 external + 2 bindings), the heavy morning goes 53 → **113** worst case (**1.13%** of the 10,000), and **the 60-call Claude ceiling binds long before the subrequest cap**. Checked by `node printtape.check.mjs`, **543 → 862 comparisons** (floor raised deliberately to 862): §8 the two gates and the short circuit, §16 the AVGO replay reproducing the live record field by field, §17 the three validation gates, §18 the budget. **The revert direction is driven** — §16y strips the short circuit out of the shipped function's own source and reproduces the live `null` | **BUILT, NOT DEPLOYED** — all 18 check scripts green (2,647 comparisons, 0 failing) and `wrangler dev` boots it; no `wrangler deploy` has been run |

Everything under "Not yet done" is genuinely outstanding. It does **not** include
steps 1–5, but it **does** include `macroRegime` **phase 2**, which is specified
and deliberately unbuilt.

## Not yet done

Items 1, 2, 5 and 6 of the original list are **done** (SEC EDGAR Form 4 + 13F, FINRA
short interest, the watchlist, cron-driven refresh) and have been removed. So has
Strategy POP, which now ships — Black-Scholes delta in the Worker, a `pop` strike
ladder on `/api/iv/:ticker`, and `1 − |Δ|` on the cards. What remains:

1. ~~**Lock down `/api/claude`**~~ — **done**, in four layers. See the residual-risk
   section below for what those layers do *not* cover, which is the part worth
   reading.

2. **Confirmed-vs-estimated earnings dates — PARTIALLY DONE 2026-08-18.**

   **The field is `isEarningsDateEstimate`, not `earningsDateIsEstimate`.** This
   item named the wrong key for months. The wrong name is not in the live payload
   at all, so reading it returns undefined for every ticker — a permanently-null
   flag indistinguishable from "Yahoo never sends it". Verified against the live
   `calendarEvents.earnings`, whose keys are `earningsDate`, `earningsCallDate`,
   `isEarningsDateEstimate`, `earningsAverage/Low/High`, `revenueAverage/Low/High`.

   **Done:** `/api/watchlist/batch` now ships `earningsIsEstimate` (boolean, or
   null when Yahoo omits it) alongside `earningsTs` and `earningsSession`
   (`bmo`/`amc`/`unknown`), at zero added subrequest cost — `calendarEvents` was
   already in that handler's module list. See CLAUDE.md's `### Frontends` section for
   the classification rule (the anchor measurement is in `docs/history.md`). Measured on live data: AAPL, PLTR
   and VST all return `earningsIsEstimate: true`; HD, NVDA, TSM and UNH return
   `false`; SPY returns `null`.

   **The DST ambiguity is CLOSED, 2026-08-19.** The classifier's original
   wall-clock rule read `20:00Z` as 15:00 ET under EST — mid-session — and
   returned `unknown` for every after-close name dated between November and
   March. Probing all 39 watchlist names showed Yahoo takes **exactly two**
   distinct UTC times of day, `20:00:00Z` (n=28) and `12:30:00Z` (n=11), both
   DST-invariant: it encodes a **session flag as a fixed anchor**, not a time.
   Those anchors are now decoded before the wall-clock windows, which remain as
   the fallback. Ten names moved `unknown` → `amc` (PLTR AMD QUBT APP CRWV CAVA
   HOOD ARM SMR KTOS), and the watchlist reads **bmo 11 · amc 28 · unknown 0**
   against 11 / 18 / 10 before. Pinned by `node earnings-timing.check.mjs`; the
   measured distribution and the residual (an anchor is a convention, not an
   observation) are in `docs/history.md`.

   **Still outstanding:** nothing *consumes* the flag yet. The catalyst card, the
   watchlist Earnings column and the Long screen still present every date with
   equal confidence. **This stays load-bearing for Lane E**, which gates on
   whether a catalyst falls inside the expiry (`no-catalyst-inside`) — an
   estimated date off by a week can flip a gate on the lane whose whole value is
   refusing 91% of candidates. `nextEarningsIso()`, which Lane E reads, still
   returns a bare ISO string carrying no estimate flag and no session.

3. **Position awareness.** The app knows nothing about what is actually held, so
   every recommendation is written as if from flat. Missing: cost basis, days to
   long-term capital gains, open option legs, and wash-sale windows. A SELL on a
   lot 20 days from LTCG, or a covered call written against shares already assigned
   elsewhere, is advice that ignores the constraints that matter most. This is the
   largest gap between the tool and how it is actually used.

4. **13F dual-class CUSIP resolution.** Mapping is by issuer name via
   `normIssuer()`, which deliberately strips `CL`/`CLASS`/`A`–`C` tokens, so
   GOOGL/GOOG and BRK.A/BRK.B collapse to one normalised name and resolve to
   whichever ticker SEC's `company_tickers.json` happens to list first
   (`if (!byName.has(n))` — first wins). **There is no hardcoded override map**, in
   this or any other form; if you came here expecting one, it does not exist. About
   1 in 3 positions fail to map at all. A real CUSIP table would fix both problems;
   SEC's ticker file carries no CUSIPs and no share-class detail, which is the
   binding constraint.

5. **`Hist Win` backtest on `index.html`.** The stat stays blank on the research
   page's strategy card, pending a real backtest of each structure on the
   underlying. It sits beside POP so the difference between a formula and a
   measurement stays visible. **The Long tab now has the measured counterpart**
   (`cov`, from `moves:{TICKER}`), but wiring it into `renderStrategies()` was
   deliberately deferred: that card's structures are mostly credit strategies with
   no Long-tab equivalent, and it would need coverage delivered over `/api/iv`.

6. **A structural baseline for `gap`.** Currently `gapBaseline` is null with a
   reason, because a median over the handful of candidates a row scores is
   circular. The intended replacement is computed at collection time: compare the
   empirical distribution to the lognormal implied by that day's ATM IV at fixed
   reference points (±0.5σ, ±1σ, ±1.5σ), stored in `moves:{TICKER}`, reading
   `iv:{TICKER}:{date}` written 45 minutes earlier by the 1:15pm cron — no extra
   fetch and no request-path race. **That baseline is itself drift-contaminated**
   (honesty rule 26) and whatever spec it gets must say so.

7. ~~**Recalibrate `EPISODE_CONCENTRATION_WARN` once a full watchlist sweep
   exists.**~~ — **DONE 2026-08-10.** The first stored sweep landed and the
   threshold was re-derived from stored pairs: the storage round-trip is exact
   (40 of 40 arrays identical pair-for-pair, 0 differing), and `==1` held at
   **26.8%** on the calibration population, unchanged. It was then measured per
   lane on real candidates: **Lane B/C 18.8%** (n=420), **Lane E 28.6%** (n=140),
   **Lane F 0.0%** (n=138). `1` stands. See the mechanism correction above — that
   exercise is also what falsified the breakeven-distance explanation.

8. **Base rates on `index.html`'s Recommendation History card.** The rule is that
   no rate renders without its base rate, and it applies retroactively.
   `/api/track/:ticker` now returns `baseRate` and `edgePts` on every cell, and the
   per-rating floor already reaches that card — so the n=1 100% is fixed there. But
   the card still renders only the raw rate. Surfacing the benchmark means touching
   `index.html`, which is a separate commit.

12. **THE CALIBRATION ELIGIBILITY GAP — open, and the most consequential loose
   thread in the repo.** Reconciling the BUY figures on 2026-08-11 established
   *which* numbers ship (50.5 / 60.5 / −10.1 and 20.2 / 33.7 / −13.5, n=109
   benchmarked of 300 resolved) and left a hole underneath them: the superseded
   ad-hoc figures reported **75 benchmarked of 290 resolved on the same date**.
   Two cross-checks — a hand recount of NVDA at 9/19 = 0.4737 and a brute-force
   rebuild of `baseRatesFrom` from raw closes — confirm the **arithmetic**.
   **Neither confirms the ELIGIBILITY RULE**: which rows are admitted to the
   benchmarked set at all. If the ad-hoc script excluded ~34 entries for a reason
   nobody wrote down, `recCalibration()` is admitting them wrongly and every rate
   inherits it.

   **This is load-bearing rather than academic.** The Long tab's directional
   alignment tag is disabled *on these figures* — `sortDisabled: true`,
   re-enabled only at `edgePts > 0` — so the eligibility rule decides whether a
   shipped ranking behaviour is correctly disabled. Needs its own task: reconstruct
   what the ad-hoc script filtered on, and either justify `recCalibration()`'s
   population or narrow it. Do not close it by re-running the same arithmetic.

13. **`MOVES_RANGE` 3y → 10y — COUPLED TO PHASE 2, and genuinely two-sided.**
   Ranks below item 12: the eligibility gap underpins a live disablement decision,
   this only widens a horizon that is currently *honest* about refusing.

   **What it fixes.** Lane A publishes no measured coverage at all, and that is
   arithmetic rather than a data gap: its contracts snap to the 365-session
   horizon, where a 3y series gives `(751 − 365)/365 ≈ 1.06` independent windows
   against `COVERAGE_MIN_INDEPENDENT = 4`. Clearing 4 needs ~1,825 sessions
   (~7.25y). **Measured 2026-08-11: 0 of 66 Lane A candidates clear it.** The
   `macroRegime` §1 work already proved spark honours `range=10y`.

   **Verified per ticker, not extrapolated from an index** (10y spark, 2026-08-11,
   all 33 watchlist names). **23 of 33 would clear the floor; 10 still refuse:**

   | | sessions | ind @365 |
   |---|---|---|
   | CRCL / CRWV / RDDT | 297 / 344 / 599 | −0.19 / −0.06 / 0.64 |
   | ARM / CAVA / APLD / SMR | 729 / 790 / 1080 / 1110 | 1.00 / 1.16 / 1.96 / 2.04 |
   | HOOD / APP / **PLTR** | 1259 / 1336 / **1470** | 2.45 / 2.66 / **3.03** |
   | QUBT / MDB / VST … AAPL | 1986 … 2512 | 4.44 … 5.88 |

   **So 10y is not a universal fix**, and PLTR — a core name — still refuses at
   1,470. Any write-up claiming "10y resolves Lane A" is wrong; it resolves it for
   the names that have existed long enough, which is a per-ticker floor of 1,825
   sessions that must be stated wherever the change is described.

   **The arguments against, which are the real ones:**
   - Storage ~60 KB → ~200 KB per ticker. **Irrelevant** against KV's 25 MB.
   - **10y reaches to 2016 — a different vol regime, a different rate regime, and
     for NVDA / PLTR / CRWV a materially different company.** Coverage that clears
     its floor by borrowing 2017 may be worse than an honest refusal. This is the
     objection the arithmetic does not answer. Note the uncomfortable shape of it:
     **10y helps precisely the names where the regime objection is strongest**
     (the long-listed mega-caps that have re-rated), and does nothing for the
     recent listings where a longer window would be most welcome.
   - It needs a **`MOVES_SCHEMA` bump**, which retires every cached blob and blanks
     the coverage columns until the next 2:00pm sweep.
   - **THE STRONGEST OBJECTION, AND IT IS A PREREQUISITE RATHER THAN A DETAIL:
     the refusal is UNIFORM today and would become PARTIAL.** All 66 Lane A
     candidates refuse, so no ticker is advantaged over another and there is no
     ranking distortion — the lane is equally silent everywhere. At 10y it splits
     **23 measured / 10 refusing**. And `moves:` backs the **expectancy ranking**,
     not only the `cov` column, so Lane A candidates would then be ordered on a
     basis that exists for some tickers and not others — **PLTR competing against
     NVDA on a metric only NVDA has.**

     **There is no rule for how a null coverage sorts against a present one within
     a lane, because it has never been needed.** Uniform refusal has meant the
     question could not arise. So the range bump is **not self-contained**: it
     requires that rule to be stated and shipped first, or in the same commit.
     Sorting nulls last silently demotes every young name; sorting them first
     promotes them; treating null as zero is a fabricated measurement (honesty
     rule 22). None of those is obviously right and the choice must be deliberate.
     Note Lane A currently sorts on cost of carry rather than expectancy, which
     narrows but does not remove the problem — any lane whose sort key comes from
     `moves:` inherits it the moment coverage becomes partial.

   **Why it is COUPLED to item 14 rather than separate.** Phase 2 needs the same
   schema bump for the `startIdx → date` mapping, so **the two belong in ONE
   commit**. And the coupling is substantive, not just convenient: phase 2's
   pre-registered expectation was computed at 3y — ~5.3 independent windows per
   regime at N=45, expected to null at most horizons. At 10y that becomes
   `(2514/3 − 45)/45 ≈ 17` per regime. **That could move conditioned coverage from
   "expected to null everywhere" to "actually measurable"**, which is the most
   consequential thing on this list and the main reason to consider the change at
   all. Do not do one without deciding the other.

14. **`macroRegime` phase 2 — does macro state actually SEPARATE outcomes?**
   Phase 1 displays the state and deliberately does not rank on it. Phase 2 is the
   measurement that could earn a ranking influence, and nothing else can:
   `moves:{TICKER}` stores `[return, startIdx]` pairs, so if each historical
   session index can be mapped to a date, every window can be labelled with the
   regime it started in and coverage computed conditioned on regime — *"in
   backwardated-VIX regimes NVDA cleared this breakeven 14% of the time, against
   31% across all regimes."* `macro:series` already holds the 3y per-session slice
   precisely so no second collection pass is needed. Mapping `startIdx` to a date
   needs a **`MOVES_SCHEMA` bump**, which retires every cached blob and blanks the
   coverage columns until the next 2:00pm sweep — a phase 2 decision, and it was
   deliberately **not** taken in phase 1.

   **The likely outcome, stated in advance so it is not read as a failure:**
   conditioning splits an already-thin sample. At N=45 a 3y series gives ~15.8
   independent windows; split three ways that is ~5.3 per regime against
   `COVERAGE_MIN_INDEPENDENT = 4` — and 5.3 is optimistic, because regimes arrive
   in contiguous stretches (measured: median hostile run 7 sessions, p90 55) so
   conditioned windows are far more autocorrelated than an even split implies.
   Pooling across the 33 names does not fix it: they share the regime by
   construction, so pooling adds windows without adding independent observations of
   the regime. **If conditioned coverage nulls out at most horizons that is a
   legitimate finding, not something to engineer around.** Do not lower
   `COVERAGE_MIN_INDEPENDENT` to buy the horizons back; the honest conclusion would
   be that this dataset cannot support a macro-conditioned claim and `macroRegime`
   stays informational permanently. Any conditioned figure must be reported against
   its unconditioned base rate — 14% means nothing without the 31% beside it.

   **Phase 2 should condition on `hostileVia`, not only on `state`.** Two thirds of
   hostile sessions come from the index-trend clause with the VIX term structure in
   contango; those are unlikely to behave like backwardation episodes.

15. ~~**FIVE CRON JOBS STAMP THEIR DEDUP KEY ON A FAILED RUN**~~ — **FIXED
   2026-08-12.** Each of the five now guards its stamp on the run having
   accomplished something. **The thresholds are in CLAUDE.md rule #7; the before/after
   measurement moved to `docs/history.md` on 2026-09-02** (*"Rule 7 — `dispatchJob`, the
   dedup-stamp guards…"*). Item 16 below is the part that remains. Original text:
   `eod-summary`, `iv-sweep`, `forward-returns`,
   `move-series` and `13f-slice` all stamp after a run that accomplished nothing,
   because each swallows its own per-item failures. The full measured table, the
   forcing method and the per-job verdicts are in **`docs/history.md`**, under
   *"Rule 7 — `dispatchJob`, the dedup-stamp guards…"* (they were in CLAUDE.md rule #7
   until the 2026-09-02 compaction). Three things make this worth its own item:

   - **The IV sweep is the one that costs data.** A 0-of-33 sweep stamps
     `ivsweep:last` and dedups itself out for the PT day; `ivRank` needs an
     unbroken daily series and the gap does not backfill. A day of macro or 13F is
     recoverable; a day of IV samples is not.
   - **The 13F window is 7 days, not 1.** `lastFullPass` is stamped on wrap even
     when all 20 managers failed, and `refresh13FIndexIfStale` then idles.
   - **`dispatchJob` made it quieter.** Such a run is a clean 200 and prints no
     `!! JOB-FAILED !!`, so neither of rule #7's two evidence channels sees it.

   **`generateDailySnapshot` already contains the fix pattern** and is the model to
   copy: it writes its failure placeholder with `ts: 0`, and its dedup demands
   `isComplete` as well as freshness — two independent guards, both verified to
   hold. The shape of a fix is to make each stamp conditional on the run having
   accomplished something, and to decide per job what "something" means (`ok > 0`?
   `ok >= some fraction of N`?) — that threshold is a judgement call, which is why
   this is queued rather than done.

   **One line in `worker.js` is now known to be false and is deliberately left
   alone** so it can be corrected alongside the fix: the block comment above
   `dispatchJob` claims *"A job that fails still fails: it stamps no dedup key, so
   the next firing retries it."* That holds on the rejection path it was measured
   against, and not for the five jobs above.

16. **THE IV SWEEP HAS DELIVERED ONE COMPLETE RUN IN SEVEN TRADING DAYS — and this
   is NOT the same defect as #15.** Measured 2026-08-12 across the whole 123-key
   `iv:` history; **the per-date table moved to `docs/history.md` on 2026-09-02**, under
   *"Rule 7 — `dispatchJob`, the dedup-stamp guards…"*, and the rule it justifies stays
   in CLAUDE.md rule #7. Three distinct problems, none of which #15's stamp fix would
   touch:

   - **Four dates recorded no sweep at all** (08-04, 08-07, 08-10, 08-11) — and
     **the cron fired on every one of them.** Established from Workers Analytics:
     08-04 at 20:15:55 (13 sub), 08-07 at 20:15:42 (11 sub), 08-10 at 20:15:35
     (**105 sub**), 08-11 at 20:15:31 (41 sub). So these are **job-level failures,
     not schedule failures**. My earlier attribution of 08-07 to the Sun–Thu cron
     bug was **wrong**: the fix (`f313c04`) landed 2026-08-07 11:23 PT, hours
     before that day's branch.

     **Two candidate causes for 08-10/08-11 and the evidence cannot separate
     them.** Both fit a `20:30` firing that consumed 0 subrequests: (a) the sweep
     ran, every ticker failed, and it stamped — #15 in production; or (b)
     `sweepUniverse` refused an empty universe, which returns *before* the stamp
     and would refuse again at :30. KV reads are invisible to the analytics
     subrequest metric (see #18), so both look identical from outside. The line
     that would settle it — `[cron] iv samples recorded for X/Y` — is unreachable
     (#17). **The 2026-08-12 stamp guards make (a) impossible going forward
     regardless of which it was.**
   - **Two dates truncated mid-loop** (08-05 at 15, 08-06 at 7). `recordWatchlistIv`
     runs `Promise.allSettled` over batches of 5, awaited sequentially, so a
     per-ticker failure is absorbed and the loop continues — **per-ticker failures
     produce gaps, never truncation.** Stopping cleanly after 3 batches (08-05) or
     2 (08-06) can only come from the invocation itself ending. **Caveat that
     cannot be resolved:** the watchlist has grown 14 → 22 → 33 and its size on
     those dates is recorded nowhere, so 15-of-15 and 15-of-22 are indistinguishable
     from here.
   - **Per-ticker misses inside a completed sweep.** 08-06 batch 1 wrote 3 of 5 and
     batch 2 wrote 4 of 5. Today missed KTOS, 32 of 33 — **not** a structural
     refusal: KTOS quotes 12 expiries and 88 strikes all carrying IV at spot 63.82,
     and it has recorded successfully twice by other paths. Today was the first
     sweep that ever reached KTOS's position in the list, so n=1 and it reads as
     transient.

   ~~**The provenance half is DONE (2026-08-12):** … from here the split is a field
   rather than an inference.~~ **CORRECTED 2026-08-13 — the field was added, but it
   does not replace the inference and on the sweep's own names it is weaker than
   one.** `src` is **last-writer-wins**: it proves the sweep wrote *last*, never
   that it wrote at all, and a key still reading `'api'` is indistinguishable from
   a name the sweep never reached. Measured the same day: four keys written
   `api`/`long-live` between 07:08 and 08:40 PT all read `src: 'sweep'` after the
   13:15 sweep overwrote them. The `ts` is overwritten with it, so the behavioural
   discriminator loses the same information — nothing stored survives to say those
   four writes happened.

   **The rule is in CLAUDE.md rule #7 (*"`iv:` `src` IS LAST-WRITER-WINS"*); the general
   form, the two candidate fixes and the readings they invalidate are in
   `docs/history.md`.** Recorded there rather than
   here because it applies to every provenance scalar, not just this key. Neither
   fix is done. Historical keys stay unprovenanced on purpose — absent `src` means
   pre-2026-08-12 and must never be read as `'api'`.

   ### THE OVERWRITE IS THE SAMPLING DESIGN — decided 2026-08-13, retroactively

   **This was never chosen. It is being written down as a decision because the
   behaviour is load-bearing, undocumented and invisible, and the next person to
   look at it will see an obvious optimisation rather than a design.**

   **The decision: `iv:{TICKER}:{DATE}` holds one sample per name per day, taken at
   a fixed time — 13:15 PT — and the sweep's unconditional overwrite is the
   mechanism that enforces it.**

   **The reasoning.** `ivRank` percentiles a series across days. A percentile is
   only meaningful if every point in the series is the *same measurement*, and IV
   moves intraday — so a series mixing a 07:08 reading with a 13:15 reading is
   comparing two different quantities and calling the difference a percentile
   move. Uniform 13:15 sampling across all 33 names is exactly the shape that makes
   the comparison valid. **Morning page views are the contamination, and the
   overwrite is what removes it.**

   That the sweep runs *after* the 1:00pm PT close is part of it: every stored
   sample is a settled-session reading.

   **The cost, stated plainly: intraday readings are destroyed and unrecoverable.**
   Any name opened on the Long tab in the morning has its reading silently replaced.
   Measured 2026-08-13 — four names carried pre-sweep readings and all four were
   overwritten, with real movement in between:

   ```
   AMD   54.47 -> 51.22   (-6.0%)      TSM   28.96 -> 33.85   (+16.9%)
   TWLO  50.10 -> 53.69   (+7.2%)      PLTR  43.13 -> 44.56   (+3.3%)
   ```

   Those four morning readings exist nowhere now; the only record they were ever
   taken is an out-of-band baseline captured at 08:53 that day. **If intraday IV is
   ever wanted, it needs its own key — it cannot be recovered from this one.**

   > **THEREFORE: DO NOT ADD `skipIfPresent` TO THE CRON PATH.** It reads as a pure
   > optimisation — the second pass re-fetches 33 chains to recover one name — and
   > it is not. On the cron it would mean *"keep whichever reading happened to be
   > written first today"*, which on any morning-viewed name is a page view at an
   > arbitrary time. **That silently converts a fixed-time series into a
   > first-writer-wins one, biased toward exactly the names someone looked at** —
   > the bias this whole item exists to remove. The fetches saved are real; the
   > sampling design is worth more.
   >
   > The `:15` vs `:30` case pre-registered above is the *same* concern by a
   > different route. It did not fire on 2026-08-13 because the guard held, but the
   > mechanism — a later pass redefining what the stored sample measures — is
   > identical, and the morning-view route fires every day the Long tab is used.

   **THE REMAINING PROBLEM IS BIAS, NOT SPARSITY, AND IT HAS A DEADLINE.**
   `ivRankFrom` counts `history.length` and nothing else; `ivHistory` rebuilds the
   series from key metadata (`atmIv`, `spot`, `dte`) which carries **no
   provenance**. So nothing anywhere gates on where a sample came from — confirmed
   by reading both functions. Measured 2026-08-12:

   - **44% of all 123 samples are sweep-origin** (54/123). The rest exist only for
     names someone looked at, at times someone looked.
   - Highest sweep fraction is 75% (GOOGL, MU, NOW — each 3/4). Lowest are 0%:
     JPM, MRK, SNDK (off-watchlist) and **KTOS, which is on the watchlist**.
   - **The leader is AAPL at 8 samples — 52 short of `IV_RANK_MIN_DAYS` (60).**

   At roughly one sample per trading day that is about ten weeks of runway before
   `ivRankFrom` starts returning a number computed as `(cur − min) / (max − min)`
   over a viewing-biased sample, with `historyDays` unable to tell the difference.
   **The fix must land before the floor is crossed**, and the shape of it is a
   provenance term in the rank — not a change to `IV_RANK_MIN_DAYS`.

   **What the floor is currently hiding, printed rather than asserted.** Today
   neither AAPL nor NVDA diverges — both give 0 with and without the floor, because
   current IV is the series minimum either way:

   ```
   AAPL  all n=8  [29.36 28.38 26.01 23.79 23.28 24.84 23.6 20.85]  cur 20.85 -> 0
         sweep-only n=1  [20.85]                                     cur 20.85 -> 0
         ^ that 0 is the `max === min` degenerate branch at n=1, NOT a percentile
   NVDA  all n=7  [35.96 33.88 34.28 32.94 35.05 33.86 30.61]        cur 30.61 -> 0
         sweep-only n=3 [35.96 33.88 30.61]                          cur 30.61 -> 0
   ```

   The divergence is latent, not visible today. **But `max === min → 0` means a
   degenerate series and a genuine bottom-of-range reading render identically**,
   which is the same class as the `hitRate` null that printed as a measured 0%.

   **`buyableFrom` is not currently ungated** — with `ivRank` null it falls to the
   `basis: 'proxy'` branch on IV/HV30, which labels itself *"A proxy, not a
   percentile."* The floor demoted the gate to a labelled proxy rather than
   disabling it.

   `ivRank` needs `IV_RANK_MIN_DAYS`-worth of unbroken daily history and none of
   these gaps backfill, so every day of delay is permanent.

   ### PRE-REGISTERED, written 2026-08-12 before the 2026-08-13 firing

   **The `ok === tickers.length` guard collides with today's 32-of-33 result.** Under
   it, today's sweep would not have stamped. That is correct for a transient miss —
   it retries at :30, per-ticker writes are idempotent, the gap fills. It is *wrong*
   for a name whose chain is chronically absent: `ivSnapshot` returning null counts
   as `!ok`, so one such name blocks the stamp **permanently**, `ivsweep:last` reads
   "never succeeded" every day while 32 of 33 samples land fine, and the sweep runs
   twice daily forever. That would turn a signal just made trustworthy into a
   constant. KTOS is the live candidate at n=1; CRCL, QUBT and similar names share
   the shape.

   **The two outcomes, fixed in advance:**

   - **KTOS records and `ok === 33`** → the stamp lands, the guard is correct as
     written, nothing to do.
   - **KTOS misses again** → the sweep runs at :15 and :30, `ivsweep:last` is absent
     all day, and 32–33 samples are present anyway. **Report and STOP.** Do not
     adjust the guard in the same breath. The open question is then whether
     `snap == null` ("no chain") should be distinguished from a thrown error ("the
     call failed") — the loop currently collapses them into `!ok` — and that is a
     decision to take with the data in hand, not while the surprise is fresh. **Run
     the capture below in that case**, because a daily double sweep is exactly the
     condition under which the series silently becomes the `:30` reading.

   **Cost of the sweep running twice, stated rather than assumed.** Derived by
   subtraction from measured branch totals, NOT directly measured — the sweep has no
   `_instr` of its own:

   | quantity | figure |
   |---|---|
   | 08-12 branch, Cloudflare counter (eod + sweep 32 names + macro) | **113** |
   | 08-11 branch (eod + sweep that produced nothing, no macro job yet) | **41** |
   | macro, measured in isolation | 1 ext |
   | ⇒ sweep of 32 names, by subtraction | **≥ 71 external**, **≥ 2.2/ticker** |
   | branch with the sweep running twice | **≈ 184** by that counter |
   | additional KV ops for the second pass (1 read + ~32 puts) | ≈ 34 |
   | ⇒ additional `capCost` | **≈ 105** |

   **THE ≈71 IS A LOWER BOUND, NOT A POINT ESTIMATE, AND THE ERROR RUNS ONE WAY.**
   The subtraction treats 08-11's 41 as "EOD alone", which holds only if that day's
   sweep failed *early*. If it failed late — chains fetched, nothing written — then
   41 already contains sweep work, so `EOD_alone = 41 − w` for some `w > 0`, and
   `sweep_0812 = 113 − 1 − EOD_alone = 71 + w`. Either way **≥ 71**. My own analysis
   left the failure point open, so this cannot be narrowed from here.

   A second, unquantified error source runs in both directions: the subtraction
   assumes EOD costs the same on both days, and it does not — its cost varies with
   news volume and index-chart failures.

   **Replace this with a measured figure at the first opportunity.** A stamping
   sweep gives one clean pass to measure; a double sweep gives two.

   Against the 10,000 ceiling this is **under 3%**, so cost is not the argument
   against the guard. The retry's real cost is elsewhere:

   - **It is NOT incremental.** The cron path passes no `skipIfPresent`, and there is
     no per-ticker "already have today" check, so the second pass re-fetches all 33
     chains to recover one name.
   - **IT REWRITES THE SERIES, AND THAT IS NOT HARMLESS.** An earlier revision of
     this section called it harmless; that was wrong, and only right about cost. A
     13:30 post-close ATM IV is a **different measurement** from a 13:15 one. If the
     guard misfires daily, every stored sample silently becomes the `:30` reading
     rather than the `:15` reading — identical keys, identical shape, identical
     `src: 'sweep'`, and a **systematic shift in what the series measures**. It lands
     in precisely the series `ivRank` will percentile at day 60, which is the one
     place a silent redefinition costs the most.

   ### CAPTURE — `iv-capture.mjs`, fire once and walk away

   The two passes are 15 minutes apart and the second overwrites the first, so the
   only chance to measure the shift is **between them**. That window is too narrow
   and too real-time to work by hand, so it is scripted:

   ```bash
   node iv-capture.mjs        # run between 1:16pm and 1:28pm PT; 1:17pm is the mark
   ```

   It takes pass 1 immediately, re-reads after 45s to confirm the first sweep has
   stopped writing (using the later read if it had not), waits past 1:33pm PT,
   takes pass 2, and prints the per-ticker `atmIv` delta, the `ts` gap, and which
   names appear in one pass only. Both raw snapshots are written to
   `iv-capture-out/` (gitignored) so the comparison can be redone offline with
   `node iv-capture.mjs --compare <pass1> <pass2>`.

   **It refuses outside the window rather than producing a meaningless pass 1** —
   too early captures a half-written set, too late may already contain the second
   pass. `--force` overrides, loudly.

   **Read-only, and the two ways to ruin the measurement are both refusals of
   discipline rather than of code:** never call `/api/iv/:ticker` (its "record
   before ranking" call site WRITES a sample), and do not expand a Long-tab row
   while it runs (`/api/long/:ticker` writes `src: 'long-live'`). Loading the Long
   tab itself is safe — `/api/long/batch` is a KV read with no outbound fetch.

   It reads through the Cloudflare REST API with wrangler's own credential rather
   than 33 serial `wrangler kv key get` calls, because npx startup cost alone could
   push pass 1 past the 1:30pm boundary and blend the two sweeps. One wrangler call
   is still made first, purely to refresh the OAuth token.

   **`node iv-capture.fixture.mjs` covers the branch the live dry run could not.**
   That run returned `rewritten: 0` — the no-change path — so the logic that matters
   on a day the guard misfires had never executed. The fixture synthesises a second
   pass from a real snapshot with six cases: `atmIv` up, `atmIv` down, a large move,
   a tiny move, **`atmIv` identical with a changed `ts`**, an untouched name, a name
   present in pass 1 and gone in pass 2, one recovered by the second pass, and one
   absent from both. 15 comparisons, all printed computed-vs-expected, with four
   per-ticker deltas and the aggregate statistics hand-checked.

   **Two behaviours it pins down, so they are defined rather than discovered:**

   - **A key present in pass 1 and absent in pass 2 reports distinctly from
     absent-in-both.** A disappearing key is a different fact from one that never
     existed, and with a 400-day TTL it should be impossible — the report says so.

   > **INSTRUMENT BOUND, FOUND ON THE FIRST REAL RUN — 2026-08-13. "ABSENT IN PASS
   > 1" IS NOT EVIDENCE OF ABSENCE.** The run reported `only in pass 2: PANW`
   > against `rewritten: 0`, which is self-contradictory: no second sweep ran, so
   > nothing could have written PANW between the passes. The stored key settles it —
   > **`ts 13:15:20 PT, src 'sweep'`**, written **1m45s before** pass 1 read at
   > 13:17:05 and missed by it. **KV reads are eventually consistent and
   > `iv-capture.mjs` reads through the REST API, which is subject to the same edge
   > propagation as the binding.**
   >
   > **It is not a write-ordering effect and that is the important part.** PANW was
   > written mid-pack; DELL, MDB and SHOP were written *later* (13:15:25) and were
   > all visible in pass 1. Propagation varies per key, so any single key can read
   > absent for minutes after its write.
   >
   > **This invalidates the `only in pass 1` and `absent in both` buckets** for any
   > read taken close to a write — both are built on absence. `rewritten`,
   > `untouched` and the per-ticker deltas are unaffected: they compare `ts` values
   > of keys that were actually returned, and a stale read returns an older `ts`,
   > never a wrong one.
   >
   > **Scope, stated precisely so it is not over-applied:** the bound bites on reads
   > taken *minutes* after a write. It does **not** retroactively invalidate the
   > 2026-08-12 KTOS-absent finding — that was re-confirmed by an independent
   > key-list count 19 hours later, long past any propagation window, and KTOS was
   > genuinely missing. **A settled read is still trustworthy; a fresh one is not.**
   >
   > The fix, if this instrument is used again, is to re-read the absent names once
   > more after a delay before reporting them absent. Not done.
   - **An identical `atmIv` with a changed `ts` reports as REWRITTEN, not
     untouched.** The bucket keys on `ts`, never on the value. Classifying it as
     untouched would hide exactly the case being tested for. The report then splits
     the rewritten set: how many carried an identical `atmIv` versus how many moved
     the measurement, because that split *is* the decision — all-identical means
     `skipIfPresent` would be an optimisation, any movement means the stored series
     depends on which pass wrote it and `skipIfPresent` protects the measurement.

   If the `:15` and `:30` readings differ materially, the non-incremental retry is a
   **data-integrity** problem rather than wasted subrequests — and that changes what
   the right fix to the guard is, because `skipIfPresent` on the cron path would then
   be protecting the measurement rather than merely saving fetches.

   **Capture only. Do not add `skipIfPresent` and do not change the loop.** The
   window admits exactly two firings (`m >= 15 && m < 45` with `*/15`), so there is
   no third pass to worry about.

17. **BLOCKED ON THE ACCOUNT OWNER — two capabilities the verification standard
   already assumes.** Neither is work to schedule; both are credentials to provide,
   and until they exist the corresponding checks must be reported as unrun rather
   than passed.

   - **A Cloudflare API token with Observability Read.** The telemetry query
     endpoint 403s under wrangler's OAuth scopes (`workers_tail:read` does not
     cover it), so `!! JOB-FAILED !!`, the `[cron] … branch=` dispatch lines and
     every job's own completion line — including the IV sweep's `ok/N` — are all
     unreadable. Workers **Analytics** (GraphQL `workersInvocationsAdaptive`) does
     work under the current token and gives invocation times, status and
     subrequests; it gives no log text.
   - **The Chrome extension reconnected. IT NOW BLOCKS THREE THINGS, listed here so
     the cost of the missing tooling is visible in one place instead of accumulating
     as separate caveats in three commits:**

     1. **The macro chip in-page assertion** — cache-busted load, identifier
        asserted in the running page, hard throw on stale code. §4(c) has been
        outstanding since 2026-08-12. Byte counts on the served source are not a
        substitute, by this repo's own rule.
     2. **The EOD placeholder styling.** `95934cc` verified what the card *says*
        via a text-level DOM shim, not how it looks. `· unavailable` still carries
        the cyan `.eod-badge` styling, which reads as an ordinary informational
        badge — a failure state wearing a neutral colour is the same
        absent-versus-empty family the text fix just closed.
     3. **Every future render check.** `alignChip`'s `no tag` / `no read`,
        `candDetail`'s refusal row, and the Long tab's lane statuses have all been
        verified by source or by shim, never in a browser.

     **What to run once it is available** (planned in advance so the checks are not
     improvised around whatever the page happens to show):

     - Load the deployed Pages `dashboard.html#long` with a cache-buster; assert an
       identifier from the current build inside the page and **throw** if absent, so
       a stale cached script cannot be reported as a pass — that exact failure
       already happened once, with byte counts matching at 210,796.
     - Read the macro chip's rendered state, both term values, `hostileVia` and the
       age treatment from the live DOM.
     - If `daily:eod` is a placeholder that day, read the **computed style** of
       `.eod-badge` — not just its text — and judge whether the failure state is
       distinguishable at a glance from a normal close summary.
     - Screenshot both, since neither the shim nor the accessibility tree settles a
       colour question.

18. **THE TWO SUBREQUEST COUNTERS DISAGREE — recorded, not resolved.** On the
   2026-08-12 1:15pm invocation, Cloudflare's `workersInvocationsAdaptive` reports
   **113 subrequests** for the whole invocation, while `_instr` stamped by
   `generateEODSummary` **9 seconds in, mid-flight**, already reads `extFetches 89 /
   bindingOps 33 / capCost 122`. A mid-flight snapshot cannot exceed a final total
   if both count the same events. The 6am invocation, which runs a single job to
   completion and is therefore clean, disagrees the same way: `capCost` 254
   (ext 139 / bind 115) against Cloudflare's 153.

   **Cloudflare's metric excludes KV binding operations — upgraded from hypothesis
   to strongly supported, 2026-08-12, by a natural experiment rather than a
   contrived one.** The second firing of the 1:15pm window (20:30:05Z) dispatches
   all three jobs, every one of which performs at least one KV `get` for its dedup
   check before returning. Analytics reports **0 subrequests** for that invocation
   against **3,437 µs CPU** — non-zero work, zero counted subrequests. The same
   shape appears on 08-11 (20:30:31Z, 0 sub / 3,257 µs). KV reads demonstrably
   happened and were demonstrably not counted.

   Still short of proof: this infers the KV reads from the dispatch path rather
   than observing them, and it does not establish which *other* binding types
   behave the same way.

   **THIRD DATA POINT — 2026-08-13, and it does NOT show disagreement in both
   directions.** The `daily:eod` record generated on the request path at 13:06:22 PT
   stamped `invocationFetches 50 / invocationCapCost 55`, against the analytics row
   at 20:06:14Z reading **54**. It is a clean comparison: one job, run to
   completion, `scope: "none"`.

   **The two units must not be mixed, and mixing them is what makes the direction
   look inconsistent.** `capCost` includes binding ops; the analytics figure (on the
   hypothesis above) does not. Compared like for like, every case points the same
   way:

   | invocation | `capCost` | `extFetches` | analytics | capCost − analytics | ext − analytics |
   |---|---|---|---|---|---|
   | 08-12 6am (clean, one job) | 254 | 139 | 153 | **+101** | **−14** |
   | 08-13 1:06pm request (clean, one job) | 55 | 50 | 54 | **+1** | **−4** |
   | 08-12 1:15pm (mid-flight, not comparable) | 122 | 89 | 113 | +9 | −24 |

   So `capCost ≥ analytics` in every case and `extFetches ≤ analytics` in every
   case. **Both directions are consistent, and both support the KV-exclusion
   hypothesis** rather than complicating it — the first column is the KV ops
   analytics omits.

   **What is NOT explained is the second column: analytics exceeds instrumented
   `fetch()` calls by 14 and by 4 — roughly 8–10% both times.** `INSTR` wraps
   `globalThis.fetch` and counts one call per invocation of it. **Untested
   hypothesis: Cloudflare counts each redirect hop as its own subrequest, while
   `INSTR` counts the originating call once.** Several upstreams here redirect
   (Yahoo crumb, SEC EDGAR). That would make `extFetches` a count of *intended*
   requests and the analytics figure a count of *HTTP round trips* — different
   quantities, both correct.

   **Testable and not tested:** issue a known number of fetches to a
   known-redirecting URL and to a known-direct one, and compare the delta. Until
   someone does, the residual is unexplained and `extFetches` should not be treated
   as a round-trip count.

   If true, the consequence is two-sided. `capCost` would be *conservative*
   relative to the platform's own accounting, which is the safe direction, and at
   113–190 against a 10,000 ceiling nothing is at risk either way. **But the unit
   the cost discipline is denominated in would then not be the unit the platform
   enforces** — and rule #1's *"quote `capCost`, never `extFetches`"*, together with
   the measured 125–143% understatement behind it, was derived assuming the two
   agree. **That assumption is now open.** Do not restate the understatement figure
   as settled until this is resolved.

19. **`mood:`'s WRITE PATH — AUDITED 2026-08-13, NOT EXPOSED. Queued as a check,
   closed on the same day, because the answer was already in the code.**

   Raised on the suspicion that `market-mood` post-dates the #15 stamp-guard audit
   and might therefore stamp unconditionally, inheriting the silent-failure mode
   closed everywhere else. **It does not.** Read directly from `worker.js`:

   | question | answer | evidence |
   |---|---|---|
   | runs on a cron branch? | **yes** — 2:00pm PT, `forward-returns+moves+mood` | `worker.js:11036` |
   | dispatched through `dispatchJob`? | **yes** | `dispatchJob(ctx, 'market-mood', …)` |
   | stamps a dedup key? | **yes** — `moodsweep:last` | `worker.js:7598` |
   | is the stamp guarded? | **yes** — `fetched === MOOD_SYMBOLS.length` | `worker.js:7597` |
   | stamped last, after the payload write? | **yes** | so a failed write leaves it unstamped |
   | dedup key outside the `mood:` prefix? | **yes** | nothing scanning `mood:` reads the stamp as a record |

   A partial run **stores but does not stamp** (a readable sector board with an
   unavailable verdict is a finding); a run where every fetch failed writes nothing
   at all. The incomplete path logs `!! MOOD-SWEEP-INCOMPLETE !!` with `fetched/N`.

   **Its coverage is stronger than the five jobs #15 fixed, not weaker.** Those were
   verified by forcing failures locally once; this one has standing assertions in
   `mood.check.mjs` §9 — four separate no-stamp paths (dedup skip, one index down,
   one sector down, and a failed payload write), plus *"dedup stamped LAST"* and
   *"dedup key is OUTSIDE the mood: prefix"*. A regression would fail the check
   suite rather than needing to be rediscovered in production.

   **The premise that it skipped the audit was wrong** — the stamp-guard table (in
   `docs/history.md` since the 2026-09-02 compaction) already carries a `market-mood`
   row reading *"built to the pattern above, never had the defect"*. Recorded here anyway, because "we checked and it is fine"
   is worth more written down than an open question that keeps getting re-raised.

   **Nothing was changed.** No fix was needed and none was made.

20. **THE FIVE #15 JOBS HAVE NO STANDING ASSERTIONS — a gap, not a defect, and
   `market-mood` is the pattern they should match.** Surfaced by #19's audit rather
   than by a failure.

   `eod-summary`, `iv-sweep`, `forward-returns`, `move-series` and `13f-slice` had
   their stamp guards verified **once**, on 2026-08-12, by forcing each failure
   locally and reading KV through the Worker's own binding. That measurement was
   real and both directions were checked — but it lives in a write-up, not in a
   runnable check. **Nothing fails if a guard is removed.** The verification cannot
   be re-run without redoing the forcing by hand, which is why the 2026-08-13 IV
   sweep guard could only be confirmed by watching production.

   `collectMarketMood` shows the shape to copy: `mood.check.mjs` §9 drives the real
   function against **stub bindings**, recording every `get`/`put`, and asserts the
   no-stamp paths individually — dedup skip, one index down, one sector down, a
   failed payload write — plus *"dedup stamped LAST"* and the dedup key sitting
   outside the record prefix. Stub bindings are what make it possible: no network,
   no KV, no forcing, and it is isolated by construction in a way a live firing
   never is.

   **Why this is queued and not done.** The five jobs fan out over real upstreams
   and their stub surface is larger than mood's 15 chart fetches — this is a real
   piece of work, not a mechanical copy. **It is also the only way the guards stay
   true**: they are now load-bearing for data that never backfills, and a guard
   nobody can re-test is one edit from silently reverting to the behaviour #15
   existed to remove.

   Note the asymmetry that makes it worth doing: a guard wrongly **present** costs
   one extra pass per day; a guard wrongly **absent** costs a permanent hole in a
   series. Not built.

9. **Chart pattern recognition.** Head-and-shoulders, cup-and-handle etc.
   Lightweight Charts supports custom drawings; recognition would be rules-based
   code or a Claude vision call against a chart screenshot.

10. **Backfill of recommendation history.** The forward log only grows from first
   use. RSI/MACD/Bollinger/analyst inputs are all reproducible from Yahoo history,
   so a replay script could synthesise "what would the model have said on date X".
   Roughly 100 lines of Node, and it would make the calibration card useful
   immediately rather than after 10 resolved entries.

11. **Two `setBadge()` implementations.** `index.html` and `dashboard.html` each
   carry one, byte-for-byte equivalent. No build step and no module system, so the
   alternatives were duplication or a third HTTP request. If a bundler ever
   arrives, unify these first — they are the most drift-prone duplication left.

---

## Security posture and residual risk

`POST /api/claude` was an unauthenticated passthrough that forwarded caller-supplied
`messages` to Anthropic on the owner's key. Four layers now sit in front of AI
spend. **None of them is authentication**, and the honest summary is that they
convert an unbounded liability into a bounded one — they do not make the Worker
secure.

### What each layer actually does

| Layer | Stops | Does **not** stop |
|---|---|---|
| **1. No passthrough.** Callers name a task + ticker; prompts are built in `worker.js` | The endpoint having any value as a free LLM. This is the only *structural* fix here | Someone burning your quota generating equity analyses of random tickers |
| **2. Origin allowlist**, absent Origin now rejected | Hostile web pages using the Worker through a visitor's browser; scanners that send no headers | `curl -H 'Origin: https://ambermlysak.github.io'`. Origin is client-set and forging it is one flag |
| **3. Shared secret** `x-dash-key` | Opportunistic abuse of a URL found in a network trace or a repo search | Anyone who opens devtools or reads `index.html`, which is public on GitHub Pages. **The secret is in the client bundle by design** |
| **4. Rate limits**, 40/IP/hour + 60/day global, counted in Claude *calls* | The bill being unbounded. This is the layer that actually protects money | A determined attacker rotating IPs, who still gets 60 calls/day out of you |

### What remains open, concretely

- **The secret is public.** Anyone who views source on the GitHub Pages site has it.
  Layer 3 raises the effort from "curl the URL" to "read one JS file". That is a
  real reduction in drive-by risk and nothing more. Treat it as a speed bump with
  a rotation procedure, not a credential.
- **Origin is forgeable in one flag.** Layer 2 is meaningful only against browsers,
  which honour it, and against lazy scanners, which do not set it.
- **The global daily cap is the real ceiling, and it is not zero.** 60 calls/day at
  the most expensive gated route (7500 output tokens) ≈ **$12/day worst case**, or
  ~$365/month, if someone with the secret decides to spend it. `AI_RATE_GLOBAL_DAY`
  is the only number that bounds this.
- **The ceiling counts Claude calls, not HTTP requests** — `aiGuard` takes a `cost`
  and `/api/watchlist/batch` charges one per queued analysis. This was not true at
  first: counting requests meant a 60/day ceiling actually authorised ~1,800 calls,
  because one batch request fans out to 30. Any new endpoint that makes more than
  one Claude call per request must pass its own `cost`, or it silently reopens the
  same 30× gap.
- **Cron spend is on top of the ceiling, not inside it** — see below. Since 2026-12-31 that
  holds for every job (the print-tape release read used to be charged), and the calls are
  counted per job in `claudetally:{PT-DATE}:{job}`.
- **Rate limiting is approximate.** KV has no atomic increment, so the counter is
  read-modify-write and concurrent requests undercount. A burst can overshoot the
  ceiling before the count catches up. It is a ceiling, not a valve.
- **A KV failure degrades to the secret alone.** If the counter read or write
  throws, the request proceeds and logs a warning. Failing closed on a KV blip
  would take the app down; the tradeoff is that a KV outage removes the ceilings.
- **KV writes are still attackable — the move to Workers Paid changed the shape of
  it, not the exposure.** The limiter writes two KV entries per gated request. Under
  the Free plan's 1,000 writes/day that meant sustained hammering could *exhaust the
  quota*, breaking the counters and the app's own caching. On Paid there is no daily
  write cliff, so the same hammering becomes *billed KV operations* instead: a
  smaller functional risk and a new cost one. Either way the rate limit bounds
  Anthropic spend, not KV spend.
- **Cron spend is outside all of this.** The scheduled jobs call `workerClaude()`
  directly and are bounded by their schedule, not by the gate. That is deliberate —
  they have no request to authenticate — but it means the ceilings describe
  request-path spend only.
- **Nothing here authenticates a *user*.** There are no accounts and no sessions.
  Every visitor to the public page is the same principal.

### What would actually close it

In increasing order of effort:

1. **Cloudflare Access** in front of the Worker — real identity, ~free at this
   scale, and the only item on this list that is genuinely authentication.
2. **Move synthesis fully server-side and delete the request path**, letting the
   cron own all generation. The page would read KV only, and there would be no
   AI endpoint to abuse.
3. **Anthropic-side spend caps** as the backstop that does not depend on this
   Worker being correct.

Until one of those is in place, the accurate statement is: *the endpoint is no
longer an open LLM proxy, and worst-case request-path spend is bounded at roughly
$12/day by a limiter that a determined attacker can still reach.*

## Visual design notes

- **Fonts**: Fraunces (display serif), Geist (body), JetBrains Mono (numbers). Serif headers in
  fintech are deliberately rare — it reads as editorial research rather than terminal clone.
- **Aesthetic**: "trading floor at midnight" — deep charcoal base (`#0a0a0c`), warm off-white text
  (`#f5f1eb`), restrained accents. Subtle grain overlay and soft radial gradients.
- **Colours** are CSS custom properties in `:root`; never hardcode a hex. `--bull` `#23d18b` /
  `--bear` `#f25f5c` (muted, not neon), `--amber` `#f4b740` neutral and stale, `--cyan` `#5ec5ea`
  data accent, `--violet` `#b48ead`, `--bg-0..3` background layers, `--ink-0..3` text.
- **`--violet` no longer means "mock data".** It marked the "Sample · upgrade: X" badges, which are
  gone along with the mock sections. It is now just an accent — earnings news tags, the week-ahead
  badge, options trade labels in the Midday pulse, and the earnings-unavailable panel. Nothing in
  the UI signals "this data is fake", because nothing is.
- **Provenance instead**: `.src-tag` on every card header, rendered from the `_meta` a fetch
  returned. Cyan when fresh, amber when the source is delayed or our copy is stale, red when the
  fetch failed. Never hand-written in markup — see honesty rule 5.
- **Centerpiece**: the AI Synthesis card, italic Fraunces verdict at 56px with a circular SVG
  confidence ring. The ring is drawn in **three discrete steps** (Low / Moderate / High) so the arc
  cannot be read back as a percentage — see honesty rule 6.
