# Depth Signals

Markers on the futures charts (tick chart and time charts) for order-book "trade signals" emitted by the data server's
depth analyzer. Client drawing: `src/components/charts/pixiChart/components/DrawDepthSignals.js`.

## What a signal is

The server (`TD_service_lite`, runs on another machine) closes a summary of the order book every **10 seconds** (a
"window") and saves it as a DepthMetrics row:

- `windowScore`: how hard the book leaned buy (+) or sell (-) in that window (imbalance, replenishment, trade
  activity, ...). Capped at ±10, comes in half steps.
- `cumulative`: decayed sum of the last 12 window scores (×0.82 per window of age). This is the **Depth Cumulative**
  lower pane.
- `consecutive`: how many windows in a row leaned the same way (the "streak").
- `signalShouldEmit` / `signalType`: whether the analyzer emitted this window as a signal.

A signal is **one 10 s window**, not a bar or a group of windows. It carries that window's close time and its
`lastPrice` (last trade when the window closed).

### Server emit rules (`depthSignalAnalyzerShared.js`, `evaluateSignal`)

| | Continuation (circle) | Swing (triangle) |
|---|---|---|
| \|windowScore\| | ≥ 4 | ≥ 5 |
| Window vs cumulative | same sign | opposite sign, even after adding this window |
| \|cumulative\| | ≥ 3 | ≥ 3 |
| Cooldown (per symbol) | 60 s | 30 s |

No minimum streak, no chop filter. A swing halves the cumulative, so a swing's stored cumulative often has the
opposite sign to its direction. Analyzer state is in memory and resets on server restart.

## Filters and presets (right-click the Depth Signals button)

Measured on ES, 9 days through 2026-12-01, ~900 signals/day:

- Scores: 4 (15%), 5 (32%), 6 (38%), 6.5 (7%), 7.5 (4%). A min score ≤ 4 filters nothing.
- Streaks: 1 (84%), 2 (11%), 3+ (5%), almost none past 5.
- Swings: ~3/day. Their streak is nearly always 1, so **min streak applies only to continuations**.

| Preset | Min score | Min streak | ≈ continuations/day |
|---|---|---|---|
| All | 0 | 0 | ~900 |
| Score 6+ | 6 | 0 | ~400 |
| Score 6.5+ | 6.5 | 0 | ~100 |
| Streak 3+ | 0 | 3 | ~40 |
| Best | 6 | 3 | ~20 |

Preset buttons apply immediately. Typed fields need **Apply**. Options are saved in localStorage
(`extremaIndicatorOptions.depthSignals`). Filtering is client side only, with no re-fetch.

## Drawing

- X: the bar that was open at the signal time (`barTimeLookup.findVisibleBarIndex`).
- Y: a short tick at `lastPrice`. The marker is offset 24 px above it for buys and below it for sells (more when
  several stack on a bar), joined to the tick by a thin line. The marker's height is **not** the bar's high or close.
- Size and opacity scale with streak and |score|.

## Where history comes from

| Chart | History source | Live |
|---|---|---|
| Tick (`BetterTickChart`) | raw `GET /API/rapi/depth-metrics` rows (also needed for the Depth Cumulative pane), filtered to `signalShouldEmit` | `depthTradeSignal-{symbol}` socket |
| Time (`PixiChartV2`) | `signals` array of `GET /API/rapi/depth-metrics/buckets` | same |

Both go through `useDepthSummaryBars` → `onHistorySignals`.

`/buckets` notes:
- One request covers at most 3 days / 864 buckets. Past that the server keeps `end`, moves `start` forward and returns
  `truncated: true`. The hook pages older ranges with `end` = the previous response's `start`. When that `start` falls
  mid-bucket, it drops the partial bucket and ends the next page at that bucket's end (max 10 pages).
- `signals` items: `{ timestamp, direction, signalType, windowScore, consecutive, cumulative, lastPrice, frontMonth }`.

`GET /API/rapi/depth-signals?symbol&start&end` returns only signal rows, with no range cap. It is not used yet: the
tick chart pulls raw rows anyway for its cumulative pane.

Time charts hold up to 10,000 signals (~11 days of ES); the tick chart holds 5,000. History and live copies of a signal
are de-duplicated: same direction and type within 2 s.

## Does it predict anything? (ES, 10 days, all sessions)

Stricter filters fire closer to the edge of the recent range: "Best" signals are in the top/bottom 20% of the prior 15
min range 61% of the time, vs 46% for all. They confirm a push already under way, which is why markers often sit at
local highs and lows.

Follow-through after 5/15/30 min is roughly a coin flip (45–54%) for every filter, and the average moves are under 1
point. There's no reliable reversal either. Useful as context ("pressure is one-sided here"), not as a standalone entry
signal. Not yet tested: RTH-only or in combination with other markers.
