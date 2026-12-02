import VolumeProfileLive from './VolumeProfileLive';
import VolumeProfileStore from './VolumeProfileStore';
const M = 60000;
const series = { kind: 'root', symbol: 'ES', exchange: 'CME', contract: null };
const tickSize = { numerator: 1, denominator: 4 };
const raw = (time, amount) => ({ minuteStartMs: time, minuteEndMs: time + M,
    profilePrice: [6000.25], profileBidVolume: [amount], profileAskVolume: [1], profileNoAggressorVolume: [0] });
function harness(initialNow = 1000 * M) {
    const handlers = new Map();
    const release = jest.fn();
    const socket = { connected: true, on: (name, fn) => handlers.set(name, fn),
        off: jest.fn((name, fn) => { if (handlers.get(name) === fn) handlers.delete(name); }),
        subscribe: jest.fn(() => release), emit: jest.fn() };
    const store = new VolumeProfileStore({ series, tickSize });
    const changed = jest.fn();
    let now = initialNow;
    const live = new VolumeProfileLive({ socket, series, contract: 'ESZ6', store, onChange: changed, now: () => now });
    const send = (data, epoch = 'one', extras = {}) => handlers.get('volumeProfileMinute')?.({ schemaVersion: 1,
        streamEpoch: epoch, symbol: 'ES', contract: 'ESZ6', exchange: 'CME', ...data, ...extras });
    const state = (state, epoch = 'one', extras = {}) => handlers.get('volumeProfileState')?.({ schemaVersion: 1,
        streamEpoch: epoch, symbol: 'ES', contract: 'ESZ6', exchange: 'CME', state, ...extras });
    return { live, socket, store, send, state, handlers, release, changed, setNow: n => { now = n; } };
}
function batch(amount) { return { cacheKey: 'rth', startMs: 990 * M, endMs: 1010 * M, minutes: [raw(999 * M, amount)] }; }

it('bootstraps the unsaved session and recovers it again after a source epoch reset', () => {
    const h = harness(3000 * M + 12345);
    try {
        expect(h.socket.emit).toHaveBeenLastCalledWith('volumeProfile:sync', expect.objectContaining({ startMs: 1560 * M }));
        // A minute ten hours old is absent from saved history and the four-hour server tail.
        h.send({ ...raw(2400 * M, 17), revision: 1, authoritative: true, requestId: h.live.requestId });
        h.state('synced', 'one', { requestId: h.live.requestId, completedThroughMs: 3000 * M });
        expect(h.store.index.total).toBe(18);
        h.handlers.get('disconnect')();
        h.setNow(3010 * M); h.handlers.get('connect')();
        expect(h.socket.emit).toHaveBeenLastCalledWith('volumeProfile:sync', expect.objectContaining({ startMs: 2998 * M }));
        h.state('needsSync', 'two');
        expect(h.store.index.total).toBe(0);
        expect(h.socket.emit).toHaveBeenLastCalledWith('volumeProfile:sync', expect.objectContaining({ startMs: 1570 * M }));
        h.send({ ...raw(2400 * M, 19), revision: 1, authoritative: true, requestId: h.live.requestId }, 'two');
        expect(h.store.index.total).toBe(20);
    } finally { h.live.dispose(); h.store.dispose(); }
});

it('replaces cumulative snapshots, ignores duplicate/older/wrong-contract data, and protects against late history', () => {
    const h = harness();
    h.store.setBatches([batch(100)]);
    h.send({ ...raw(999 * M, 3), revision: 1 });
    h.send({ ...raw(999 * M, 5), revision: 2 });
    const generation = h.store.index.generation;
    h.send({ ...raw(999 * M, 99), revision: 2 });
    h.send({ ...raw(999 * M, 99), revision: 1 });
    h.send({ ...raw(999 * M, 99), revision: 3 }, 'one', { contract: 'ESH7' });
    expect(h.store.index.generation).toBe(generation);
    h.store.setBatches([batch(200)]);
    expect(h.store.index.total).toBe(6);
    h.send({ ...raw(999 * M, 8), revision: 4, authoritative: true, isFinal: true });
    h.send({ ...raw(999 * M, 99), revision: 5 });
    expect(h.store.index.total).toBe(9);
    h.send({ ...raw(999 * M, 9), revision: 6, authoritative: true, isFinal: true });
    expect(h.store.index.total).toBe(10);
    h.store.index.flush();
    expect(h.store.stats().minutes).toBe(1);
    h.live.dispose(); h.store.dispose();
});

it('resets revisions on source epoch changes, rejects delayed old epochs, and restores history', () => {
    const h = harness(); h.store.setBatches([batch(100)]);
    h.send({ ...raw(999 * M, 3), revision: 80 });
    h.state('needsSync', 'two');
    expect(h.store.index.total).toBe(101);
    h.send({ ...raw(999 * M, 4), revision: 1 }, 'two');
    h.send({ ...raw(999 * M, 99), revision: 99 }, 'one');
    expect(h.store.index.total).toBe(5);
    h.live.dispose(); h.store.dispose();
});

it('reconnects from the completed watermark, retains disconnected data, and cleans up listeners/retries', () => {
    jest.useFakeTimers();
    const h = harness();
    try {
        h.send({ ...raw(999 * M, 3), revision: 1 });
        h.state('synced', 'one', { requestId: h.live.requestId, completedThroughMs: 1000 * M });
        h.handlers.get('disconnect')();
        expect(h.live.state).toBe('disconnected'); expect(h.store.index.total).toBe(4);
        h.setNow(1010 * M); h.handlers.get('connect')();
        expect(h.socket.emit).toHaveBeenLastCalledWith('volumeProfile:sync', expect.objectContaining({ startMs: 998 * M }));
        h.state('error'); const calls = h.socket.emit.mock.calls.length;
        jest.advanceTimersByTime(30000);
        expect(h.socket.emit).toHaveBeenCalledTimes(calls + 1);
        h.state('error'); h.live.dispose(); h.live.dispose();
        jest.advanceTimersByTime(30000);
        expect(h.socket.emit).toHaveBeenCalledTimes(calls + 1);
        expect(h.release).toHaveBeenCalledTimes(1);
        expect(h.handlers.size).toBe(0);
    } finally { h.live.dispose(); h.store.dispose(); jest.useRealTimers(); }
});

it('batches affected index blocks until scheduled work and refuses to claim synchronization for invalid snapshots', () => {
    const h = harness();
    const before = h.store.stats().blockBuilds;
    for (let i = 0; i < 120; i++) h.send({ ...raw((880 + i) * M, 1), revision: i + 1, authoritative: true });
    expect(h.store.stats().blockBuilds).toBe(before);
    h.store.index.flush();
    expect(h.store.stats().blockBuilds - before).toBeLessThanOrEqual(5);
    expect(h.store.index.total).toBe(240);
    h.send({ ...raw(999 * M, 1), profilePrice: [6000.26], revision: 999, authoritative: true });
    h.state('synced', 'one', { requestId: h.live.requestId, completedThroughMs: 1000 * M });
    expect(h.live.state).toBe('error');
    h.live.dispose(); h.store.dispose();
});

it('prunes the 14-day overlay without leaving deleted minutes in the index', () => {
    const store = new VolumeProfileStore({ series, tickSize });
    store.setLiveMinute('ESZ6', raw(0, 2)); store.index.flush();
    const newest = 14 * 86400000 + M;
    store.setLiveMinute('ESZ6', raw(newest, 3)); store.index.flush();
    expect(store.index.total).toBe(4);
    expect(store.liveMinutes.size).toBe(1);
    expect(store.setLiveMinute('ESZ6', raw(0, 99))).toBe(false);
    expect(store.index.total).toBe(4);
    store.dispose();
});
