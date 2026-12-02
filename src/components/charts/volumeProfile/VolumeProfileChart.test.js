import { scaleLinear } from 'd3';
import DrawVolumeProfile from '../drawFunctions/DrawVolumeProfile';
import VolumeProfileRenderer from '../drawFunctions/VolumeProfileRenderer';
import { PROFILE_TICK_SIZES, profileViewport } from './profileViewport';
import VolumeProfileHistoryCache from './VolumeProfileHistoryCache';
import VolumeProfileHistoryLoader from './VolumeProfileHistoryLoader';

jest.mock('./createVolumeProfileHistoryLoader', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('pixi.js', () => {
    class Container {
        constructor() { this.children = []; this.position = { set: jest.fn() }; this.destroyed = false; }
        addChild(child) { this.children.push(child); child.parent = this; }
        removeChild(child) { this.children = this.children.filter(c => c !== child); child.parent = null; }
        destroy() { this.destroyed = true; for (const child of this.children) child.destroy(); }
    }
    class Graphics extends Container {
        constructor() { super(); this.rects = []; }
        clear() { this.rects = []; }
        beginFill(color, alpha) { this.fill = [color, alpha]; }
        endFill() {}
        drawRect(...args) { this.rects.push(args); }
    }
    class Text extends Container { constructor(text) { super(); this.text = text; } }
    return { Container, Graphics, Text };
});

const M = 60000;
const series = { kind: 'root', symbol: 'ES', exchange: 'CME', contract: null };
function chart(bars = [{ barStart: 0, barEnd: M }]) {
    return { slicedData: bars, priceScale: scaleLinear().domain([0, 1]).range([200, 0]),
        width: 500, margin: { left: 0, right: 50 }, mainChartContainerHeight: 200,
        addToLayer: jest.fn(), barSizeMs: M, barLabel: 'end',
        barBoundsForBar(bar) { return { barStart: bar.datetime - this.barSizeMs, barEnd: bar.datetime }; } };
}
const raw = (time, amount = 2) => ({ minuteStartMs: time, minuteEndMs: time + M,
    profilePrice: [0.25, 0.5], profileBidVolume: [amount, 0], profileAskVolume: [1, 3], profileNoAggressorVolume: [0, 1] });
function response(start, end, minutes = [raw(start)]) {
    return { schemaVersion: 1, series, markerUnit: 'milliseconds', markerMeaning: 'end', requested: [start, end],
        asOfMs: 1000000000, issues: [], coverage: { queryComplete: true },
        batches: [{ cacheKey: `session-${start}`, startMs: start, endMs: end, minutes }] };
}
function harness(c = chart(), symbol = 'ES', options = { updateDelayMs: 0 }) {
    let nextFrame = 0;
    const frames = new Map();
    const cache = new VolumeProfileHistoryCache({ fetchHistory: jest.fn(async ({ startMs, endMs }) => response(startMs, endMs)) });
    const loaderFactory = ({ onChange }) => new VolumeProfileHistoryLoader({ cache, onChange, ownsCache: true, debounceMs: 0, prefetchMs: 0 });
    const profile = new DrawVolumeProfile(c, { series: { ...series, symbol }, options, createLoader: loaderFactory,
        schedule: callback => { frames.set(++nextFrame, callback); return nextFrame; }, cancel: id => frames.delete(id) });
    const frame = () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(fn => fn()); };
    return { profile, cache, frames, frame, c };
}
const settle = async h => {
    h.frame();
    await new Promise(resolve => setTimeout(resolve, 10));
    h.frame();
};

it('calls browser animation-frame methods with the window receiver when scheduling and cleaning up', () => {
    const request = jest.spyOn(window, 'requestAnimationFrame').mockImplementation(function () {
        if (this !== window) throw new TypeError('Illegal invocation');
        return 42;
    });
    const cancel = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(function () {
        if (this !== window) throw new TypeError('Illegal invocation');
    });
    let profile;
    try {
        profile = new DrawVolumeProfile(chart(), { series: { ...series, symbol: 'UNSUPPORTED' } });
        expect(request).toHaveBeenCalledTimes(1);
        profile.drawVolumeProfile();
        expect(request).toHaveBeenCalledTimes(1);
        profile.cleanup();
        expect(cancel).toHaveBeenCalledWith(42);
    } finally {
        profile?.cleanup();
        request.mockRestore();
        cancel.mockRestore();
    }
});

it('selects actual 30-minute intervals, includes temporary candles, excludes padding, and keeps market gaps', () => {
    const c = chart([{ datetime: 30 * M }, { datetime: 90 * M, isTemporary: true }, { datetime: 120 * M, isFake: true }]);
    c.barSizeMs = 30 * M;
    expect(profileViewport(c).range).toEqual([0, 90 * M]);
    expect(profileViewport(chart([{ datetime: 15 * M, isFake: true }])).message).toContain('No candles');
    expect(profileViewport(chart([{ barStart: 1, barEnd: M + 1 }])).range).toEqual([0, 2 * M]);
    expect(profileViewport(chart([{ barStart: 0, barEnd: 30 * 1440 * M }])).message).toContain('14 days');
    expect(profileViewport(chart([{ barStart: 0, barEnd: 14 * 1440 * M }])).range).toEqual([0, 14 * 1440 * M]);
    expect(PROFILE_TICK_SIZES.ZN).toEqual({ numerator: 1, denominator: 64 });
});

it('coalesces draw notifications, loads history, and reuses indexed rows on appearance/layout changes', async () => {
    const h = harness();
    const { profile: p } = h;
    for (let i = 0; i < 20; i++) p.drawVolumeProfile();
    expect(h.frames.size).toBe(1);
    // Even the initial index is empty until a scheduled update, never built by the chart draw callback.
    expect(p.store.stats().minutes).toBe(0);
    await settle(h);
    expect(p.store.stats().minutes).toBe(1);
    expect(p.rows.reduce((sum, row) => sum + row.total, 0)).toBe(7);
    const rows = p.rows, counts = p.store.stats();
    p.setOptions({ width: 0.5, opacity: 0.4, askColor: '#123456', displayMode: 'bidAsk' }); h.frame();
    expect(p.rows).toBe(rows);
    h.c.width = 600; p.drawVolumeProfile(); h.frame();
    expect(p.rows).toBe(rows);
    expect(p.store.stats().blockBuilds).toBe(counts.blockBuilds);
    expect(p.store.stats().normalizedMinutes).toBe(counts.normalizedMinutes);
    expect(h.cache.fetchHistory).toHaveBeenCalledTimes(1);
    h.c.priceScale.domain([0, 0.5]); p.drawVolumeProfile(); h.frame();
    expect(p.rows).not.toBe(rows);
    expect(h.cache.fetchHistory).toHaveBeenCalledTimes(1);
    expect(p.renderer.label.text).toContain('Completeness unverified');
    p.cleanup();
});

it('maintains one store across candle updates and queries only newly exposed history on pan', async () => {
    const h = harness(); await settle(h);
    const store = h.profile.store;
    h.c.slicedData = [{ barStart: 0, barEnd: M }, { barStart: M, barEnd: 2 * M, isTemporary: true }];
    h.profile.drawVolumeProfile(); await settle(h);
    expect(h.profile.store).toBe(store);
    expect(store.stats().minutes).toBe(2);
    expect(h.cache.fetchHistory.mock.calls[1][0]).toMatchObject({ startMs: M, endMs: 2 * M });
    expect(h.profile.window.stats().smallPans).toBeGreaterThan(0);
    h.profile.cleanup();
});

it('settles 100 viewport changes into one calculation, ignores crosshair noise, and cancels pending work on cleanup', async () => {
    const h = harness(); await settle(h);
    h.profile.setOptions({ updateDelayMs: 150 }); h.frame();
    const update = jest.spyOn(h.profile, 'update');
    const render = jest.spyOn(h.profile.renderer, 'render');
    clearTimeout(h.profile.loader.timer);
    h.profile.loader.timer = null;
    jest.useFakeTimers();
    try {
        for (let i = 0; i < 100; i++) {
            h.c.slicedData = [{ barStart: i * M, barEnd: (i + 1) * M }];
            h.c.priceScale.domain([i / 1000, 1 + i / 1000]);
            h.profile.drawVolumeProfile();
            jest.advanceTimersByTime(16);
            h.frame();
        }
        expect(update).not.toHaveBeenCalled();
        jest.advanceTimersByTime(133);
        // Crosshair-only draw must not postpone the final update.
        h.profile.drawVolumeProfile();
        jest.advanceTimersByTime(1); h.frame();
        expect(update).toHaveBeenCalledTimes(1);
        expect(render).toHaveBeenCalledTimes(1);
        expect(JSON.parse(h.profile.binKey)[2]).toEqual([0.099, 1.099]);
        expect(h.profile.timeKey).toBe(`${99 * M}:${100 * M}`);
        for (let i = 0; i < 100; i++) h.profile.drawVolumeProfile();
        h.frame();
        expect(update).toHaveBeenCalledTimes(1);
        h.c.priceScale.domain([0, 2]); h.profile.drawVolumeProfile();
        h.profile.cleanup();
        jest.advanceTimersByTime(1000); h.frame();
        expect(update).toHaveBeenCalledTimes(1);
    } finally {
        h.profile.cleanup();
        jest.useRealTimers();
    }
});

it('clears stale rows for oversized/empty viewports and restores cached data when returning', async () => {
    const h = harness(); await settle(h);
    h.c.slicedData = [{ barStart: 0, barEnd: 31 * 1440 * M }]; h.profile.drawVolumeProfile(); h.frame();
    expect(h.profile.rows).toEqual([]);
    expect(h.profile.renderer.label.text).toContain('14 days');
    expect(h.cache.fetchHistory).toHaveBeenCalledTimes(1);
    h.c.slicedData = [{ barStart: 0, barEnd: M }]; h.profile.drawVolumeProfile(); await settle(h);
    expect(h.profile.rows.reduce((sum, b) => sum + b.total, 0)).toBe(7);
    expect(h.profile.renderer.label.text).not.toContain('14 days');
    expect(h.profile.renderer.graphics.some(g => g.rects.length)).toBe(true);
    expect(h.cache.fetchHistory).toHaveBeenCalledTimes(1);
    h.c.slicedData = []; h.profile.drawVolumeProfile(); h.frame();
    expect(h.profile.rows).toEqual([]);
    h.profile.cleanup();
});

it('recreates destroyed resize graphics, releases all owned resources, and ignores late callbacks', async () => {
    const h = harness(); await settle(h);
    const old = h.profile.renderer.container;
    old.destroy(); h.profile.drawVolumeProfile(); h.frame();
    expect(h.profile.renderer.container).not.toBe(old);
    expect(h.profile.renderer.graphics.some(g => g.rects.length)).toBe(true);
    h.c.width += 10;
    h.profile.drawVolumeProfile(); expect(h.frames.size).toBe(1);
    const staleCallback = [...h.frames.values()][0];
    h.profile.cleanup(); h.profile.cleanup(); staleCallback();
    expect(h.frames.size).toBe(0);
    expect(h.cache.disposed).toBe(true);
    expect(h.profile.store.stats().minutes).toBe(0);
    expect(h.profile.window.disposed).toBe(true);
    expect(h.profile.renderer.container).toBeNull();
});

it('shows unsupported/no-history/error states without rendering invented volumes', async () => {
    const unsupported = harness(chart(), 'UNKNOWN'); unsupported.frame();
    expect(unsupported.profile.renderer.label.text).toContain('ES, CL and ZN');
    expect(unsupported.cache.fetchHistory).not.toHaveBeenCalled(); unsupported.profile.cleanup();
    const empty = harness(); empty.cache.fetchHistory.mockImplementation(async ({ startMs, endMs }) => ({ ...response(startMs, endMs), batches: [] }));
    await settle(empty); expect(empty.profile.renderer.label.text).toContain('No saved volume'); empty.profile.cleanup();
    const broken = harness(); broken.cache.fetchHistory.mockRejectedValue(new Error('offline'));
    await settle(broken); expect(broken.profile.renderer.label.text).toContain('Could not load'); broken.profile.cleanup();
});

it('draws clipped right-aligned stacked sides, total, signed delta and all-zero rows in persistent batches', () => {
    const c = chart(); const renderer = new VolumeProfileRenderer(c);
    const viewport = { width: 400, height: 200 };
    const options = { width: 0.25, opacity: 0.5, bidColor: '#ff0000', askColor: '#00ff00', neutralColor: '#aaaaaa', displayMode: 'bidAsk' };
    const rows = [{ clippedPriceLow: 0.25, clippedPriceHigh: 0.75, bid: 2, ask: 5, unclassified: 3, total: 10, delta: 3 }];
    renderer.render(rows, viewport, options, 'saved');
    expect(c.addToLayer).toHaveBeenCalledWith(2, renderer.container);
    const graphics = [...renderer.graphics];
    expect(graphics.map(g => g.rects[0])).toEqual([[300, 50, 20, 100], [320, 50, 50, 100], [370, 50, 30, 100]]);
    renderer.render(rows, viewport, { ...options, displayMode: 'total' }, '');
    expect(renderer.graphics).toEqual(graphics);
    expect(graphics[2].rects).toEqual([[300, 50, 100, 100]]);
    renderer.render([{ ...rows[0], delta: -3 }], viewport, { ...options, displayMode: 'delta' }, '');
    expect(graphics[0].rects).toEqual([[370, 50, 30, 100]]);
    c.priceScale.range([0, 200]);
    renderer.render(rows, viewport, options, ''); expect(graphics[0].rects[0][1]).toBe(50);
    renderer.render([{ ...rows[0], total: 0 }], viewport, options, '');
    expect(graphics.every(g => !g.rects.length)).toBe(true);
    renderer.cleanup();
});

it('draws live replacements on a stationary chart and preserves them when history finishes loading', async () => {
    const handlers = new Map();
    const release = jest.fn();
    const socket = { connected: false, on: (name, fn) => handlers.set(name, fn),
        off: (name, fn) => { if (handlers.get(name) === fn) handlers.delete(name); },
        subscribe: jest.fn(() => release), emit: jest.fn() };
    let nextFrame = 0;
    const frames = new Map();
    const now = Math.floor(Date.now() / M) * M;
    const c = chart([{ barStart: now, barEnd: now + M }]);
    const cache = new VolumeProfileHistoryCache({ fetchHistory: async ({ startMs, endMs }) => response(startMs, endMs) });
    const p = new DrawVolumeProfile(c, { series, contract: 'ESZ6', socket, options: { updateDelayMs: 0 },
        createLoader: ({ onChange }) => new VolumeProfileHistoryLoader({ cache, onChange, ownsCache: true, debounceMs: 0, prefetchMs: 0 }),
        schedule: fn => { frames.set(++nextFrame, fn); return nextFrame; }, cancel: id => frames.delete(id) });
    const frame = () => { const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(fn => fn()); };
    const send = (amount, revision) => handlers.get('volumeProfileMinute')({ schemaVersion: 1, streamEpoch: 'one',
        symbol: 'ES', contract: 'ESZ6', exchange: 'CME', ...raw(now, amount), revision, authoritative: false });
    send(10, 1); frame();
    expect(p.rows.reduce((sum, row) => sum + row.total, 0)).toBe(15);
    await new Promise(resolve => setTimeout(resolve, 10)); frame();
    expect(p.rows.reduce((sum, row) => sum + row.total, 0)).toBe(15);
    p.setOptions({ updateDelayMs: 1000 }); frame();
    send(20, 2); frame();
    expect(p.rows.reduce((sum, row) => sum + row.total, 0)).toBe(25);
    clearTimeout(p.loader.timer); p.loader.timer = null;
    jest.useFakeTimers();
    try {
        c.priceScale.domain([0, 0.75]); p.drawVolumeProfile();
        jest.advanceTimersByTime(900);
        send(30, 3); frame();
        expect(p.rows.reduce((sum, row) => sum + row.total, 0)).toBe(25);
        jest.advanceTimersByTime(100); frame();
        expect(p.rows.reduce((sum, row) => sum + row.total, 0)).toBe(35);
        handlers.get('volumeProfileMinute')({ schemaVersion: 1, streamEpoch: 'one',
            symbol: 'ES', contract: 'ESZ6', exchange: 'CME', ...raw(now - 10 * M, 99), revision: 4 });
        expect(frames.size).toBe(0);
    } finally { p.cleanup(); jest.useRealTimers(); }
    expect(socket.subscribe).toHaveBeenCalledWith('volumeProfile', { symbol: 'ES', exchange: 'CME', contract: 'ESZ6' });
    p.cleanup(); expect(release).toHaveBeenCalledTimes(1); expect(handlers.size).toBe(0);
});
