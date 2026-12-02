# Volume profile — Phase 2 client index

Status: implemented. **Stop before Phase 3.** Historical profiles remain minute distributions delivered by the Phase 1 endpoint. The browser owns normalization, indexing, local queries, and updates. No index is built or serialized on the server in this phase.

## Implemented modules

All product modules are pure data code in `src/components/charts/volumeProfile/`:

| Module | Responsibility |
| --- | --- |
| `normalizeMinuteProfile.js` | Explicit millisecond minute/session validation, scalar uint64 decoding, validated tick positions, sorting/merging repeated prices, conservation checks, canonical sparse prefixes. |
| `profileMath.js` | Safe integer sums, binary search, sparse aggregation, prefix queries, tick-range validation, exact buffer byte accounting. |
| `VolumeProfileIndex.js` | Session-scoped time blocks, dirty-block rebuilds, complete-block/edge-minute selection, bounded result caching, correction invalidation, optional visible windows. |
| `VolumeProfileStore.js` | One series/grid per store, historical batch ownership, normalization reuse, duplicate/conflict handling, batch replacement/eviction, minute replacement, Phase 1 cache adapter. |
| `VolumeProfileWindow.js` | Optional visible-price accumulator: small pans add/subtract only entering/departing minutes; price-only queries use the retained prefix. |
| `VolumeProfileIndex.test.js` | Fixture checks, independent raw reference, randomized windows/updates, conservation, lifecycle, overflow, and invalidation tests. |

No chart component, indicator registry, socket subscription, backend controller, database index, or dependency was changed in Phase 2. The loader/store adapter is available for later integration; it has not been attached to a running chart.

## Price and volume representation

Source prices already lie on ticks. They are not corrected or rounded onto different prices. Each caller supplies an explicit rational grid, for example ES `{numerator:1, denominator:4}`, CL `{numerator:1, denominator:100}`, or ZN `{numerator:1, denominator:64}`. These grids were checked against Phase 0 samples; no rounded frontend tick table is used and no root/expiry mapping is inferred.

The normalizer verifies grid alignment, tolerating only small floating-point representation error, then represents each source price by its integer tick position. This makes ordering and half-open price boundaries unambiguous. Off-grid data is rejected. Negative prices are supported; the timestamp must still be a nonnegative epoch-ms minute.

Each canonical minute owns four `Float64Array` buffers:

- Sorted, unique `tickIndexes`.
- `bidPrefix`, `askPrefix`, and `unclassifiedPrefix`, each with a leading zero.

Per-price volume is the difference between adjacent prefix entries. Separate volume arrays would duplicate those values, so the minute retains only the prefix form. Repeated source prices within a minute are summed before prefix creation. Raw source arrays are never sorted or mutated. Canonical records retain explicit minute bounds, series/grid identity, saved-session identity/bounds, revision, completeness, source identity, side totals, and total volume.

Scalar volume decoding supports safe nonnegative numbers, decimal strings, BigInt, and saved `{low, high, unsigned}` Long representations. Both 32-bit words are decoded with BigInt before conversion. Unsafe/negative values, invalid arrays, and scalar/price-level discrepancies fail explicitly. Missing scalar totals do not prevent using valid per-price arrays, but present scalar totals must match. Missing bid/ask/unclassified arrays are rejected.

All prefix and query sums remain safe integers. The index also checks the total volume across retained canonical minutes before committing an update; a query can therefore never silently overflow when combining otherwise valid minutes. Unclassified volume contributes to total; delta is **ask minus bid**.

Public queries return fresh plain result objects. Canonical buffers and index internals are not public mutation APIs; treat them as read-only. Historical batches/minute objects must also be treated as immutable snapshots so reference reuse is valid. `replaceMinute()` explicitly ingests a fresh snapshot and replaces prior volume rather than adding it again.

## Blocks, query paths, and cache invalidation

The default block size is 32 minutes, configurable at construction. Blocks are anchored to saved-session start and never combine independent saved-session identities. A sparse block stores its canonical minutes and an aggregate tick/prefix profile. Gaps do not create zero-volume minute records. Blocks are selected using time bounds, including a prefix-max-end time search to handle overlapping/interleaved saved-window ownership correctly.

For a time query:

1. Expand subminute time bounds to intersecting whole minutes, matching Phase 1. The resulting range must be at most fourteen days.
2. Select complete blocks inside that range and individual canonical minutes at partial block edges.
3. Query each supplied half-open tick interval `[lowTick, highTickExclusive)` by binary search and prefix subtraction.
4. Return bid, ask, unclassified, total, and delta for each requested interval.

Callers supply explicit tick intervals. Generating histogram bins, selecting a bin count, converting tick positions back to display prices, and generating pixels belong to Phase 3/4. `[-Infinity, Infinity]` is supported for totals. Adjacent intervals do not share a boundary tick; overlapping intervals are independent queries and can intentionally overlap. At most 4,096 price intervals are accepted per call.

The index retains up to sixteen query results by default. The series/grid is fixed per index, so cache keys need only aligned time bounds and tick intervals. Color/opacity/width do not enter this data API. A correction invalidates only query results and the selected-unit plan whose time range intersects a changed minute. Cached result objects are copied on return. Repeated price-only queries can reuse the block/edge selection plan even when their tick intervals change.

`applyChanges()` accepts canonical upserts/removals and marks affected blocks dirty. Multiple updates can be grouped before `flush()`. `flush()` rebuilds dirty block price profiles, refreshes the small block-order lookup, and updates any attached visible windows. Queries reject dirty state rather than unexpectedly rebuilding during a draw. The store calls `flush()` once after its update reconciliation.

Historical prepend, full batch refresh, complete batch replacement including empty snapshots, and eviction use stable minute timestamps, not candle array positions. Updates reuse unchanged canonical records/buffers; a single corrected minute rebuilds one owning block. Store reconciliation still visits retained batch ownership after a data change; this is metadata work at ingestion, not historical price reaggregation during navigation. Reusing unchanged batch snapshots short-circuits reconciliation entirely.

## Optional visible-window accumulator

`store.createWindow()` creates one retained visible-price map and prefix profile for a chart viewport. It is explicitly owned and disposable; it is not enabled or wired to charts automatically in this phase.

- `setRange(startMs,endMs)` prepares the histogram state outside drawing.
- The initial range or a large jump aggregates complete-block/edge prefixes.
- An overlapping move with combined endpoint movement no greater than four block durations subtracts departing minutes and adds entering minutes. It then rebuilds only the much smaller visible-price prefix, not all historical minute distributions.
- Price-only queries perform binary searches on this retained prefix, without regrouping volumes, sorting prices, or visiting minute records.
- Index flushes subtract old snapshots and add new snapshots for changed minutes currently visible. Corrections outside the visible time interval leave its histogram alone.
- `window.dispose()` releases it; store disposal also disposes all attached windows.

Both paths were benchmarked. The visible-window path is substantially cheaper for small pans and price-only changes on the captured/synthetic ES and CL samples, so it is available for later chart integration. The block index remains the baseline for initialization, large time changes, arbitrary concurrent queries, and reference comparison. The default remains 32 minutes; 64 reduced large-window block-query costs in the replay, while 32 leaves smaller edge/update units. Browser interaction measurements in Phase 6 should determine final tuning.

## Batch ownership, budgets, and coverage

`setBatches(batches)` is an authoritative snapshot of retained batches: omitted batches are removed. `upsertBatch(batch)` adds/replaces one batch. `removeBatch(cacheKey)` evicts one. `syncHistory(historyCache)` reads only this store's series from the Phase 1 cache and synchronizes all retained batches, including data outside the visible viewport so nearby pans reuse it.

Identical minute distributions appearing in multiple saved batches have one deterministic owner. Conflicting unversioned minutes are excluded and recorded in `store.issues`; removing a conflicting batch restores the remaining valid owner. Duplicate minute rows inside a single batch are rejected because Phase 0/1 found/require unique within-batch identities. Prices may repeat inside a minute and are merged safely.

Default budgets match the Phase 1 retained data scale: 30,000 minute representations and 500,000 price levels, plus a maximum of 64 batches. Duplicate/conflicting retained representations count toward store limits too. Invalid or over-budget updates leave the accepted batches/index in place. No index-level LRU silently discards data: transport cache ownership controls batch eviction. The index keeps canonical prefix copies in addition to the raw transport objects; the store's raw snapshot references share those objects rather than copying every source array. Synchronize cache evictions and dispose the store to release both layers' references.

A zero query result means zero volume among **available indexed data**. It does not prove zero trading or complete coverage. Keep Phase 1 coverage and issues alongside query results, and include `store.issues` when presenting data quality. Root/expiry mapping, provider completion, omitted-minute semantics, and live snapshot revision ordering remain source gates. `replaceMinute()` is ready for an explicit complete snapshot, but no socket adapter, live authority policy, or stale-revision arbitration is implemented here; that is Phase 5.

## Integration contract for later phases

```js
import VolumeProfileStore from './volumeProfile/VolumeProfileStore';

const profiles = new VolumeProfileStore({
    series: { kind: 'root', symbol: 'ES', exchange: 'CME', contract: null },
    tickSize: { numerator: 1, denominator: 4 },
});
const visible = profiles.createWindow();

// After a Phase 1 data/cache update; historyCache.read()/prune has already applied expiry:
profiles.syncHistory(historyCache);

// Prepare after a viewport change, outside draw():
visible.setRange(visibleStartMs, visibleEndMs);
const volumes = visible.query({ ranges: [[30880, 30884], [30884, 30888]] });
// volumes.values: [{bid, ask, unclassified, total, delta}, ...]
// Phase 3 will supply these intervals. Cache the query result before drawing.

// Direct block query, without maintaining a visible accumulator:
profiles.query({ startMs: visibleStartMs, endMs: visibleEndMs,
    ranges: [[30880, 30884], [30884, 30888]] });

// Explicit complete minute snapshot; do not pass a volume delta:
profiles.replaceMinute(savedBatchKey, normalizedTransportMinute);

// Indicator disabled/unmounted, or identity/grid changed:
profiles.dispose();
```

## Verification and benchmark scope

Focused tests compare to an independent scan of raw minute arrays, including deterministic random time/price windows and random sequences of minute replacements, appends, removals, and viewport moves. Other cases cover all source fixtures and the three canonical examples; uint64 high-word edges; negative prices and invalid grids; scalar conservation; partial time buckets; adjacent price boundaries; sparse sessions; cross-session ownership/conflicts; corrections and localized invalidation; snapshot replay; prepend/eviction/disposal; immutable query outputs; resource budgets; coalesced changes; and safe-integer overflow.

```sh
CI=true npm test -- --watchAll=false --runInBand --runTestsByPath \
  src/components/charts/volumeProfile/VolumeProfileIndex.test.js \
  src/components/charts/volumeProfile/VolumeProfileHistory.test.js \
  src/components/API.volumeProfile.test.js

node scripts/audit-volume-profile-source.cjs --check

node --expose-gc scripts/benchmark-volume-profile-index.cjs \
  > docs/volume-profile/index-benchmark.json
```

The focused suites contain **30 passing tests** (16 Phase 2 tests plus the prior 14 frontend tests). The Phase 0 offline audit also passes. Focused ESLint and whitespace checks are recorded with completion. CRA's existing Babel private-property dependency emits its existing timer/dependency warning; no dependencies were changed for it.

The offline benchmark executes the actual client modules under Node/V8, using 16-, 32-, and 64-minute blocks. Captured ES/CL/ZN data is sparse across saved dates and must not be described as continuous fourteen-day coverage. The capacity case replays captured ES OVN/RTH distributions over ten weekdays within fourteen calendar days: **synthetic**, not additional historical market data. It contains 13,200 minute profiles and 123,150 price levels. Each configuration checks results against a raw reference and verifies a correction inside the visible window rebuilds exactly one block and updates that window.

Build costs are single samples with JIT/GC effects. Query distributions have 200 changing time windows, 200 changing price-range sets, and 1,000 identical cached queries. Each has up to 100 tick intervals (ZN has 19). The direct pan benchmark reads up to seven calendar days; direct price-only queries use the full loaded fourteen-day interval in ES/CL cases. Visible-window pan timings include both `setRange()` and querying, not just an unchanged cached result. Browser rendering/network/cache-ingestion costs are excluded. Initial builds can exceed a frame budget; browser measurements must determine whether worker/chunked builds are needed during integration.

`stats().typedArrayBytes` is an exact count of canonical-minute and block buffers. It excludes raw transport arrays, JavaScript objects/Maps, cached result objects, temporary allocations, and the separately reported visible-window buffers. Process heap deltas are estimates and can vary with garbage collection; array-buffer deltas can even include reclamation from earlier configurations. They must not be interpreted as total chart memory or substituted for exact live-buffer accounting. Full results are in [index-benchmark.json](index-benchmark.json).

### Recorded default-block results

Measured at 2026-10-21T07:03:07.537Z under v24.12.0; default 32-minute blocks.

| Case | Minutes | Build ms | Direct pan p95 ms | Small pan + query p95 ms | Window price-only p95 ms | Minute/block buffers MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| captured-ES | 8,063 | 49.52 | 3.041 | 0.152 | 0.024 | 3.12 |
| captured-CL | 4,102 | 28.50 | 1.122 | 0.085 | 0.024 | 2.91 |
| captured-ZN | 390 | 1.11 | 0.076 | 0.012 | 0.002 | 0.04 |
| synthetic-ES-14-calendar-days | 13,200 | 86.15 | 2.778 | 0.097 | 0.025 | 4.79 |

In the synthetic ES replay, initial visible-window preparation took 0.529 ms; its prefix buffers occupied another 11,192 bytes. A visible minute correction, including store ownership reconciliation, the affected block rebuild, and the visible accumulator update, took 7.069 ms and rebuilt exactly one block. The direct raw-reference query p95 was 23.157 ms over five samples. These are measurements of this replay under Node, not browser latency guarantees.

## Phase boundary

Phase 2 is complete. Phase 3 has not started. No automatic bin boundaries/counts, indicator options/icon, Pixi histogram rendering, chart lifecycle attachment, compression middleware, or socket subscriptions have been added. Existing Phase 1 transport and its fourteen-day cap are unchanged. The next phase is tick-aligned bins and indicator options.
