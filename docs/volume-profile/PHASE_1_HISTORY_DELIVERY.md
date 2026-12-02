# Volume profile — Phase 1 historical delivery and cache

Status: Phase 1 implemented. Its original stop boundary was before Phase 2; the separately authorized client index is now documented in [the Phase 2 report](PHASE_2_CLIENT_INDEX.md). Histogram bins, indicator controls, chart rendering, and live profile sockets remain future phases.

## Backend delivery

Implemented in `../TD_service_lite/controllers/VolumeProfileHistory.js`, registered in `../TD_service_lite/server.js`:

```text
GET /API/rapi/volume-profile/history/:symbol/:exchange?startMs=...&endMs=...
```

Example, crossing the October 20 ES overnight/RTH boundary:

```text
/API/rapi/volume-profile/history/ES/CME?startMs=1792502940000&endMs=1792503120000
```

The endpoint is explicitly for the saved root-symbol series inspected in Phase 0. It does not resolve a root into a futures expiry. Frontend callers must supply `{kind:"root", symbol, exchange, contract:null}`. Full-contract history/live joining remains an explicit future source gate.

### Query strategy

1. Select metadata using `cacheKeyType:"VolumeProfileMinuteBars"`, exact `symbol`/`exchange`, and `barTypePeriod:1`, with half-open overlap predicates `startIndex < requestedEnd` and `finishIndex > requestedStart`.
2. Read `cacheKey`, `startIndex`, and `finishIndex` through the covered `volume_profile_history_range_v1` index, stopping at 65 matches so oversized requests fail before any large payload fetch. Typed bounds are authoritative; no bounds are parsed from the cache key. Session labels are optional.
3. Fetch only matching documents using the existing unique `cacheKey_1` index. The key remains an opaque saved-batch identity.
4. Validate source timestamp units and parallel arrays. Convert the audited seconds-based end markers to milliseconds exactly once. Return explicit `minuteStartMs` and `minuteEndMs` alongside millisecond `datetime`.
5. Discard rows outside their own saved batch's requested interval. This removes the collector's extra finish bucket before neighboring batches are combined.
6. Deduplicate overlapping minute identities. Keep one identical distribution; exclude conflicting unversioned distributions and report an issue rather than silently selecting an authority.

Full saved batches are delivered to allow reuse for nearby pans. They can extend beyond the requested viewport; the coverage fields are clipped to the requested interval. Batches contain only minutes retained after the shared deduplication pass. Prices and volume arrays remain source distributions: conversion to exact ticks, uint64 normalization, price-prefix structures, and volume queries belong to Phase 2.

The API validates positive-width epoch-ms intervals, expands subminute bounds to intersecting whole minutes, and limits the resulting interval to 14 days. Requests exceeding 64 saved documents, 50,000 raw minute rows, or 500,000 retained price levels fail explicitly with HTTP 413; callers can narrow the requested range. The frontend already chunks individual requests to at most one day. Database queries have time limits, and the HTTP response uses `Cache-Control: no-store` because the frontend owns cache freshness.

### Response contract

```text
schemaVersion: 1
series: {kind:"root", symbol, exchange, contract:null}
markerUnit: "milliseconds"
markerMeaning: "end"
requested: [alignedStartMs, alignedEndMs)
asOfMs
batches[]:
  cacheKey / session (nullable) / startMs / endMs
  sourceCompleted: "unknown"
  minutes[]:
    minuteStartMs / minuteEndMs / datetime (= minuteEndMs)
    profilePrice[]
    profileBidVolume[] / profileAskVolume[] / profileNoAggressorVolume[]
    volume / bidVolume / askVolume (source uint64 representation retained)
    completeness: "partial" if its end is in the future, otherwise "unknown"
    revision: null
boundaryRowsRemoved
duplicatesRemoved
issues[]
coverage:
  queryComplete: true
  sourceCompleted: "unknown"
  verifiedCoverage: []
  availableIntervals[]
  unconfirmedIntervals[]
  activeMinutePartial
```

`queryComplete` means the saved-document lookup finished successfully. It does **not** mean the upstream session is complete. `availableIntervals` records minutes actually returned; omitted intervals remain unconfirmed. A successful response containing no saved batches remains distinguishable from a failed query and from verified zero-volume coverage. Invalid rows are excluded with issues; database failures produce a non-success HTTP status.

The old `requestVolumeBars` route and its replay/cache behavior remain available unchanged. The viewport loader deliberately uses the new database-only route. It does not automatically trigger replay: reliable provider completion/zero-omission semantics were not established in Phase 0, so a replay fallback cannot yet promote unknown coverage to complete. This phase does not fix the collector or rewrite existing database records.

### Verified index and measured request costs

The follow-up replaced prefix-key discovery with typed metadata lookup and created this index in local MongoDB, also declared on `RithmicDataModel`:

```js
{ cacheKeyType: 1, symbol: 1, exchange: 1, barTypePeriod: 1,
  finishIndex: 1, startIndex: 1, cacheKey: 1 }
// name: volume_profile_history_range_v1
```

Equality fields come first; `finishIndex` leads the range fields so recent requests skip old sessions. `startIndex` and `cacheKey` keep the metadata projection covered. The existing unique cache-key index remains the payload-fetch index. Both hinted and unhinted execution plans selected the new covered index in every measured window. An isolated historical-window check examines more index keys than recent windows because interval overlap has two inequalities; it still reads no full documents during discovery. This is a measured current-size result, not a constant-work guarantee as history grows.

The metadata audit found all 6,494 saved ES profile keys in the typed lookup, with zero invalid bounds and zero bounds differing from their cache keys. There is no inferred need for a legacy metadata fallback in that saved ES set.

The benchmark invokes the real controller against local MongoDB through a temporary loopback HTTP harness. It includes database access/BSON decode, validation, boundary filtering/deduplication, JSON serialization, uncompressed HTTP transfer, and client JSON parsing. It excludes application middleware, remote network/TLS, frontend cache ingestion, and future volume-index construction/rendering. Five measured warm requests follow a first request for each window; p95 is the largest of those five samples, not a production latency estimate. OS/DB caches were not forced cold. Full sessions are returned for cache reuse even for the three-minute window.

| Window | Session docs | Minute profiles | Metadata keys / full docs examined | JSON MB | HTTP p50 ms | HTTP p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| session-boundary-3-minutes | 2 | 1,320 | 3 / 0 | 0.66 | 16.54 | 18.17 |
| recent-1-days | 2 | 1,320 | 3 / 0 | 0.66 | 12.71 | 18.11 |
| recent-7-days | 10 | 6,600 | 11 / 0 | 3.26 | 61.79 | 72.84 |
| recent-14-days | 20 | 13,200 | 21 / 0 | 6.27 | 114.06 | 115.62 |
| historical-7-days | 11 | 4,416 | 335 / 0 | 2.59 | 49.00 | 53.81 |

All measured requests returned HTTP 200 with zero reported data issues. The fourteen-day sample returned 102,747 price levels, removed 20 extra finish rows, and fetched exactly 20 documents. Metadata discovery remains sub-millisecond in the warm stage samples; fetching/decoding the payload dominates. Its JSON is approximately 6.27 MB; an offline gzip size check produces approximately 0.74 MB, but compression is not enabled or included in the reported HTTP timings. Synchronous gzip itself has a cost, recorded separately; no middleware changes were made here.

The fourteen-day limit and existing row/level/document budgets remain. A thirty-minute candle timeframe still needs minute-profile history underneath it. The current frontend requests at most one day per call with two concurrent requests and reuses full cached batches, so the fourteen-day direct request is a backend capacity check rather than the exact frontend request pattern. A full month remains rejected.

Reproduce from `TD_service_lite`:

```sh
node testing/benchmark-volume-profile-history.cjs > /tmp/volume-profile-history-benchmark.json
# On a database where the declared index has not yet been created:
node testing/benchmark-volume-profile-history.cjs --ensure-index > /tmp/volume-profile-history-benchmark.json
```

The optional flag creates only the named index; neither run writes source records or starts/restarts the application server. The temporary HTTP harness binds an ephemeral loopback port and closes after measurement. The index must exist before this controller is deployed because discovery explicitly hints it. The complete measured plans, per-stage costs, payload sizes, timestamps, and first-request timings are retained in [history-benchmark.json](history-benchmark.json).

## Frontend history layer

Files:

- `src/components/API.js`: `API.rapi_requestVolumeProfileHistory`, with encoded identity, millisecond bounds, and `AbortSignal` support. The shared GET helper forwards a supplied signal and continues throwing on HTTP failures.
- `src/components/charts/volumeProfile/historyIntervals.js`: half-open interval operations, whole-minute bounds, and explicit root-series identity validation.
- `VolumeProfileHistoryCache.js`: bounded session-batch cache, pending-request sharing, deduplication, and coverage snapshots.
- `VolumeProfileHistoryLoader.js`: debounced viewport lifecycle, adjacent prefetch, generation protection, and cleanup.
- `createVolumeProfileHistoryLoader.js`: binds the API helper to an owned cache, or accepts a shared cache.

### Cache behavior

- Cache keys include root series identity, exchange, and the saved batch cache key/interval. Different series never share minute state.
- Returned session batches are reused beyond the immediate viewport. Overlapping pending requests share their already-requested intervals; only uncovered intervals are queued.
- Request chunks are at most one day, with at most two concurrent requests by default.
- Cached minutes are deduplicated when data changes, then stored sorted by time. Reading a viewport binary-searches its first minute and selects the matching slice. It does not sort prices, bin volume, or rebuild historical price distributions.
- Defaults: 32 batches, 30,000 retained minute rows, and 500,000 retained price levels. Least-recently-used unpinned batches are evicted. A monotonic access counter preserves LRU order even when calls share a clock timestamp.
- The current viewport's overlapping batches are pinned. If pinned data alone exceeds a hard budget, loading fails with an explicit narrow-range error instead of silently dropping visible data.
- Complete-looking closed batches expire after ten minutes. Sparse, truncated, or still-open requested batches expire after 30 seconds. Neither freshness policy asserts upstream completeness.
- Successful negative lookups are remembered for 30 seconds to prevent retry storms, while coverage remains unconfirmed. A request marker tied to evicted batches cannot falsely keep those batches loaded.
- Cache errors propagate to the foreground loader. Prefetch errors have a separate `prefetchError` field. No transport failure becomes an empty success result.

### Viewport lifecycle

`setViewport` immediately publishes the current cached snapshot plus `loading:true`, then waits 100 ms by default before ensuring missing data. A new viewport cancels its prior debounce timer. Every publication checks a generation number, so a late response for the old symbol cannot replace the new view.

After a successful load, a viewport within five minutes of a loaded batch edge may prefetch 30 minutes of adjacent coverage. Full adjacent batches returned by the server are reusable on subsequent pans. Prefetch runs through the same request limits and cache budget.

An owned cache aborts obsolete requests on viewport changes and aborts remaining work on disposal. When callers deliberately share a cache, disposing one loader releases its pins and ignores its late results while leaving other observers' requests alive. The shared cache owner must eventually call `cache.dispose()`.

### Integration example for the later chart phase

```js
import createVolumeProfileHistoryLoader from './volumeProfile/createVolumeProfileHistoryLoader';

const history = createVolumeProfileHistoryLoader({
    onChange(snapshot) {
        // snapshot: series, requested, minutes, issues, coverage, loading, error
        // Feed the future index outside draw(). Do not mutate cached source records.
    },
});

history.setViewport(
    { kind: 'root', symbol: 'ES', exchange: 'CME', contract: null },
    visibleStartMs,
    visibleEndMs
);

// On disable/unmount:
history.dispose();
```

This integration is intentionally not attached to `PixiChartV2` yet. Existing chart/server processes were not started or restarted. A running backend needs to load the changed route before the new helper can be used against it.

## Verification

Focused frontend tests cover API bounds/signal forwarding, HTTP and abort failures, pending request sharing, full-batch reuse, negative-cache expiry, duplicate/conflict handling, LRU/pins/budgets, concurrency and request sizing, response-unit validation, debounce, stale-symbol suppression, disposal, prefetch, and shared-observer lifetime.

```sh
CI=true npm test -- --watchAll=false --runInBand --runTestsByPath \
  src/components/charts/volumeProfile/VolumeProfileHistory.test.js \
  src/components/API.volumeProfile.test.js

node ../TD_service_lite/testing/volume-profile-history.test.js
```

Results: **14 frontend tests and 9 backend tests passed**. Backend/controller and server syntax checks passed. All 21 saved Phase 0 profile batches also passed the new backend's timestamp/array validation and own-session boundary filtering in an offline fixture check. Real MongoDB checks verified the typed covered index plans and timed the real controller over five windows as recorded above. The original service check also verified combined session uniqueness and requested-window coverage. No upstream replay, source-record writes, full application build, or interactive chart test was performed for this data-only phase. The follow-up created the declared compound database index and ran the isolated HTTP integration benchmark above.

The frontend test runner's open-handle diagnostic points to a timer inside the existing `@babel/plugin-proposal-private-property-in-object` dependency; the focused tests themselves pass. No dependency changes were made for that unrelated toolchain warning.

## Phase boundary and retained limits

Phase 1 is complete. Phase 2 now supplies scalar-volume decoding, internal exact tick positions, the block/prefix volume index, and indexed profile queries; see [its completion report](PHASE_2_CLIENT_INDEX.md). Transport-cache source arrays remain intact and unsorted; the index owns separate canonical prefix buffers.

Root/expiry mapping, reliable upstream completion, verified zero-volume gaps, exact metadata for every instrument, and live reconciliation retain the Phase 0 limits. These are represented explicitly in identity and coverage; they are not silently assumed by the history layer.
