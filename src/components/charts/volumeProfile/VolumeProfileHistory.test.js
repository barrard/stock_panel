import Cache from './VolumeProfileHistoryCache';
import Loader from './VolumeProfileHistoryLoader';
import { DAY_MS, MINUTE_MS as M, seriesKey } from './historyIntervals';

const ES = { kind: 'root', symbol: 'ES', exchange: 'CME', contract: null };
const CL = { kind: 'root', symbol: 'CL', exchange: 'NYMEX', contract: null };
const start = 1792503000000;
const minute = (t, bid = 2) => ({ minuteStartMs: t, minuteEndMs: t + M, datetime: t + M,
    profilePrice: [10], profileBidVolume: [bid], profileAskVolume: [3], profileNoAggressorVolume: [1], completeness: 'unknown' });
const batch = (s = start, e = start + 4 * M, minutes = [minute(start), minute(start + M), minute(start + 2 * M), minute(start + 3 * M)]) =>
    ({ cacheKey: `batch-${s}-${e}`, startMs: s, endMs: e, minutes });
const payload = (request, batches = [batch()]) => ({ schemaVersion: 1, series: request.symbol === 'CL' ? CL : ES,
    requested: [request.startMs, request.endMs], markerUnit: 'milliseconds', markerMeaning: 'end', batches,
    asOfMs: start + 100 * DAY_MS, issues: [], coverage: { queryComplete: true } });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

test('full batch reuse: overlapping in-flight loads share one request and loaded pans do not fetch', async () => {
    const d = deferred();
    const fetchHistory = jest.fn(req => d.promise.then(() => payload(req)));
    const cache = new Cache({ fetchHistory });
    const a = cache.ensure(ES, start, start + 2 * M);
    const b = cache.ensure(ES, start + M, start + 2 * M);
    await flush();
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    d.resolve(); await Promise.all([a, b]);
    await cache.ensure(ES, start + 2 * M, start + 4 * M);
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    expect(cache.read(ES, start, start + 4 * M).minutes).toHaveLength(4);
    cache.dispose();
});

test('sparse and empty results retain unknown coverage, avoid retry storms, and expire', async () => {
    let now = 100;
    const fetchHistory = jest.fn(req => Promise.resolve(payload(req, [])));
    const cache = new Cache({ fetchHistory, now: () => now, partialTtlMs: 50 });
    await cache.ensure(ES, start, start + M);
    const snapshot = cache.read(ES, start, start + M);
    expect(snapshot.coverage).toMatchObject({ queryComplete: true, sourceCompleted: 'unknown',
        verifiedCoverage: [], unconfirmedIntervals: [[start, start + M]] });
    await cache.ensure(ES, start, start + M);
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    now += 51;
    await cache.ensure(ES, start, start + M);
    expect(fetchHistory).toHaveBeenCalledTimes(2);
    cache.dispose();
});

test('deduplicates overlapping batches once; conflicting source minutes remain visible as issues', async () => {
    let conflicting = false;
    const fetchHistory = req => Promise.resolve(payload(req, [batch(), batch(start - M, start + M, [minute(start, conflicting ? 9 : 2)])]));
    const cache = new Cache({ fetchHistory });
    await cache.ensure(ES, start, start + M);
    expect(cache.read(ES, start, start + M).minutes).toHaveLength(1);
    cache.dispose();
    conflicting = true;
    const other = new Cache({ fetchHistory });
    await other.ensure(ES, start, start + M);
    const read = other.read(ES, start, start + M);
    expect(read.minutes).toHaveLength(0);
    expect(read.issues).toContainEqual({ minuteStartMs: start, reason: 'conflicting-unversioned-minutes' });
    other.dispose();
});

test('bounded LRU retains pinned viewport and evicted data can be fetched again', async () => {
    const fetchHistory = jest.fn(req => Promise.resolve(payload(req, [batch(req.startMs, req.endMs, [minute(req.startMs)])])));
    const cache = new Cache({ fetchHistory, maxBatches: 1 });
    await cache.ensure(ES, start, start + M);
    cache.pin('chart', ES, start, start + M);
    await cache.ensure(ES, start + DAY_MS, start + DAY_MS + M);
    expect(cache.batches.size).toBe(1);
    expect(cache.read(ES, start, start + M).minutes).toHaveLength(1);
    cache.unpin('chart');
    await cache.ensure(ES, start + DAY_MS, start + DAY_MS + M);
    expect(fetchHistory).toHaveBeenCalledTimes(3);
    expect(cache.read(ES, start + DAY_MS, start + DAY_MS + M).minutes).toHaveLength(1);
    await cache.ensure(ES, start, start + M);
    expect(fetchHistory).toHaveBeenCalledTimes(4);
    cache.dispose();
});

test('pins beyond a hard memory budget fail explicitly rather than dropping visible data', async () => {
    const cache = new Cache({ fetchHistory: req => Promise.resolve(payload(req)), maxMinutes: 2 });
    cache.pin('chart', ES, start, start + 4 * M);
    await expect(cache.ensure(ES, start, start + 4 * M)).rejects.toThrow(/cache budget/);
    expect(cache.batches.size).toBe(0);
    cache.dispose();
});

test('LRU uses access order even when the clock has not advanced', async () => {
    const cache = new Cache({ now: () => 1, maxBatches: 2,
        fetchHistory: req => Promise.resolve(payload(req, [batch(req.startMs, req.endMs, [minute(req.startMs)])])) });
    await cache.ensure(ES, start, start + M);
    await cache.ensure(ES, start + DAY_MS, start + DAY_MS + M);
    cache.read(ES, start, start + M);
    await cache.ensure(ES, start + 2 * DAY_MS, start + 2 * DAY_MS + M);
    expect(cache.read(ES, start, start + M).minutes).toHaveLength(1);
    expect(cache.read(ES, start + DAY_MS, start + DAY_MS + M).minutes).toHaveLength(0);
    cache.dispose();
});

test('requests are bounded in size/concurrency and errors propagate', async () => {
    const requests = [];
    const cache = new Cache({ maxConcurrent: 2, fetchHistory: req => {
        const d = deferred(); requests.push({ req, ...d }); return d.promise;
    } });
    const pending = cache.ensure(ES, start, start + 3 * DAY_MS);
    await flush();
    expect(requests).toHaveLength(2);
    requests[0].resolve(payload(requests[0].req, [])); await flush();
    expect(requests).toHaveLength(3);
    for (const r of requests) expect(r.req.endMs - r.req.startMs).toBeLessThanOrEqual(DAY_MS);
    requests[1].resolve(payload(requests[1].req, []));
    requests[2].reject(new Error('database unavailable'));
    await expect(pending).rejects.toThrow('database unavailable');
    cache.dispose();
});

test('response unit/identity validation rejects malformed transport and never cross-contaminates symbols', async () => {
    const cache = new Cache({ fetchHistory: req => Promise.resolve({ ...payload(req), markerUnit: 'seconds' }) });
    await expect(cache.ensure(ES, start, start + M)).rejects.toThrow('Invalid volume profile history response');
    expect(cache.read(CL, start, start + M).minutes).toHaveLength(0);
    expect(() => seriesKey({ ...ES, kind: 'contract', contract: 'ESZ6' })).toThrow(/root series/);
    cache.dispose();
});

describe('viewport lifecycle', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    test('debounces pans, suppresses stale symbol responses, and aborts on owned-cache teardown', async () => {
        const requests = [];
        const cache = new Cache({ fetchHistory: req => { const d = deferred(); requests.push({ req, ...d }); return d.promise; } });
        const onChange = jest.fn();
        const loader = new Loader({ cache, onChange, debounceMs: 10, prefetchMs: 0, ownsCache: true });
        loader.setViewport(ES, start, start + M);
        loader.setViewport(ES, start + M, start + 2 * M);
        jest.advanceTimersByTime(10); await flush();
        expect(requests).toHaveLength(1);
        loader.setViewport(CL, start, start + M);
        expect(requests[0].req.signal.aborted).toBe(true);
        jest.advanceTimersByTime(10); await flush();
        expect(requests).toHaveLength(2);
        requests[0].resolve(payload(requests[0].req)); await flush();
        expect(onChange.mock.calls.at(-1)[0].series.symbol).toBe('CL');
        expect(onChange.mock.calls.at(-1)[0].minutes).toHaveLength(0);
        const calls = onChange.mock.calls.length;
        loader.dispose();
        expect(requests[1].req.signal.aborted).toBe(true);
        requests[1].resolve(payload(requests[1].req)); await flush();
        expect(onChange).toHaveBeenCalledTimes(calls);
        expect(cache.batches.size).toBe(0);
    });

    test('prefetches adjacent coverage only near a loaded batch edge', async () => {
        const fetchHistory = jest.fn(req => Promise.resolve(payload(req, req.startMs === start ? [batch()] : [])));
        const cache = new Cache({ fetchHistory });
        const onChange = jest.fn();
        const loader = new Loader({ cache, onChange, debounceMs: 10, prefetchMs: M, boundaryMs: 0 });
        loader.setViewport(ES, start, start + 4 * M);
        jest.advanceTimersByTime(10); await flush();
        expect(fetchHistory.mock.calls.map(([r]) => [r.startMs, r.endMs])).toEqual([
            [start, start + 4 * M], [start - M, start], [start + 4 * M, start + 5 * M],
        ]);
        await flush();
        // Successful prefetch completion is published so the chart can sync new retained batches.
        expect(onChange.mock.calls.filter(([snapshot]) => !snapshot.loading)).toHaveLength(3);
        loader.dispose(); cache.dispose();
    });

    test('clearing an oversized/empty viewport cancels owned work and suppresses late publication', async () => {
        const d = deferred();
        let request;
        const cache = new Cache({ fetchHistory: req => { request = req; return d.promise; } });
        const onChange = jest.fn();
        const loader = new Loader({ cache, onChange, debounceMs: 1, prefetchMs: 0, ownsCache: true });
        loader.setViewport(ES, start, start + M);
        jest.advanceTimersByTime(1); await flush();
        const count = onChange.mock.calls.length;
        loader.clearViewport();
        expect(request.signal.aborted).toBe(true);
        expect(cache.pins.size).toBe(0);
        d.resolve(payload(request)); await flush();
        expect(onChange).toHaveBeenCalledTimes(count);
        expect(cache.batches.size).toBe(0);
        loader.dispose();
    });

    test('disposing one shared-cache observer leaves the other observer request intact', async () => {
        const d = deferred();
        let request;
        const cache = new Cache({ fetchHistory: req => { request = req; return d.promise; } });
        const changes = jest.fn();
        const first = new Loader({ cache, onChange: () => {}, debounceMs: 1, prefetchMs: 0 });
        const second = new Loader({ cache, onChange: changes, debounceMs: 1, prefetchMs: 0 });
        first.setViewport(ES, start, start + M); second.setViewport(ES, start, start + M);
        jest.advanceTimersByTime(1); await flush();
        first.dispose();
        expect(request.signal.aborted).toBe(false);
        d.resolve(payload(request)); await flush();
        expect(changes.mock.calls.at(-1)[0]).toMatchObject({ loading: false, minutes: [minute(start)] });
        second.dispose(); cache.dispose();
    });
});
