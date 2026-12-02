# Volume profile — Phase 0 source verification and contract

Status: source audit and contract design finished; Phase 1 has not started. No application behavior, database records, or backend files were changed. Production rollout still requires the explicitly listed provider/live verification below.

Captured at **2026-10-21 05:49 UTC** (October 20 in Los Angeles). Counts describe this capture, not a continuously refreshed database inventory.

## Artifacts and reproducibility

- [`source-audit.json`](source-audit.json): per-document observations, inventory, boundary overlaps, candle comparisons, and workload definitions.
- [`source-fixtures.json.gz`](source-fixtures.json.gz): 21 actual stored profile batches and their available matching candle batches. Approximately 1.72 MB compressed / 13.02 MB JSON. Contains public-market data and cache provenance, with MongoDB IDs removed and no credentials.
- [`normalized-examples.json`](normalized-examples.json): proposed normalized ES, CL, and ZN minute records derived from those fixtures. These examples are a contract illustration, not production normalization code.
- [`../../scripts/audit-volume-profile-source.cjs`](../../scripts/audit-volume-profile-source.cjs): repeatable read-only capture and offline verification.

From `stock_panel`:

```sh
node scripts/audit-volume-profile-source.cjs --check
node scripts/audit-volume-profile-source.cjs --capture
```

`--check` requires no database connection. It checks unsigned 64-bit edge cases, the fixture checksum, reproducible audit results, array validity, price grids, and volume conservation. `--capture` replaces these local audit artifacts using read-only MongoDB queries; it uses dependencies and environment configuration from `../TD_service_lite`. It never starts the application, invokes Rithmic replay, calls cache-writing controllers, or modifies the database. Recheck and review this document after refreshing fixtures; its narrative counts are not generated automatically.

## Verified observations

### Storage and instrument identity

MongoDB collection: `rithmicdatas`. Cache keys follow:

```text
RequestVolumeProfileMinuteBars-{symbol}-{exchange}-{period}-{startMs}-{finishMs}
```

The existing unique `cacheKey` index was usable for anchored prefix reads during capture. Correction after metadata review: all 21 captured documents have `cacheKeyType`, `symbol`, `exchange`, `barTypePeriod`, `startIndex`, and `finishIndex`; older samples lack session labels, not those query fields. Typed bounds equal the cache-key bounds in all 21 samples. The Phase 1 follow-up also verified all 6,494 saved ES profile keys have matching typed lookup records and valid bounds.

| Root | Exchange | All stored profile documents | RTH label | OVN label | No session label |
| --- | --- | ---: | ---: | ---: | ---: |
| ES | CME | 6,494 | 164 | 204 | 6,126 |
| CL | NYMEX | 2,684 | 164 | 185 | 2,335 |
| ZN | CBOT | 2,976 | 0 | 0 | 2,976 |

These are **root-symbol series**, not verified expiry-specific history. Root identity is explicit in every normalized example. Neither metadata nor inspected rows identify the actual futures expiry behind each root. Do not relabel this data as a specific full contract or infer historical roll mapping from today's front month.

The live source resolves a root into `frontMonth.tradingSymbol` in `MarketDataManager.getInstrumentUpdates`, keeps that full symbol in the market-update instance, and publishes existing `lastTrade` events using `baseSymbol`. New profile transport must retain both identities. Joining an expiry-specific live stream to root history requires a declared, verified mapping/roll policy; until then the series are distinct.

### Time units and minute boundaries

All **12,572 captured profile rows** have `datetime` in epoch **seconds**, aligned to a minute. Cache-key bounds and document `startIndex`/`finishIndex` are epoch **milliseconds**.

In 20 of the 21 sampled batches, the first observed marker is `startIndex + 60,000 ms`; the March 9 CL overnight batch begins two minutes later than that. Most full ES batches contain 391 rows for the 390-minute 09:30–16:00 window, with the final marker at 16:01. Matching candle records match OHLCV for **12,540 of 12,556 same-marker comparisons**, with no OHLCV matches at marker ± one minute.

Working interpretation supported by these stored records:

```text
raw marker = minute end
minuteEndMs = raw datetime * 1000
minuteStartMs = minuteEndMs - 60,000
normalized interval = [minuteStartMs, minuteEndMs)
```

The sample is consistent with replay including the bucket whose start equals the requested finish. It is not an independent proof of every Rithmic endpoint's inclusion rules. The adapter must explicitly filter normalized intervals against its requested half-open range and must not rely on upstream exclusion of the finish bucket.

Concrete observed overlap: ES overnight ending at 09:30 includes marker 09:31; RTH starting at 09:30 includes that same marker. Across captured neighboring batches, **6 minute rows repeat, with identical price distributions**. Deduplicate; never sum these cumulative copies.

`HistoryPlant.onResponseVolumeProfileMinuteBars` stores `message.marker` unchanged. `getDayMinuteVolume` multiplies `bar.datetime` by 1000 **in place** before returning. The standalone `example-data-profile.json` has milliseconds. Therefore units are path-dependent: declare the source adapter's unit, preserve the raw marker, and convert exactly once. The audit's magnitude-based unit detector is for inspecting modern fixtures, not a production unit protocol.

### Arrays, side semantics, and totals

Across the 21 sampled batches:

| Check | Result |
| --- | ---: |
| Stored minute rows | 12,572 |
| Stored price-level entries | 159,815 |
| Minutes with unsorted prices | 11,837 |
| Duplicate prices within a minute | 0 |
| Duplicate minutes within a document | 0 |
| Malformed/misaligned volume arrays | 0 |
| Off-grid prices against the audit tick sizes | 0 |
| Minutes with nonzero unclassified volume | 3,815 |
| Explicit zero-volume minutes | 0 |
| Minute total/side sum mismatches | 0 |

Aggregate totals over captured rows, **before cross-document deduplication**:

```text
bid          6,688,932
ask          6,672,770
unclassified   105,969
total       13,467,671
```

Required invariant per minute:

```text
sum(profileBidVolume) = bidVolume
sum(profileAskVolume) = askVolume
sum(profileBidVolume + profileAskVolume + profileNoAggressorVolume) = volume
```

`profileNoAggressorVolume` is real executed volume. CL frequently has a substantial contribution. Do not drop it or assign it to bid/ask. The current compiler accumulates it separately but computes some `totalVolume` values from bid + ask only; those totals cannot be reused unchanged for this indicator.

The live protobuf defines aggressor `BUY = 1`, `SELL = 2`. Existing live handling maps BUY to ask volume and SELL to bid volume. This establishes the application's executed-side convention: ask means buyer-initiated execution and bid means seller-initiated execution. These fields are not resting quote depth. Historical side arrays are passed through without swapping. Direct live-versus-completed-history reconciliation remains a later validation requirement.

No optional volume array was absent in this sample. Consequently, **absence is not proven to mean zero**. Reject/quarantine missing or misaligned arrays for the initial adapter; permit explicit zero-filling only for a source version whose omission semantics have been verified. Empty arrays of matching length zero may represent an explicit empty distribution, but confirmed empty coverage needs separate source-completion evidence.

Normalize prices by exact grid, merge duplicate tick indexes if future inputs contain them, and sort once. CL contains values such as `99.46000000000001`, requiring a defined tolerance rather than exact floating-point modulo comparison.

### Numeric handling and exact tick sizes

The response protobuf uses uint64 for scalar totals/trade counts, int32 for per-price volumes, and double for prices. Fixtures contain scalar totals serialized as `{low, high, unsigned}`. Decode both words:

```text
unsignedValue = (BigInt(high >>> 0) << 32n) + BigInt(low >>> 0)
```

Validate signedness and nonnegative safe-integer range before converting to Number. A negative signed 32-bit `low` does not itself mean a negative uint64. Example: `{low:-1, high:1, unsigned:true}` equals 8,589,934,591. Values beyond `Number.MAX_SAFE_INTEGER` must fail explicitly or use an end-to-end bigint contract. Validate accumulated totals as well as individual inputs. Never extract `.low` alone.

| Instrument | Audit grid | Evidence / limitation |
| --- | --- | --- |
| ES | 1/4 = 0.25 | Frontend/backend agree; every sampled price aligns. |
| CL | 1/100 = 0.01 | Frontend/backend agree; sampled floating-point artifacts align within 1e-6 ticks. |
| ZN | 1/64 = 0.015625 | Backend helper uses this exact value; sampled prices align. Frontend uses rounded 0.0156. |

This verifies fixture compatibility, not every supported instrument's exchange specification. The frontend table contains other rounded/zero entries. The backend `getTicks` also returns 0.01 for GC whereas the frontend returns 0.1. Production instrument discovery must supply validated exact metadata; no fallback to the ES tick or an arbitrary 0.01 for unknown instruments. No shared tick table was modified in Phase 0.

### Session labels, timezone, and coverage

Observed ES and CL storage uses the application's common analytical windows: RTH 09:30–16:00 New York, overnight starting 18:00 and ending 09:30. This does **not** establish exchange-specific regular sessions for every instrument.

Captured March 6, 2026 records have 09:30 at UTC−05:00. March 8/9 overnight records use 18:00 at UTC−04:00. Existing moment-timezone helpers use `America/New_York`. Retain UTC epoch boundaries and the named timezone; do not use a fixed UTC offset or construct all sessions by adding 24 hours.

`RithmicData.getSessionLabel` only checks the start hour (`>=17` or `<9` is OVN). It is a descriptive label. Existing open/close helpers use 09:30/16:00 and weekday/time rules; this inspection did not establish a complete instrument-aware holiday, early-close, or maintenance calendar. Visible-range queries should use actual intervals; session metadata is not proof of market availability.

Two captured legacy batches demonstrate why requested bounds are not coverage:

- ES request March 8 18:00–March 9 09:30 contains only **143 rows**, ending approximately 13 hours before its requested finish.
- CL for the same requested interval contains only **153 rows**.

No persisted completion or finality field explains these truncations. They cannot be treated as completed sessions, even though their requested finish is now in the past.

The CL overnight batch starting October 19 contains **9 absent minute slots** between its first and last row. The March 9 CL overnight batch also lacks the first two expected minute rows. These could reflect no executions or missing data; the saved representation does not distinguish them. No explicit zero-volume minutes were observed. Represent those slots as **unconfirmed**, not known zero.

The sampled live/currently forming minute was unavailable: the latest saved sessions were already closed at capture time. Active-minute completeness and late correction behavior were not claimed as verified.

### Cache path and response behavior

`RithmicData.getData(cacheKey)` performs exact-key lookup and returns the stored array. `HistoryPlant.addCacheDataToReqResolve` puts that array into the HTTP/promise response store, then invokes its completion handler. Cache hits retain the stored row shape and marker unit; fresh decoded responses also preserve their marker. `getDayMinuteVolume` separately converts its returned rows and can concatenate a second request starting at the previous last marker.

Important constraints for subsequent phases:

- Overlapping request windows need identity-based replacement, not concatenation plus summation.
- Arbitrary viewport cache keys will not find saved session documents unless the bounds match or an overlap lookup is added.
- Session labels are optional and must not be required for typed range lookup. The sampled typed metadata supports that lookup; the Phase 1 benchmark checks the complete saved ES set for missing typed records or invalid bounds.
- `getData` can delete empty documents, and the public history route can trigger replay/cache writes. The audit deliberately used the native MongoDB driver and did not call either path.
- Offline/upstream-not-ready branches can return `[]`; an empty array by itself is not confirmed successful empty coverage.
- Cache shape was traced in source, not exercised through a fresh Rithmic replay or an HTTP request. No live server was started.

Matching candles are corroborating evidence, not the authority for profile volume. Some boundary rows have differing OHLCV between stored candle/profile batches, and a few other mismatches occur. The per-document audit records examples. Within every sampled profile row, price-level volumes still conserve its own reported total. Do not force profile totals to match stale/differently captured candles by inventing allocations.

## Proposed normalized historical contract, version 1

Use the following internal record shape when implementing Phase 1/2:

```text
schemaVersion: 1
series:
  kind: "root" | "contract"
  symbol: nonempty source symbol
  exchange: nonempty exchange
  contract: full expiry symbol when verified, otherwise null
tickSize: { numerator: positive integer, denominator: positive integer }
minuteStartMs: integer UTC epoch milliseconds aligned to a minute
minuteEndMs: minuteStartMs + 60000
tickIndexes[]: sorted distinct safe integers
bidVolumes[]: nonnegative safe integers
askVolumes[]: nonnegative safe integers
unclassifiedVolumes[]: nonnegative safe integers
totalVolume: sum of all three components
source:
  kind: historical-cache | historical-replay | live-snapshot
  cacheKey / request identity / raw marker metadata as applicable
completeness: unknown | partial | complete
revision: null for unversioned history, otherwise a comparable source revision
```

Minute identity is `(series.kind, series.symbol, series.exchange, series.contract, minuteStartMs)`. Exact tick-size metadata belongs to the series definition and must agree across records; a mismatch is an error, not another silently merged histogram. A root and its candidate front-month contract are different series until mapping is established.

Use rational tick size to describe the intended grid. Convert price to tick index with rounding and a documented tolerance (the audit uses 1e-6 ticks); reject a genuinely off-grid price. Preserve source markers for diagnosis and copy raw records before normalization.

Identical overlapping minutes are idempotent. Conflicting unversioned records require an explicit authority decision and remain flagged; array arrival order is not a correction revision. Versioned history/live ownership is specified below. Preserve whole-minute distributions; never add cumulative copies.

The time query contract is half-open `[startMs,endMs)`. The initial profile includes whole minute buckets intersecting that interval, as in the plan. Normalize source request results first; do not treat a replay's extra finish bucket as requested coverage. Distinguish storage-session membership from a viewport's deliberate partial-minute inclusion policy.

### Coverage envelope

```text
series
requested: [startMs, endMs)
returnedMinuteStarts[] or equivalent present-interval representation
verifiedCoverage[]: half-open intervals with successful completion provenance
unconfirmedIntervals[]
failures[]
sourceCompleted: true | false | unknown
asOfMs
```

The existence of a requested cache key, its finish timestamp, or a contiguous run of returned minutes does not prove `sourceCompleted`. Legacy cached input defaults to unknown completion. An omitted row becomes known zero only when source completion and that source's zero-row omission semantics are both established. No volume is fabricated for gaps.

## Proposed live contract and remaining source gates

No dedicated minute-profile socket publisher was found. Existing `lastTrade` sends one aggregate volume and last price without enough at-price detail to reconstruct a profile.

Phase 5 should implement a dedicated **whole-minute replacement snapshot** using the same minute data fields plus:

```text
messageType: "snapshot"
streamEpoch: server-stream generation identifier
revision: monotonic within (epoch, series, minute)
isFinal: normal minute closure, still correctable later
asOfMs: source/snapshot timestamp
```

Repeated `(epoch, minute, revision)` is idempotent; newer snapshots replace the prior minute. An epoch change requires resynchronization. Historical loads must not overwrite a live-owned active minute with an older partial copy. Root/contract mapping must be verified before overlap reconciliation. Actual event names and throttle cadence remain Phase 5 decisions.

`LastTrade` exposes presence bits, `is_snapshot`, source seconds and subsecond fields. Current handling skips snapshots, maps BUY/SELL sides, and throws on other aggressor values in one branch. A new accumulator must deliberately retain unclassified trades. Order IDs are not established unique trade IDs; do not deduplicate executions by order ID alone.

Remaining verification before claiming accurate live operation:

1. Verify provider end-marker/request inclusion semantics using a controlled replay or authoritative protocol documentation; saved-record evidence supports but does not independently prove them.
2. Establish root-series roll/contract mapping and authoritative exact instrument metadata. Root history can be developed as root history while this remains explicit.
3. Verify replay completion/error codes and omission semantics so coverage can be promoted from unknown to complete.
4. Exercise current-minute history, snapshots, reconnect, late prints/corrections, timestamp fallback, presence bits, and trade deduplication against actual live traffic.
5. Establish an instrument/session calendar for session-specific behavior; test holidays, shortened sessions, maintenance breaks, and both DST transitions before claiming calendar completeness.

These limits are recorded findings, not features implemented in this phase. Do not conceal them behind a default contract, a zero-volume fill, or an assumed completed session.

## Performance fixtures for Phase 2

Workload membership is listed by cache key in `source-audit.json`; counts include raw duplicate boundary rows, which normalization must remove.

| Workload | Stored sessions | Minute rows | Price-level entries |
| --- | ---: | ---: | ---: |
| One ES RTH session | 1 | 391 | 5,216 |
| Several recent ES sessions, RTH + OVN | 4 | 2,644 | 23,395 |
| Larger recent ES window, RTH + OVN | 10 | 6,610 | 59,777 |

The fixture also includes CL neutral volume/sparse minutes, older truncated caches, pre/post spring-DST boundaries, and fractional-grid ZN prices. This is an initial representative sample, not worst-case capacity proof. Benchmark normalization, index build, query, geometry, and memory in their scheduled phases; no performance claims were inferred from JSON size.

## Phase boundary

Completed: actual database inspection, checked source fixtures, numeric edge-case checks, source-quality report, normalized example records, and historical/live contract decisions with explicit verification limits.

**Stopped here. Phase 1 historical delivery/session caching, production normalization, indexing, binning, rendering, and socket changes have not begun.**
