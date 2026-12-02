# Phase 3: tick-aligned bins and indicator options

Status: complete. Paused before Phase 4 (historical chart integration and Pixi drawing).

## Delivered

- `src/components/charts/volumeProfile/volumeProfileBins.js`: pure visible-price bin planning and an adapter to Phase 2 indexed queries.
- `src/components/charts/volumeProfile/volumeProfileOptions.js`: defaults, persisted-value sanitation, settings fields, and indicator definition.
- `PixiChartV2.js`: registers the disabled-by-default Volume Profile toolbar definition, loads saved options, normalizes updates, and saves options through the existing storage helper.
- `IndicatorsBtns.jsx`: horizontal histogram SVG icon, select controls and conditional numeric fields, options panel, and validation before applying profile settings.
- Two new test files cover bins, index integration, saved settings, and settings UI behavior.

The toolbar and settings are available, but toggling does not yet fetch data or draw a histogram. The options panel identifies this unfinished rendering state. Phase 4 will connect the indicator lifecycle, history loader, client index, viewport, and Pixi drawing. There are no server changes in this phase.

## Bin contract

Input uses explicit rational tick size (`numerator` / `denominator`) from the canonical data contract. It does not use rounded display tick sizes. Either order of finite Y-axis bounds is accepted; output remains ascending in price independently of the scale's pixel direction.

Bounds select tick **centers**, inclusively. A bound within `min(1e-4, max(1e-7, abs(tickPosition) * Number.EPSILON * 4))` ticks of an integer is treated as that integer, matching the source price-grid tolerance. This handles decimal floating-point noise without deliberately including a materially outside tick. First and last included ticks are `L = ceil(lowPosition)` and `U = floor(highPosition)`. There are `T = max(0, U - L + 1)` visible tick levels.

- Auto: `B = T`, preserving one row per visible tick.
- Custom: positive safe integer count; `B = min(requestedCount, T)`.
- No included tick centers: zero bins; querying returns an empty array.
- Exact boundaries: `edge[i] = L + floor(i * T / B)`; BigInt arithmetic handles products beyond Number safe integer precision.
- Each bin covers `[edge[i], edge[i + 1])` with no overlaps or gaps.
- A 103-tick range divided into 10 bins gives seven 10-tick rows and three 11-tick rows.
- Empty-volume bins remain present. The requested count refers to tick partitions, rather than populated price levels.
- Negative prices are supported. Nonfinite bounds, unsafe tick positions/spans, invalid bin modes, or invalid counts fail explicitly.

The plan is lightweight: it holds the count and computes individual edges/geometry on demand. It does not allocate one object for every visible tick until the query adapter requests output rows.

Each output row contains integer `lowTick` / `highTickExclusive`, geometric `priceLow` / `priceHigh`, and `clippedPriceLow` / `clippedPriceHigh`. Geometric edges lie half a tick beyond the boundary tick centers. Clipped edges stay inside the supplied price bounds. Phase 4 must map these prices through the actual chart scale and clip graphics to the plot; no assumption about upward/downward pixel direction is built into these functions. A zero-width price domain can select a tick but has zero visible geometric height.

## Querying and efficient updates

```js
const plan = createVolumeProfileBinPlan({
    priceBounds: priceScale.domain(),
    tickSize: { numerator: 1, denominator: 4 },
    binMode: options.binMode,
    binCount: options.binCount,
});

// Direct index/store path; time bounds must follow Phase 2's minute selection policy.
const rows = queryVolumeProfileBins(store, plan, { startMs, endMs });

// Optional incremental visible-window path:
window.setRange(startMs, endMs);
const visibleRows = queryVolumeProfileBins(window, plan);
```

Import the functions from `volumeProfileBins.js`. The returned rows retain all five volume metrics from Phase 2: bid, ask, unclassified, total, and delta. Total includes unclassified; delta is ask minus bid. Bid/ask here classify executed trades, not resting order-book quantities.

The adapter queries at most 4,096 price intervals per call, respecting the existing index API budget. Auto ranges exceeding that count are queried in consecutive chunks, without merging rows or silently reducing resolution. This work is synchronous and should run when data/time/price/bin settings change, outside draw callbacks. No network request, normalization, sorting of raw distributions, or block rebuild is performed by bin planning/querying.

Width, opacity, colors, and display mode are deliberately absent from the bin-plan and indexed-query contracts. Appearance changes should reuse the returned volume rows; Phase 4 must maintain that separation. Changing the count queries existing prefixes with new integer boundaries. The integration test verifies that repeated count changes leave normalization and block-build counters unchanged.

Very wide Auto ranges can still generate many output rows and multiple synchronous query chunks. This phase preserves the specified semantics; actual browser allocation, rendering cost, and scheduling remain Phase 4/6 work. No new performance timing claims are made here. Phase 2's measured index results remain the data-query baseline.

## Settings and persistence

| Setting | Default / validation |
| --- | --- |
| Enabled | Off on initialization; existing toolbar toggle controls chart state. |
| Bin mode | Auto; Auto or Custom selector. |
| Custom count | 10; positive safe integer; disabled while Auto is selected. |
| Display | Total; alternatives Bid / ask / neutral and Delta (ask − bid). |
| Width | 0.25 of plot width; 0.05–0.75. |
| Opacity | 0.65; 0–1. |
| Bid color | `#ef5350`. |
| Ask color | `#26a69a`. |
| Neutral color | `#90a4ae`. |
| Time scope | Visible time range; session modes are deferred. |

Right-click or long-press the toolbar button to edit options. Invalid active numeric inputs prevent Apply and use the browser's validation message. Persisted values are sanitized against a whitelist; malformed enum/count/color values fall back to defaults and finite appearance numbers are bounded. Colors use six-digit hex strings. Unknown properties and saved UI metadata are discarded when constructing profile options.

Persistence uses the existing `extremaIndicatorOptions` localStorage document under its own `volumeProfile` entry. Actual option values are saved; the helper strips generated `fields`, and code restores current field metadata on load. Enabled state is not newly persisted. Existing indicator settings retain their behavior.

## Verification

Five focused suites: 38 tests passed, including the 30 Phase 1/2 tests and eight new Phase 3 tests.

New coverage includes:

- Exact 103/10 partition and 750 additional range/count combinations, including negative tick offsets.
- Reversed domains, zero/narrow/empty ranges, count capping, invalid bounds/count/mode, and decimal CL / exact ZN ticks.
- Auto output of 5,001 rows split into 4,096 + 905 indexed ranges, preserving empty rows.
- Real store/window agreement and conservation of bid, ask, neutral, total, and delta across bin counts without normalization or block rebuilds.
- Malformed saved options, value-only persistence, and restoration of current field metadata.
- Toolbar toggle, opening settings, Auto disabling custom count, rejecting fractional count, and applying custom count/display/color edits.

Command:

```sh
CI=true npm test -- --watchAll=false --runInBand --runTestsByPath src/components/charts/volumeProfile/VolumeProfileSettings.test.jsx src/components/charts/volumeProfile/volumeProfileBins.test.js src/components/charts/volumeProfile/VolumeProfileIndex.test.js src/components/charts/volumeProfile/VolumeProfileHistory.test.js src/components/API.volumeProfile.test.js
```

ESLint has no errors on phase files. The existing chart file retains four unrelated warnings (hook dependencies and an unused variable). Existing CRA dependency/Browserslist warnings remain. No dev server was started or restarted; no full browser rendering validation was claimed.

## Next phase

Phase 4: connect historical loading and viewport changes, query bins outside draw, render reusable Pixi geometry with correct scale/mask/width semantics, manage loading/partial state and cleanup, and verify chart behavior. Live socket synchronization remains Phase 5.
