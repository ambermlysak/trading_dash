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

**Fields to render:** `side` · `stop` (null means none could be computed) · `stopBasis` ·
`issuedPt` · `breachPt` · `breachExtreme` · `closedThrough` (`null` = that session has not
closed, not "no") · `reentry` with `priorStop` · `stopHistory` · `checkedThrough` · `asOf`.

**Show `asOf`.** The state is as of the last analysis run. The Worker does not re-test the
stop on read, so a stop hit since then still says `open`.

**Beside the call, when present:** `changedSince`, `basisAfterStop`, and
`flags {reentryUnexplained, levelUnsourced[], stopInCall}`. They are omitted on older
records; absent means "predates the field", not "no flags". `schemaEra: 'canonical-plan'`
marks records that have them (on `GET /api/analysis` only).

`lastCall` and `prevCall` are on the two single-ticker endpoints, not on the batch row.
