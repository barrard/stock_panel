# Futures volume profile implementation plan

Status: Phases 0–5 implemented. Source findings are in [the Phase 0 report](docs/volume-profile/PHASE_0_SOURCE_CONTRACT.md), delivery/index-query timings in [the Phase 1 report](docs/volume-profile/PHASE_1_HISTORY_DELIVERY.md), and the client volume index with correctness/performance results in [the Phase 2 report](docs/volume-profile/PHASE_2_CLIENT_INDEX.md). Phase 3 binning and saved settings are documented in [the Phase 3 report](docs/volume-profile/PHASE_3_BINS_AND_OPTIONS.md). Historical chart integration is documented in [the Phase 4 report](docs/volume-profile/PHASE_4_CHART_INTEGRATION.md). Live integration is documented in [the Phase 5 report](docs/volume-profile/PHASE_5_LIVE_MINUTES.md). Stopped before Phase 6. The server delivers saved minute distributions; the client builds and maintains the reusable index. Historical and dedicated live minute-profile rendering are connected for ES, CL, and ZN. The backend must load the new socket service; live-feed/browser acceptance remains for Phase 6.

## Objective

Add a Volume Profile overlay to the Pixi futures chart, alongside the existing indicators, with a horizontal histogram toolbar icon. The profile should show executed volume by price for the visible time range, split into bid, ask, and unclassified volume.

Panning, zooming, resizing, and changing the histogram bin count must not repeatedly scan raw trades or rebuild all historical price distributions. Historical data already supplies price-level distributions at one-minute resolution. Build a reusable index from those distributions and keep aggregation separate from Pixi drawing.

## Confirmed repository findings

Paths below are relative to this repository unless they begin with `../TD_service_lite/`.

| Area | Existing source | Finding |
| --- | --- | --- |
| Futures chart | `src/components/charts/pixiChart/PixiChartV2.js` | Owns indicator definitions and subscribes to futures live data. |
| Indicator lifecycle | `src/components/charts/hooks/useIndicator.js` | Creates indicator instances, registers draw functions, and cleans them up. |
| Toolbar and settings | `src/components/charts/pixiChart/components/IndicatorsBtns.jsx` | Existing data-driven indicator controls and options UI. |
| Chart viewport | `src/components/charts/GenericDataHandler.js` | Exposes `sliceStart`, `sliceEnd`, `slicedData`, price scales, chart layers, and draw registration. |
| Saved options | `src/components/charts/drawFunctions/indicatorOptionsStorage.js` | Persists options by indicator ID; currently uses a storage key named `extremaIndicatorOptions`. Explicitly add volume-profile persistence at its call sites if reusing it. |
| Tick sizes | `src/indicators/indicatorHelpers/TICKS.js` | Existing instrument tick table; some entries are rounded or zero and need validation before use as exact price-grid definitions. |
| Database schema | `../TD_service_lite/models/RithmicDataModel.js` | `RithmicData` documents hold metadata and arrays of bars. |
| Database metadata | `../TD_service_lite/controllers/RithmicData.js` | Parses profile cache keys into `cacheKeyType: "VolumeProfileMinuteBars"`, symbol, exchange, period, time range, and RTH/OVN session labels. |
| Historical profile decoder | `../TD_service_lite/services/rapi/util/HistoryPlant.js` | `onResponseVolumeProfileMinuteBars` preserves per-price volume arrays. |
| Existing history route | `../TD_service_lite/server.js` | `GET /API/rapi/requestVolumeBars/:symbol/:exchange/:barTypePeriod/:startIndex/:finishIndex/:cache?`. Use period `1` for this feature. |
| History request path | `../TD_service_lite/controllers/R_API_Controller.js` | `requestVolumeBars` delegates to `requestVolumeProfileMinuteBars`. |
| Session history helpers | `../TD_service_lite/services/rapi/util/HistoryTrackerFns/getDayMinuteVolume.js`, `getVolumeProfileBar.js`, and `getPriorData.js` | Existing code loads minute profiles in session-sized ranges and compiles RTH/overnight profiles. |
| Profile example | `../TD_service_lite/example-data-profile.json` | Shows a minute with parallel price, bid-volume, ask-volume, and unclassified-volume arrays. Price arrays are not necessarily sorted. |
| Existing profile analytics | `../TD_service_lite/services/rapi/dataFns/compileVolumeProfile.js` | Already aggregates per-price data and computes profile analytics; useful reference for semantics, but not a viewport query index. |
| Live trade source | `../TD_service_lite/services/rapi/util/MarketDataManager.js` | Receives individual trades with price, size, aggressor, and source timestamps before aggregation. |
| Current live publisher | `../TD_service_lite/services/rapi/util/RequestMarketDataUpdate.js` | Publishes `lastTrade` with last price and aggregate volume; aggressor and individual trade size are omitted. |
| Socket subscription registry | `../TD_service_lite/services/socketService.js` | Existing per-symbol rooms and subscription lifecycle can support a profile channel. |

Phase 0 inspected actual MongoDB records and saved 21 representative profile batches for ES, CL, and ZN. It verified volume conservation, identified end-marker/boundary-overlap behavior, and found root-symbol identity and incomplete-coverage limitations. Fresh replay, current-minute traffic, and provider completion semantics remain explicit verification gates in the Phase 0 report.

No dedicated minute-volume-profile socket event was found during inspection. The existing `lastTrade` payload cannot reconstruct exact volume at each price: assigning a second's aggregate volume to its last price would distort the profile.

## Initial behavior and scope

- Profile the visible chart time range by default, regardless of the candle timeframe.
- Anchor the horizontal histogram to the right side of the price pane, clipped to its plotting area.
- Use stacked bid, ask, and neutral/unclassified segments. Total bar width includes all three.
- Scale widths relative to the largest displayed bin; expose profile width and opacity as options.
- Use Auto bins by default: one bin per visible price-tick level.
- Allow a custom bin count, including 10 bins, with exact tick-aligned boundaries.
- Fetch missing historical coverage when the indicator is enabled and the viewport needs it; do not fetch on every draw.
- Keep loading, missing coverage, live synchronization, and empty-volume states distinguishable.
- Treat RTH/OVN as storage and cache partitions. The default visible-range profile can span both.
- Leave session-only profiles, POC/value-area overlays, anchoring tools, and historical subminute reconstruction for later enhancements.

Historical accuracy is one minute in time and one instrument tick in price. For an initial explicit boundary rule, include minute buckets intersecting the visible time interval. This can include volume outside a partial minute at either edge; never prorate a minute's distribution and present it as exact. A subminute historical view may therefore show one whole minute's profile. Use a tooltip or settings explanation for this behavior.

## Phase 0 — Verify source semantics and define contracts

### Work

1. Inspect representative stored `VolumeProfileMinuteBars` documents for ES and another supported futures instrument. Include RTH, OVN, a session boundary, and an incomplete/current session where available.
2. Confirm whether `symbol` is a contract symbol or a root symbol on each path. Define one identity containing contract, exchange, and exact tick size; never merge different expiries because their root symbols match.
3. Verify minute timestamps represent bucket start or end, whether wire timestamps are seconds or milliseconds, and the inclusive/exclusive semantics of requested start/finish times.
4. Check that price and volume arrays align, whether absent optional arrays mean zero, whether duplicate price entries occur, and how zero-volume minutes and gaps are represented.
5. Verify bid/ask aggressor conventions from the Rithmic decoder and existing compiler. These are executed volumes, not resting order-book quantities.
6. Preserve `profileNoAggressorVolume` separately. Check total volume against bid + ask + unclassified within each minute and record discrepancies without inventing a side assignment.
7. Decode protobuf uint64/Long values correctly at the boundary. Do not assume `.low` alone is the full integer; reject or explicitly handle values beyond JavaScript's safe integer range.
8. Confirm session boundaries using the existing exchange/session logic, including timezone, daylight saving, breaks, and holidays. The database's hour-based RTH/OVN label is descriptive metadata, not a sufficient trading-calendar implementation.
9. Inspect existing cache-hit response behavior and duplicate minutes from overlapping history requests. Ensure normalized history has the same shape whether read from MongoDB or Rithmic.
10. Establish a representative performance fixture: one session, several sessions, and a large multi-session window, with recorded minute and price-level counts.

### Deliverable / exit criteria

A small set of checked fixtures and a written normalized history/live contract. Every minute has an unambiguous identity, time interval, contract identity, and volume interpretation. Missing historical coverage is distinguishable from a successfully loaded interval with no trades.

## Phase 1 — Historical delivery and session cache

### Work

1. Add a frontend API helper for minute-profile history in `src/components/API.js`.
2. Reuse the existing request route if it can efficiently serve the saved batches. Its current cache lookup is by exact request cache key; arbitrary viewport bounds will not necessarily hit an existing RTH/OVN document.
3. Add a database-backed overlapping-range lookup if needed: select matching contract, exchange, `cacheKeyType`, and period where stored ranges overlap the requested interval. Filter and deduplicate returned minutes by the normalized contract/minute identity.
4. Prefer existing saved session batches before upstream replay. Preserve existing replay fallback where appropriate, and avoid one upstream request for every small pan.
5. Return coverage information with the data: requested interval, successfully loaded intervals, gaps/errors, and whether an active minute is partial. A missing document must not silently become a confirmed zero-volume interval.
6. Cache frontend data by contract, exchange, and session interval. Share pending requests and retain a bounded set of nearby sessions; pin sessions needed by the viewport.
7. Prefetch adjacent coverage when approaching a loaded boundary. Debounce viewport-driven requests and bound concurrent loads.
8. Cancel obsolete requests where supported and use generation IDs to discard late responses after a contract change or teardown.
9. Keep normalized timestamps in milliseconds throughout the frontend. Make unit conversion explicit in the API adapter.
10. If overlap queries become the main access path, add an appropriate compound metadata index after checking the query plan. Keep the existing unique cache-key index.

### Deliverable / exit criteria

The frontend can load a selected time window from saved RTH/OVN batches without duplicates. Repeated pans within loaded coverage produce no additional network requests. Errors and partial coverage remain observable.

## Phase 2 — Build the reusable volume index

Implementation and measured results: [Phase 2 client index](docs/volume-profile/PHASE_2_CLIENT_INDEX.md). Completed and stopped before Phase 3.

### Modules

Implemented pure data code is in `src/components/charts/volumeProfile/`. The original proposed placement below includes bins/drawing delivered in Phases 3–4; the Phase 4 report lists actual integration paths:

```text
src/components/charts/volumeProfile/
  normalizeMinuteProfile.js
  VolumeProfileStore.js
  VolumeProfileIndex.js
  volumeProfileBins.js
  useVolumeProfileData.js
src/components/charts/drawFunctions/DrawVolumeProfile.js
```

Names are proposals; match repository conventions during implementation.

### Canonical minute representation

```text
MinuteProfile
  contract / exchange
  minuteStartMs
  revision / source / completeness
  sorted tickIndexes[]
  bidVolumes[]
  askVolumes[]
  unclassifiedVolumes[]
```

Source prices already lie on ticks. Represent their positions internally as `tickIndex = round(price / exactTickSize)` only after validating grid alignment within a small floating-point tolerance; do not move off-grid prices onto valid prices. Sort once, merge duplicate tick indexes, and validate finite nonnegative volumes. Use precise instrument tick definitions, especially for fractional futures; do not silently use rounded table entries for an incompatible grid.

Use integer tick indexes as keys. Keep volume accumulation in a representation that cannot overflow normal workloads; `Float64Array` is suitable only within the validated safe integer range. Avoid 32-bit volume accumulators.

### Time blocks and price prefix sums

- Partition minutes into fixed blocks, initially around 32 minutes, scoped to session boundaries. Tune block size against fixtures.
- Retain each minute's sparse profile for corrections, boundary queries, and incremental viewport changes.
- Each block maintains sorted price tick indexes and cumulative bid, ask, and unclassified sums. Repeated price-range queries become binary searches and prefix subtraction.
- Prepare the same price-prefix representation for individual minutes used at the edges of a query.
- Use half-open price intervals `[lowTick, highTickExclusive)` everywhere to avoid counting boundary ticks twice.
- Assemble a visible-time query from complete blocks plus individual boundary minutes. Never include an entire RTH/OVN session when only part of it is visible.
- Finalized blocks remain reusable. Changes mark only affected blocks dirty; rebuild those outside the draw callback and at most once per scheduled update.
- Use stable minute keys instead of candle array positions, which shift when older chart data is prepended.

### Query strategies and invalidation

For a large time-window change, query each requested bin across the covered blocks and boundary minutes. If there are `B` bins, `K` complete blocks, `E` boundary minutes, and at most `P` distinct prices per queried unit, the basic query cost is approximately `O(B × (K + E) × log P)`. This is not constant time, but it avoids scanning all historical trades or re-binning every stored price entry.

For small pans, maintain a sparse visible-window tick accumulator: subtract departing minute profiles and add entering ones. Build its sorted tick/prefix view only when its contents change. Subsequent price-only zooms or bin-count changes can query that prefix view in approximately `O(B log V)`, where `V` is the number of distinct prices in the accumulator. Measure this optimization before making it the default path for every workload.

Cache query results using contract identity, visible minute interval, data generation/revisions, integer bin boundaries, and relevant aggregation options. Keep the expensive aggregation cache separate from pixel layout so width, opacity, and color changes do not invalidate volumes. Invalidate only results whose time coverage intersects corrected minutes.

Avoid storing a full time-prefix histogram for every minute: memory can grow with minutes multiplied by the full session price range. If block queries remain too slow at large scale, evaluate a hierarchical time-block index as a measured follow-up rather than committing to its memory cost initially.

### Deliverable / exit criteria

Pure index queries match a straightforward reference aggregation. Pan, zoom, correction, and prepend operations preserve totals. Build cost, query cost, and retained memory are measured on Phase 0 fixtures.

## Phase 3 — Tick-aligned bins and indicator options

Status: complete. See [the Phase 3 implementation report](docs/volume-profile/PHASE_3_BINS_AND_OPTIONS.md). Toolbar/settings are registered; histogram rendering and history/viewport wiring remain Phase 4.

### Bin rules

1. Convert the visible Y-axis bounds into inclusive visible tick levels using a defined floating-point tolerance.
2. Let `L` be the first included tick, `U` the last, and `T = U - L + 1` the count of included tick levels.
3. Auto uses `B = T`; custom uses `B = min(requestedCount, T)`. Validate a positive integer requested count and handle a range containing no tick levels explicitly.
4. For custom bins, define integer boundaries as `edge[i] = L + floor(i × T / B)`, for `i = 0 ... B`.
5. Bin `i` contains ticks in `[edge[i], edge[i + 1])`. Preserve empty bins so the chosen count has stable meaning.
6. Render a tick level as a price cell centered on that price. A bin's geometric edges are `(edge[i] - 0.5) × tickSize` and `(edge[i + 1] - 0.5) × tickSize`, then clip to the plot. Validate this against the chart's scale direction and bounds.

Example: 103 visible tick levels divided into 10 bins yields seven 10-tick bins and three 11-tick bins. This gives exactly 10 bins. Rounding every width up independently does not guarantee the requested count.

### Initial options

| Option | Initial behavior |
| --- | --- |
| Enabled | User toggles it in the existing indicator toolbar. |
| Bin mode | Auto by default, or custom count. |
| Bin count | Positive integer, active in custom mode; 10 is a useful initial custom value. |
| Width | Fraction of plot width, bounded so the profile does not fill the pane. |
| Opacity | Adjustable overlay opacity. |
| Colors | Separate bid, ask, and neutral colors. |
| Time scope | Visible range initially; session-specific modes can be added later. |

Persist actual values, not generated options-field metadata. Register the new indicator's horizontal histogram icon and settings with the existing toolbar. Document the distinction between total volume and executed bid/ask classification.

Auto mode can request many more rows than there are screen pixels. Preserve tick-level data and the selected semantics; do not silently change Auto to a different bin count. Profile rendering costs, use batched geometry, and introduce an explicit display-resolution option later if measurements require it.

### Deliverable / exit criteria

Bins cover the selected tick levels exactly once. Custom counts are exact up to the number of available tick levels. Changing colors or width leaves volume totals unchanged; changing bin count reuses indexed data.

## Phase 4 — Pixi rendering and chart integration

Status: implemented for historical ES/CL/ZN profiles. See [the Phase 4 report](docs/volume-profile/PHASE_4_CHART_INTEGRATION.md) for verification, the restarted-endpoint check, and browser validation limits. Live integration follows in the Phase 5 report.

### Work

1. Add a `volumeProfile` definition to `PixiChartV2.js` and register a unique draw-function key through the existing indicator lifecycle.
2. Implement `DrawVolumeProfile` with a persistent container and a small number of graphics objects or a batched mesh, depending on measured row counts.
3. Attach to an appropriate chart layer and mask to the main price plot, excluding axes and lower indicators.
4. Translate the chart's visible candles to actual time bounds; account for candle duration, gaps, temporary bars, empty space, and any chart padding. Do not infer profile minute positions from candle indexes alone.
5. Supply the latest cached bins to drawing. No network I/O, raw-data normalization, sorting, or full historical index rebuild is allowed in `draw()`.
6. Compute row positions with the current price scale and segment widths with the maximum displayed total volume. Guard the all-zero case.
7. Reuse geometry where possible. Avoid one React component, Pixi container, or text object per tick.
8. Coalesce data and viewport notifications into at most one profile update per animation frame. Integrate with the existing chart render scheduling to avoid redundant loops.
9. Separate dirty states: time selection, price/bin boundaries, data revision, pixel layout, and appearance. Repaint only what each change requires.
10. Keep a stable indicator/index instance across ordinary candle updates. Audit `useIndicator` dependencies so an incoming bar does not destroy and rebuild the history index.
11. Clean up subscriptions, pending scheduled callbacks, graphics, masks, and references when disabled, unmounted, or switched to another contract.
12. Show concise loading/partial-coverage state through the chart's existing UI patterns. Do not display stale data from a previous contract.

### Deliverable / exit criteria

The historical indicator works across pan, horizontal zoom, vertical zoom, resize, timeframe changes, and toggling. Drawing scales mainly with displayed rows rather than stored minutes. Existing candles and indicators continue to behave normally.

## Phase 5 — Accurate live minute profiles

Status: implemented; see [the Phase 5 report](docs/volume-profile/PHASE_5_LIVE_MINUTES.md) for the replacement-snapshot protocol, reconciliation/reconnect behavior, verification, and explicit provisional/source limits. Paused before Phase 6. The 150 ms configurable pan/zoom delay and unchanged-notification checks remain; temporary runtime performance diagnostics were removed. Archived measurements are in [the performance follow-up](docs/volume-profile/PAN_PERFORMANCE.md).

### Server accumulation

Add accumulation where individual trades are available in `MarketDataManager.js`, before price distributions are discarded by coarser publishers. Use event timestamps to assign trades to minutes. Track bid, ask, and unclassified volume by integer price tick. Confirm which trade-message flags distinguish incremental trades from snapshots/replays so cumulative messages cannot be counted as new executions.

Keep mutable profiles for the active minute and a bounded late-arrival window. Retain enough state to answer a new subscriber with a current snapshot even if no chart was subscribed when that minute began. Corrections and out-of-order events must update the affected minute rather than being attributed to the current wall-clock minute.

### Proposed socket contract

Add a dedicated, explicitly subscribed per-contract profile channel using the existing socket room system. Proposed names are `volumeProfile` for the channel and `volumeProfileMinute` for the event; confirm naming conventions during implementation.

```text
MinuteProfileSnapshot
  schemaVersion
  streamEpoch
  contract / exchange
  minuteStartMs
  revision
  isFinal
  profilePrice[] or tickIndexes[] plus exact tick-size metadata
  profileBidVolume[]
  profileAskVolume[]
  profileNoAggressorVolume[]
  coverage / source metadata as needed
```

Start with throttled whole-minute snapshots, approximately every 250–1000 ms while subscribed, plus completion/correction events. Snapshot replacement is easier to recover and deduplicate than raw deltas. Serialize shared payloads once per room update where practical. Measure actual bytes and CPU before choosing a cadence.

If whole-minute snapshots prove too large, add changed-price deltas later with an explicit base revision, monotonic revision, stream epoch, and snapshot recovery path. Do not mix snapshots and deltas without an explicit message type.

### History/live reconciliation

1. Subscribe and buffer incoming snapshots while loading initial history, or use a server-provided synchronization watermark. Fetching history first and subscribing later can lose trades in the gap.
2. Upsert snapshots by contract/minute identity; replace the prior minute contribution rather than adding cumulative volume again.
3. Compare revisions within the same stream epoch. Treat server restarts as a new epoch requiring synchronization; lower revision numbers from a new process are not automatically stale.
4. Resolve overlap between historical and live data with an explicit ownership rule. Once live owns an active minute, a late history response cannot overwrite it with an older partial snapshot.
5. Obtain an authoritative completed-minute profile from a verified completion source, using Rithmic history reconciliation where needed. Replace the whole minute once, invalidate its affected block, and retain revision handling for subsequent corrections.
6. On reconnect, show synchronization state, obtain a fresh active snapshot, and backfill missing completed minutes before declaring coverage current.
7. An `isFinal` marker means the normal minute has closed; it must not prevent later authoritative corrections.

The existing frontend `lastTrade` subscription may continue serving its current uses. It is not the source for the new volume-at-price accumulator.

### Deliverable / exit criteria

Live profiles update smoothly, match completed historical profiles, and recover after disconnects without duplication. Replaying the same snapshot twice has no effect on totals.

## Phase 6 — Performance, correctness, and lifecycle validation

### Focused automated verification

- Compare indexed queries with a simple reference implementation over randomized small minute profiles.
- Verify price-grid conversion, unsorted/duplicate price entries, empty bins, unequal tick allocations, negative prices, and floating-point boundary tolerance.
- Verify bid + ask + neutral conservation through block assembly and custom binning.
- Verify overlap deduplication, history/live replacement, revision ordering, stream epoch changes, late corrections, and reconnect recovery.
- Verify history coverage across RTH/OVN boundaries, timezone changes, contract changes, missing minutes, and successfully loaded empty intervals.
- Verify malformed arrays and unsafe numeric volumes are handled deliberately rather than producing NaN geometry or silent truncation.

### Measured performance

Record normalization/build time, per-block rebuild time, query latency, geometry update time, retained bytes, network bytes, and number of requests. Include both typical and worst-case instruments/ranges.

Use a 60 Hz interaction budget as the initial target. Aim for common profile query plus geometry work to remain below roughly 4 ms on the development machine, then validate on slower hardware. These are proposed targets, not measured guarantees. Large loads must avoid long uninterrupted main-thread work; use chunking or a Web Worker if profiling demonstrates a need.

Record p50/p95 interaction costs and memory after repeated navigation. Verify bounded session caching and teardown. Consider hierarchy, worker indexing, or delta transport only when the measurements identify a bottleneck.

### Manual acceptance

Validate against the user's already-running dev server; do not start a server unless requested.

Exercise repeated indicator toggles, rapid pans, fast zooming, manual price-axis scaling, resize, timeframe switching, historical loading, symbol switching during a request, disconnect/reconnect, and new-minute rollover. Compare selected bins against the saved source data. Ensure no draw-time fetches or index rebuilds occur in traces.

### Deliverable / exit criteria

Correctness checks pass, common interaction meets the agreed budget, memory remains bounded, and the profile recovers from ordinary data/socket interruptions.

## Phase 7 — Optional extensions after the core indicator is stable

- Session scope: visible range, current RTH, current OVN, selected session, or explicit anchored interval.
- POC and value-area lines derived from cached distributions, with documented tie and value-area expansion rules.
- Total-only and delta visualization modes while preserving all source components.
- Hover details for price bounds, bid, ask, neutral, total, and coverage quality.
- Shared session cache across multiple charts showing the same contract.
- Hierarchical summaries for very long histories, worker-owned indexing, and more compact live transport where justified by profiling.

## Suggested delivery order

| Milestone | Phases | Reviewable outcome |
| --- | --- | --- |
| A: source contract | 0 | Verified fixtures and history/live semantics. |
| B: history and index | 1–2 | Efficient, correct window queries from saved sessions. |
| C: historical chart indicator | 3–4 | Toolbar entry, settings, and interactive histogram. |
| D: live accuracy | 5 | Dedicated snapshots, completion reconciliation, reconnect recovery. |
| E: release validation | 6 | Correctness results and measured performance. |
| F: enhancements | 7 | Optional features chosen after the core is proven. |

Each milestone should preserve a working application and include only the checks relevant to its change. Backend changes belong in `../TD_service_lite`; chart, API client, settings, and rendering changes belong here. The existing unrelated working-tree edits must be preserved when implementation begins.

## Decisions to confirm from evidence during implementation

- Exact minute-marker and request-boundary semantics of stored data and replay responses.
- Full-contract identity mapping between chart selection, MongoDB documents, and socket rooms.
- Reliable tick-size metadata for every supported instrument.
- Actual historical coverage and whether saved session ranges match incoming requests closely enough to reuse the current route unchanged.
- Availability and timing of authoritative completed-minute profiles.
- Trade-message replay, correction, and deduplication semantics at the live source.
- Initial block size, snapshot cadence, cache limits, and whether worker indexing is necessary, based on measured fixtures.

These are implementation verification items. The agreed direction remains a visible-range profile backed by minute-level price distributions, configurable tick-aligned bins, cached queries, and reusable Pixi rendering.
