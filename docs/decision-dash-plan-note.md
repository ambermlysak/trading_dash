# Note for the decision_dash docs: design contract #3 is amended

Copy from here. Nothing in this repo reads this file.

---

**Contract #3, amended 2026-12-16.** One verdict record per trading day still holds:
`analysis:{TICKER}`, newest wins for the same day. **Plan state now persists across days
beside it**, in `plan:{TICKER}`. The rating is the model's and can change every day. The
stop is computed in code, can only tighten, and stays hit once hit. A `stopped` plan beside
a BUY is therefore a valid pair, not a conflict to resolve in the page. Never derive one
from the other.

**Where it arrives.** `plan` on every `/api/watchlist/batch` row, on
`GET /api/analysis/:ticker`, and on the `POST /api/ai/synthesis/:ticker` response.

**The three states of the field:**

| `plan` | meaning | render |
|---|---|---|
| `null` | no plan record exists | no plan tracked yet |
| `{state: 'unknown', reason}` | the record could not be read, or (with `side` and `stop` present) the stop could not be tested | unknown, with the reason; never as intact |
| an object with any other `state` | the plan | see below |

`state` is `none` (analysed, never rated BUY or SELL), `open`, `stopped`, or `closed` (the
rating changed; not a stop-out).

**Fields to render:** `side` · `stop` (null means none could be computed) · `stopBasis` · `refKind` ·
`issuedPt` · `breachPt` · `breachExtreme` · `closedThrough` (`null` = that session has not
closed, not "no") · `reentry` with `priorStop` · `stopHistory` · `checkedThrough` · `asOf`.

**An unknown plan's reason is `reason` on every payload** (the batch row's compact block and
the two single-ticker payloads; the stored record names it `unknownReason`, and the two
full payloads carry both, same text). Since 2026-12-23 one reason is *"the <date> session has
no bar in the feed, so the stop cannot be tested for it"*, with `checkedThrough` held at the
session before it. **`breachUntested`** (string array of ET dates) appears on a `stopped`
plan only when the breach was found after such an untested session; absent otherwise.

**Since 2026-12-24 the Worker rebuilds such a session from Yahoo's hourly bars (BARFIX)
before it tests the stop**, so that reason now appears only when the rebuild failed (the
hourly fetch failed, a session bar was missing, or the self-check against intact days was
off by more than 0.25%). A second reason is new: *"the rebuilt <date> low|high|close is
within 2% of the stop; hourly bars are not precise enough to call it"* — also `unknown`,
same rendering. Two new fields, each ABSENT when it does not apply (never `null` on the
wire): **`breachRebuilt`** (an object, on a `stopped` plan whose breach session was a
rebuilt bar: `{date, source: 'hourly', closeSource: 'previousClose'|'hourly', closeNote,
bars, expectedBars, sessionRule, checkedAgainst[], checked, highDiffPct, lowDiffPct,
closeDiffPct}`) and **`rebuiltTested`** (an array of those objects, the rebuilt sessions
the stop was tested CLEAR on). Either means the call rested on hourly data rather than a
daily bar, and a page should say so beside the state. The stored record also carries
`rebuildFailed` (`[{date, reason}]` or null) on the two single-ticker payloads only.

**`refKind`** says what the plan was issued from: `'close'` (the last completed close),
`'live'` (issued while the market was open, from the price at that moment) or `null` (no
reference, or no BUY/SELL plan). It describes the issue and does not change when the stop
tightens. **`stopBasis` always describes the current stop**, as text to show as it is:
`live price 456.62 at issue − 2 × ATR14 35.61` or `refClose 415.79 (2026-12-15) − 2 × ATR14
35.61`. Do not rebuild it from `refKind`. The reference price itself, `refClose`, is on the two
single-ticker endpoints only, and for `'live'` it is that live price despite its name.

**Show `asOf`.** The state is as of the last analysis run. The Worker does not re-test the
stop on read, so a stop hit since then still says `open`.

**Beside the call, when present:** `changedSince`, `basisAfterStop`, and
`flags {reentryUnexplained, levelUnsourced[], levelMislabelled[], stopInCall,
confidenceScaleSuspect, counterTrend}` (`counterTrend` is omitted without a 200D average). They are omitted on older
records; absent means "predates the field", not "no flags". `schemaEra: 'canonical-plan'`
marks records that have them (on `GET /api/analysis` only).

`lastCall` and `prevCall` are on the two single-ticker endpoints, not on the batch row.
