# Phase 5 — Live minute profiles

Implemented October 21, 2026. Paused before Phase 6. This phase adds backend code in `TD_service_lite`; that process must load the updated code before the channel is available. No server was started or restarted as part of implementation.

## Data flow

1. `MarketDataManager` passes decoded Rithmic template 150 execution messages to `services/VolumeProfileLiveService.js`, before coarser publishers discard their per-price distributions.
2. Only `LAST_TRADE` presence-bit updates with positive integer execution size and an event timestamp count. Subscription snapshots and volume/VWAP-only messages do not count. A buy aggressor contributes to ask-executed volume; a sell aggressor contributes to bid-executed volume; other or absent aggressors contribute to unclassified volume. The adapter checks actual protobuf field presence because an absent optional aggressor inherits the first enum value (BUY); that inherited default is not evidence of a buy execution. Neither cumulative session volume nor the browser's aggregate `lastTrade` event is treated as an execution.
3. Trades update a per-contract/per-minute price map. Source seconds assign the minute, with message seconds as the fallback when source seconds are absent/zero. Clock time does not assign late executions to a different minute.
4. The service retains provisional accumulators even without chart subscribers. A shared 500 ms timer emits changed whole-minute snapshots only to subscribed contract rooms. One array payload is prepared per changed minute/room, shared among its subscribers. There is no per-trade browser emission.
5. The browser replaces that minute's canonical contribution in the existing index. It defers dirty-block reconstruction until the chart's scheduled update, so a burst of replayed minutes builds affected blocks together. It does not rebuild all historical distributions or bins for each message. Changes outside the visible time range do not schedule histogram work. Live notifications respect an already-pending pan/zoom settle deadline; when the viewport is stationary they use the next animation frame at the server-limited cadence, so a 1000 ms viewport delay cannot starve a feed publishing every 500 ms.
6. Completed minutes are replaced by uncached Rithmic minute-volume profiles. This is separate from the saved-history MongoDB endpoint and does not modify the collector or database records.

The live channel uses full contracts, for example ESZ6/CME. It supports ES/CME, CL/NYMEX, and ZN/CBOT, and only contracts already present in the market-data manager. It does not start extra market subscriptions for arbitrary requested contracts. Historical data retains its audited root-series identity. The chart label identifies the combination of root history and the selected live contract; historical records still do not prove full-contract identity.

## Socket contract

The existing reference-counted frontend `Socket.subscribe` owns the channel subscription and replays it on reconnect. Listeners are installed before subscribing.

```js
socket.subscribe('volumeProfile', { symbol: 'ES', exchange: 'CME', contract: 'ESZ6' });
socket.emit('volumeProfile:sync', {
    symbol: 'ES', exchange: 'CME', contract: 'ESZ6',
    startMs, requestId,
});
```

Rooms are `volumeProfile:<exchange>:<contract>`. The channel registry validates the root, exchange and futures contract. Sync requests require membership in the corresponding room.

`volumeProfileMinute` contains:

- `schemaVersion: 1`, `streamEpoch`, `symbol`, `exchange`, `contract`;
- explicit millisecond `minuteStartMs` and `minuteEndMs`;
- monotonic `revision` within the server epoch;
- `profilePrice`, `profileBidVolume`, `profileAskVolume`, `profileNoAggressorVolume` arrays;
- `authoritative`, `isFinal`, `completeness`;
- optional scalar volume fields preserved from the source and validated against the arrays;
- `requestId` on direct synchronization replies, so multiple charts do not consume one another's replay replies.

These are replacements, never deltas. Replaying a revision, receiving an older revision, receiving another contract, or receiving a provisional snapshot after an authoritative completed minute does not add volume. A higher authoritative revision can correct a completed minute.

`volumeProfileState` supplies `needsSync`, `syncing`, `synced`, `reconciled`, `error`, or `unavailable`, with contract/epoch identity. Direct sync states carry the request ID. `synced` means the requested completed-minute replay finished successfully; it is not a guarantee that old MongoDB history or the active partial minute is complete. `reconciled` advances an already-synchronized client's completed-minute recovery watermark without triggering another full sync or claiming recovery from an earlier failed replay.

## Startup, reconnect, and revisions

The first subscription requests the previous 24 hours of completed minutes, ending at the current minute boundary. MongoDB contains completed RTH/OVN chunks, so a seven-minute bootstrap was insufficient: an in-progress overnight session can have many unsaved hours, including minutes older than the server's four-hour retained tail. The 24-hour bootstrap covers that session while saved history loads in parallel. Its current-minute provisional snapshot is sent from the server's retained state; the active minute is not seeded by adding a historical partial snapshot to live increments, because the source supplies no common execution watermark.

Source inspection found live OHLC data and scalar bid/ask volume in `LiveTracker` / `OHLC_Compiler`, but no retained full-session minute-by-price arrays there. `HistoryPlant.onResponseVolumeProfileMinuteBars` receives those arrays; its existing collector caches/resolvers are request accumulators, not a retained live-session store. The dedicated live service already sends retained minute snapshots on subscription and can request missing completed minutes directly from Rithmic. The startup fix changes the client's requested range and reuses that existing backend path; no new endpoint, backend change, or collector write is required. A full bootstrap uses twelve sequential two-hour provider requests for one chart; it does not repeat on pan/zoom. This adds initial provider/network work compared with the former seven-minute range. Sharing full bootstrap results between charts remains a possible optimization, not an implemented cache.

On browser reconnect the room is rejoined and replay starts two minutes before the last confirmed completed-minute watermark. Recovery is capped at the existing 14-day horizon. Requests are split into at most 120-minute chunks, with at most two provider requests globally and serialized provider requests within each contract. Replay streams full-minute snapshots directly to the requesting socket. Per-socket simultaneous replay bookkeeping is bounded.

A market-data plant disconnect rotates the UUID stream epoch and clears provisional server state. Clients clear their old live overlay and completed watermark, restore retained history, reject delayed messages from retired epochs, and repeat the 24-hour bootstrap. Resetting the watermark is necessary because the cleared overlay included the unsaved session; a two-minute recovery would not restore it. Old in-flight provider replies cannot publish under the new epoch. The client buffers incoming live data in its overlay while initial/late history loads; `syncHistory` cannot replace a live-owned minute with an unversioned saved snapshot.

A failed replay leaves an incomplete state and retries after 30 seconds. Repeated background reconciliation errors do not continually postpone that retry. Disconnect cancels the retry timer; reconnect requests recovery. Cleanup releases the reference-counted channel, removes all four listeners, cancels retry/draw timers, and disposes history/index resources.

## Closed-minute reconciliation

The background service requests completed source profiles with a three-second close delay. It checks the most recent two closed minutes approximately every ten seconds while a room has subscribers. This also accepts source corrections in that overlap. A late execution for an already-authoritative retained minute invalidates its source-check position instead of being added to a provider snapshot that may already contain the execution. Catch-up requests handle the retained four-hour window in 120-minute chunks.

The dedicated `HistoryPlant.requestLiveVolumeProfile` path has its own correlation map and a 30-second timeout. It bypasses Redis/MongoDB caches, validates bounds and readiness, rejects provider failures, enforces row/price-level budgets, ignores expired correlations, and releases outstanding requests on history-plant disconnect. Existing collector and saved-history request behavior is preserved.

Unsuccessful provider completions preserve both `rqHandlerRpCode` and `rpCode` arrays, including the provider's explanation, together with the request contract/exchange, exact millisecond bounds, response template ID, and number of received rows. These details travel in the existing sync error message; no periodic performance logging is enabled. Empty/malformed completion statuses remain failures rather than silently becoming empty successful intervals. The previous generic “Rithmic rejected” text did not establish the cause of a failed interval.

Live diagnostic after the user restarted the backend on October 21: an ESZ6/CME 24-hour sync returned 661 completed minutes (October 20 09:58–20:58 UTC), then failed on `[1792533480000, 1792540680000)` (October 20 21:58–23:58 UTC). Template 209 had `rqHandlerRpCode: []`, `rpCode: []`, and zero accumulated rows for that request. No rejection code or explanation was present. The handler classified the missing status as unsuccessful and aborted the remaining chunks. This observation does not establish that the interval has no trades; raw response shape/protocol handling needs investigation before treating it as an empty successful interval. A prior independent latest-30-minute request returned all 30 minutes successfully.

Source markers remain end timestamps. The audited adapter converts seconds to explicit millisecond bounds. An inclusive extra finish minute is filtered at the request's bounds before it can overlap a neighboring chunk. Repeated source minutes fail synchronization rather than being silently added. Identical completed distributions are not rebroadcast by background reconciliation.

## Bounds and practical limits

- Saved-history and visible-range limits remain 14 elapsed days.
- The server retains at most approximately four hours of minute maps and 500,000 price levels per stream, at most 32 active stream entries, and at most 8,192 prices in one provisional minute.
- Browser live overlays use the same 14-day time horizon and the existing index budgets of 30,000 minutes / 500,000 unique minute-price levels. Raw retained history has its existing independent cache budget. Out-of-range overlay eviction restores its history contribution or removes the minute if there is no unambiguous retained owner.
- Revision metadata is bounded with the overlay. Retired epoch bookkeeping is limited to 16 epochs. Histogram settings and the 150 ms pan/zoom delay are preserved.
- The raw trade schema has no unique execution ID, cancellation ID, or provider replay sequence. It is unsafe to deduplicate trades by timestamp/size/order ID, since legitimate executions can match. Provisional accumulation does not claim exact-once trade delivery; authoritative closed-minute replacement is the correction mechanism.
- A process/feed that starts during a minute initially has only the trades observed since startup. The active minute is explicitly provisional until a completed source profile replaces it. No historical partial/live addition is guessed.
- Automatic correction polling covers the two-minute overlap and late executions in the retained window. A provider-only historical correction older than that requires explicit recovery/reload; no indefinite provider correction stream was found.
- A successful replay can contain no-trade intervals. Provider success is required before advancing the completed-minute recovery watermark. Missing saved-session coverage remains separately unverified.
- Provider/network/browser acceptance has not been exercised against a restarted live backend in this implementation session. Actual feed cadence, completion replies, reconnect behavior, and completed profile agreement should be checked during Phase 6. No live credentials were used by the tests and no claim of measured live CPU/network performance is made.

## Verification

Frontend regression command:

```sh
CI=true npm test -- --watchAll=false --runInBand --testPathPattern='volumeProfile'
```

It passes 56 tests across eight suites, including the existing history/index/bin/options/chart tests and the new live adapter tests. The new cases cover initial 24-hour bootstrapping, recovery of unsaved session minutes after a source epoch reset, cumulative replacement, duplicates/out-of-order revisions, wrong-contract rejection, authoritative corrections, delayed-history protection, source epoch changes, stale epochs, disconnected-data retention, completed-watermark recovery, retry cancellation, listener cleanup, deferred block building, invalid-data synchronization state, overlay eviction, and live redraw on a stationary chart. The integration test also verifies that a 1000 ms viewport delay does not starve live data, live arrivals do not postpone an existing pan deadline, and off-screen minute changes do not schedule drawing.

Backend commands, run from `TD_service_lite`:

```sh
node testing/volume-profile-history.test.js
node testing/volume-profile-live.test.js
node testing/volume-profile-live-replay.test.js
```

Nine existing delivery tests and eight new live/replay tests pass. They exercise actual service logic and the plant's request/response methods using in-memory socket/protocol inputs. New backend files and touched integration files pass syntax checks. Scoped frontend ESLint and whitespace checks pass. The production build succeeds with the repository’s existing lint/CSS/dependency warnings.

## Performance diagnostics removed

The temporary `ProfilePerformance` module, runtime counters/timers, console helper, and diagnostics test were removed at the user's request. The pan/zoom scheduling regression now uses test spies. See [the performance follow-up](PAN_PERFORMANCE.md) for the archived measurements and retained scheduling behavior. No new profiling logs were added by the live channel.
