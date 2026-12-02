# Volume profile pan/zoom performance

Follow-up to Phase 4, October 21, 2026. The temporary runtime instrumentation was removed when implementing Phase 5; the scheduling behavior remains. See [live minute integration](PHASE_5_LIVE_MINUTES.md).

## Scheduling change

Previously the chart callback queued an animation frame on every chart draw. The bin and paint keys already avoided many queries and geometry rebuilds, but continuous viewport movement could still trigger work every frame. Unchanged crosshair draws also ran the controller update and its checks.

The controller now compares a small viewport signature before scheduling work: enclosing minute interval, price domain, plot size, price scale range, and history/settings versions. Identical notifications do not queue a frame and do not restart a pending settle timer. No raw minute data participates in this signature.

The default is a **150 ms trailing debounce** after the last meaningful viewport change. During continuous pan/zoom, the previous histogram stays on screen. After movement settles, the calculation reads the latest viewport and redraws it once. Intermediate viewport calculations and history requests are skipped. The history loader still has its own 100 ms network debounce after this step; cache hits do not wait for a network round trip.

The indicator settings contain **Pan / zoom settle delay (ms; 0 = every frame)**. Set this to 1000 to wait one second after movement stops, or 0 for frame-coalesced updates. Values are saved with the indicator's existing settings and clamped to 0–1000 ms. Initial activation, settings application, and recovery of destroyed resize graphics update immediately on the next animation frame. Ordinary asynchronous history notifications use the debounce as well, so they cannot force repeated work during a drag. Synchronous loader notifications are consumed in the current update. Phase 5 live snapshots use their server-limited cadence when the viewport is stationary and do not postpone a pending pan/zoom settle deadline; off-screen minute changes do not schedule drawing.

Cleanup cancels both the settle timer and pending animation frame, aborts the owned loader, and releases chart resources. There is no periodic profiling timer or logging loop.

## Archived browser measurements

The user measured ES for 226,656.6 ms: 386 notifications, 298 unchanged skips, 88 deferrals, 19 controller updates, and 15 profile calculations. Total synchronous controller time was 22.7 ms with a 4.3 ms maximum; calculation time totaled 9.1 ms with a 1.5 ms maximum. History synchronization totaled 4.2 ms and graphics preparation 2.6 ms. Controller time includes these stages and must not be added to them.

These measurements exclude Pixi's later GPU rendering, other chart work, network/timer waits, and scheduler signature checks. They do not establish a total application CPU percentage. The temporary runtime measurements and `getVolumeProfilePerformance` console helper have now been removed at the user's request. The configurable settle delay and unchanged-viewport checks remain active.

## Verification and benchmark

The scheduler test drives 100 changes in both time and price, 16 ms apart, through the actual controller. None runs an intermediate update. After the 150 ms settle interval, exactly one calculation and geometry rebuild occur for the final viewport. Crosshair-only notifications do not postpone it, and cleanup cancels pending work. Renderer tests use Pixi doubles; this verifies work suppression and correctness, not GPU rendering speed. The scheduler test now checks update/render spies without production instrumentation. Additional tests verify saved delay validation and the settings UI.

The existing offline index benchmark was rerun; raw output is [pan-performance-benchmark.json](./pan-performance-benchmark.json). Reproduce with:

```sh
node --expose-gc scripts/benchmark-volume-profile-index.cjs > /tmp/volume-profile-index-performance.json
```

At the production 32-minute block size, the synthetic 14-calendar-day ES capacity case (13,200 minutes) built its index in 74.665 ms in this run. Its incremental window pan plus 100 indexed price-range queries had a 0.089 ms P95. Captured ES (8,063 sparse saved minutes) built in 49.816 ms, with 0.151 ms incremental pan/query P95. These use captured source distributions, but the 14-day replay is synthetic. This is Node/V8 on the development host, excludes rendering and network, and is not a measurement on the user's machine. Build is a single sample and query timings have JIT/warm-up effects; full benchmark limitations are included in the JSON.

This scheduling follow-up originally required only frontend changes. Phase 5 subsequently added the live backend and removed runtime diagnostics.
