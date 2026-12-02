# Phase 4: historical chart integration and Pixi rendering

Status: implemented. Paused before Phase 5 (live minute-profile sockets and synchronization).

## What is available

The Volume Profile toolbar toggle now loads saved minute distributions for the visible candles and draws a horizontal histogram along the right edge of the main price plot. Existing Phase 3 settings select Auto/custom bins, total/stacked bid-ask-neutral/delta display, width, opacity, and colors. Right-click or long-press the icon to edit settings.

Initial integration supports the three grids verified against saved source data: ES `1/4`, CL `1/100`, and ZN `1/64`. Other symbols show an availability message and do not request history. This avoids applying the existing rounded Treasury display tick values to source data. Additional products need explicit verified grid definitions.

The source is explicitly **root-symbol saved history**. The chart labels that identity; an expiry-specific chart does not imply expiry-specific source coverage. Source completeness remains unverified even when the requested interval has saved rows throughout. There is no socket accumulation, trade-by-trade extension, or guarantee of current-minute freshness in this phase.

## Files and responsibilities

| File | Responsibility |
| --- | --- |
| `src/components/charts/drawFunctions/DrawVolumeProfile.js` | Owns one loader/cache, canonical store/index, visible-window accumulator, rows, and renderer per enabled chart/series lifetime. Coalesces chart notifications into scheduled updates. |
| `src/components/charts/drawFunctions/VolumeProfileRenderer.js` | Persistent Pixi container, three Graphics batches, one status Text. Receives calculated rows and paints only. |
| `src/components/charts/volumeProfile/profileViewport.js` | Verified grids and conversion from visible real candle intervals to elapsed-time and price bounds. |
| `src/components/charts/pixiChart/PixiChartV2.js` | Registers `drawVolumeProfile` through the existing `useIndicator` lifecycle with series/contract/timeframe dependencies. |
| `src/components/charts/volumeProfile/VolumeProfileHistoryLoader.js` | Adds clear-viewport cancellation and publishes successful prefetch completion for index synchronization. |
| `VolumeProfileChart.test.js` | History-cache/loader/store/window/renderer integration, viewport rules, rendering math, reuse, and resource teardown. |
| `VolumeProfileLifecycle.test.jsx` | Actual registration-hook behavior for incoming candles, timeframe/series/contract changes, toggling, and unmount. |

The Phase 3 unfinished-rendering notice is removed from the settings panel. No backend changes, dependency installation, server startup/restart, database writes, or unrelated chart refactors were performed.

## Visible-time selection

The adapter uses the first and last visible **real** candles' explicit `barStart`/`barEnd` values. Where necessary it calls the chart's existing feed-aware `barBoundsForBar`, which distinguishes start-labeled and end-labeled candles using the actual bar duration.

- Thirty-minute candles cover their complete 30-minute interval, rather than one minute around the label.
- Temporary real candles define an interval and can expose saved minute history; their candle volume is not added to the profile.
- Generated `isFake` padding is excluded. A padding-only or empty viewport clears the histogram.
- Market gaps between the selected candles remain part of the elapsed range; candle indexes do not stand in for time.
- Subminute bounds follow the Phase 2 enclosing-minute selection policy.
- The minute-aligned elapsed span must be at most 14 days. A month of 30-minute candles displays “Zoom to 14 days or less” and sends no history request. It does not silently choose a smaller time scope.
- Reversed price-scale domains are supported by the Phase 3 plan. Rendering converts geometric price edges through the current scale and clips them to plot height.

Panning into an oversized or empty viewport invalidates pending loader publications, clears debounce work, unpins history, and cancels unpinned requests in the owned cache. Returning to a valid viewport can reuse retained cached history. Price layout and chart dimensions are read after the chart has set its current scales.

## Update and rendering pipeline

1. Existing chart draw notifications invoke `drawVolumeProfile`, which only requests one animation-frame callback. Repeated calls before that frame are coalesced.
2. The callback reads the current viewport. A changed time range calls the debounced historical loader; it immediately publishes a cache snapshot while missing ranges are requested.
3. New historical snapshots synchronize retained cache batches into the canonical store. Previously normalized, unchanged batches are reused. Store updates rebuild only dirty blocks and update an attached visible-window accumulator.
4. The visible-window accumulator selects the time range. Small pans add/subtract entering/departing minute contributions; large changes use block prefixes. Price-only changes leave its accumulated distribution intact.
5. Bin queries run when time, data generation, price bounds, or bin settings change. Auto counts above 4,096 rows retain exact semantics through the Phase 3 query adapter's chunks.
6. A separate paint key includes layout, options, and status. Width/color/opacity/display changes reuse the same row array; a resize can repaint without re-normalizing or rebuilding blocks.
7. The renderer paints cached rows into three existing Graphics objects and updates one status label. It never fetches, normalizes, sorts raw distributions, queries the store, or creates per-row Pixi containers/text.

The scheduled update modifies persistent graphics directly; it does not call `chart.draw()` and create a recursive scheduling loop. The chart's existing Pixi application ticker renders the stage. The ordinary chart callback continues to handle candles and other indicators normally.

## Drawing semantics

The persistent container attaches to layer 2, which shares the main plot's existing mask. Axes, chart margins, and lower indicator panes are excluded. The row geometry uses half-tick price cells supplied by Phase 3 and works with either price-scale direction.

The largest displayed **total** volume sets the width scale, with maximum width equal to the configured fraction of plot width. Empty/all-zero rows produce no rectangles and never divide by zero.

- Total: one right-aligned bar using the neutral/combined-volume color.
- Bid / ask / neutral: three adjacent segments, ordered bid, ask, neutral, with the complete bar right-aligned.
- Delta: `ask - bid`; negative bars use bid color and positive bars use ask color. Absolute delta controls width against the same maximum-total scale. Neutral contributes to total but not delta.

Colors and opacity apply to histogram geometry; the concise status label remains readable. Empty bins remain in the calculated rows even when there is no visible rectangle.

## Lifetime and failure states

The `useIndicator` dependencies include root symbol, exchange, full contract label, timeframe, and the chart reference managed by the hook. Ordinary candle-array changes are deliberately absent. There is one stable store/index during ordinary updates, and a fresh instance when chart/series identity changes. The existing generic chart is recreated on timeframe changes, so the profile is recreated with it.

Chart resize destroys and recreates chart layers. The renderer detects its destroyed container and attaches fresh persistent graphics to the new layer, repainting already cached rows. It does not reload history for the resize.

Cleanup is idempotent: cancel the pending frame, dispose the loader and owned cache (aborting pending requests), dispose the store/window buffers, destroy owned Graphics/Text/container, and clear row/snapshot/chart references. Late loader results and scheduled callbacks are guarded. The existing indicator hook can invoke cleanup more than once when disabling; this profile safely handles that without modifying other indicators.

Status text identifies loading, missing saved history, partial time coverage, source issues, unknown source completeness, unsupported products, and excessive date range. Invalid data clears the histogram and gives a concise preparation-error message; the original exception is retained on the instance for debugging. It does not display stale volume from a different series. No missing interval is presented as confirmed zero-volume coverage.

## Verification

**47 focused tests pass across seven suites.** These include all prior 38 tests plus nine tests/checks for chart integration, lifecycle, and loader cancellation. Product files have no ESLint errors; the existing chart file retains four pre-existing warnings.

New verification includes:

- Thirty-minute/end-labeled candle bounds, temporary bars, fake padding, market gaps, enclosing minutes, exact 14-day acceptance, and oversized ranges.
- Real history loader/cache ingestion through the canonical store and visible-window queries to renderer geometry.
- Coalesced notifications and absence of draw-callback normalization/indexing.
- Appearance and layout updates reuse row objects, preserve normalization/block-build counters, and avoid fetching.
- Price changes query retained data; small pans retain the same store and request only missing time intervals.
- Returning from an oversized/empty viewport restores cached rows **and** repaints graphics/status.
- Destroyed resize graphics are recreated and repainted.
- No-history/load-error/unsupported states do not invent volume.
- Right-aligned side widths, total width, signed delta color/width, reversed price scales, and all-zero handling.
- Resource cancellation, idempotent cleanup, stale-frame suppression, and late-response suppression after clearing the viewport.
- Actual `useIndicator` registration remains stable through repeated candle-array updates and cleans up on identity/timeframe/toggle/unmount changes.
- Successful prefetch completion publishes a new snapshot so retained history can be synchronized promptly.

`npm run build` passed (optimized production build), with existing repository lint/style/dependency warnings. No browser automation tool or installed browser automation package was available. Automated Pixi tests use lightweight Graphics/Text mocks to verify geometry and lifecycle; **actual WebGL appearance, browser interaction, and browser frame-time measurements remain unverified here**. They are separate from the successful production compile and actual HTTP check.

### Restarted endpoint and real response check

A read-only request to the already running local backend returned:

```text
GET http://127.0.0.1:3003/API/rapi/volume-profile/history/ES/CME
    ?startMs=1792503000000&endMs=1792526400000
HTTP 200; 223,232 bytes; 25.990 ms (one sample)
```

The actual response contained one complete saved RTH interval: 390 minutes and 5,199 price levels. It was processed through the unmodified product store, visible window, and Phase 3 bin adapter in Node. An independent scan of the response arrays matched all output-side sums for one custom bin, ten custom bins, and 326 Auto bins:

| Metric | Result |
| --- | --- |
| Client canonical store build | 5.001 ms |
| One custom bin query | 0.181 ms |
| Ten custom bins query | 0.078 ms |
| Auto 326 bins query | 0.353 ms |
| Bid volume | 638,095 |
| Ask volume | 634,184 |
| Neutral volume | 0 |

These are single local/Node checks, not a warmed percentile benchmark, remote network estimate, or browser timing. Evidence is saved in [chart-smoke-check.json](chart-smoke-check.json). The endpoint was already registered; the agent did not restart it.

### Commands

```sh
CI=true npm test -- --watchAll=false --runInBand --runTestsByPath src/components/charts/volumeProfile/VolumeProfileLifecycle.test.jsx src/components/charts/volumeProfile/VolumeProfileChart.test.js src/components/charts/volumeProfile/VolumeProfileSettings.test.jsx src/components/charts/volumeProfile/volumeProfileBins.test.js src/components/charts/volumeProfile/VolumeProfileIndex.test.js src/components/charts/volumeProfile/VolumeProfileHistory.test.js src/components/API.volumeProfile.test.js
npm run build
node scripts/audit-volume-profile-source.cjs --check
```

## Paused before Phase 5

Live minute-profile event creation/consumption, snapshot-versus-increment semantics, revision ordering, history/live synchronization, and reconnect recovery are not implemented in this phase. Broad browser performance/lifecycle exercises and worker/resolution decisions remain Phase 6.
