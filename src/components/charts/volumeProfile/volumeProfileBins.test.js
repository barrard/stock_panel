import { createVolumeProfileBinPlan as plan, queryVolumeProfileBins } from './volumeProfileBins';
import { createVolumeProfileIndicator, normalizeVolumeProfileOptions } from './volumeProfileOptions';
import { saveIndicatorOptions, loadSavedIndicatorOptions } from '../drawFunctions/indicatorOptionsStorage';
import VolumeProfileStore from './VolumeProfileStore';

const tickSize = { numerator: 1, denominator: 4 };
const make = (priceBounds, extra = {}) => plan({ priceBounds, tickSize, ...extra });

it('covers 103 levels with exactly 10 contiguous unequal bins, preserving geometry', () => {
    const p = make([0, 25.5], { binMode: 'custom', binCount: 10 });
    const bins = Array.from({ length: p.count }, (_, i) => p.bin(i));
    expect(p.count).toBe(10);
    expect(bins.map(b => b.highTickExclusive - b.lowTick).sort()).toEqual([10,10,10,10,10,10,10,11,11,11]);
    expect(bins[0]).toEqual({ lowTick: 0, highTickExclusive: 10, priceLow: -0.125, priceHigh: 2.375, clippedPriceLow: 0, clippedPriceHigh: 2.375 });
    expect(bins[9].highTickExclusive).toBe(103);
    for (let i = 1; i < bins.length; i++) expect(bins[i].lowTick).toBe(bins[i - 1].highTickExclusive);
});

it('handles reversed axes, negative prices, narrow/empty ranges, and caps custom count to ticks', () => {
    expect(make([-0.5, 0.5]).count).toBe(5);
    expect(make([0.5, -0.5]).bin(0)).toEqual(make([-0.5, 0.5]).bin(0));
    expect(make([0.01, 0.24]).count).toBe(0);
    expect(make([0.25, 0.25]).count).toBe(1);
    expect(make([0, 0.5], { binMode: 'custom', binCount: 10 }).count).toBe(3);
    expect(() => make([0, 1], { binCount: 1.5 })).toThrow();
    expect(() => make([0, Infinity])).toThrow();
    expect(() => make([0, 1], { binMode: 'other' })).toThrow();
    expect(() => make([0, Number.MAX_VALUE])).toThrow();
});

it('includes near-grid floating bounds without admitting a materially outside tick (CL and ZN)', () => {
    const cl = { tickSize: { numerator: 1, denominator: 100 } };
    expect(make([1.15 + 1e-12, 1.17 - 1e-12], cl).count).toBe(3);
    expect(make([1.150001, 1.169999], cl).count).toBe(1);
    expect(make([110, 110 + 2 / 64], { tickSize: { numerator: 1, denominator: 64 } }).count).toBe(3);
});

it('covers every tick exactly once across many counts and negative offsets', () => {
    for (let t = 1; t <= 150; t++) for (const count of [1, 3, 10, 37, 200]) {
        const p = make([-10, -10 + (t - 1) / 4], { binMode: 'custom', binCount: count });
        let previous = -40;
        for (let i = 0; i < p.count; i++) {
            const b = p.bin(i);
            expect(b.lowTick).toBe(previous);
            expect(b.highTickExclusive).toBeGreaterThan(b.lowTick);
            previous = b.highTickExclusive;
        }
        expect(previous).toBe(-40 + t);
    }
});

it('chunks Auto queries beyond 4096 ranges while preserving empty rows', () => {
    const p = make([0, 1250]);
    const source = { query: jest.fn(({ ranges }) => ({ values: ranges.map(() => ({ bid: 0, ask: 0, unclassified: 0, total: 0, delta: 0 })) })) };
    expect(queryVolumeProfileBins(source, p)).toHaveLength(5001);
    expect(source.query.mock.calls.map(([arg]) => arg.ranges.length)).toEqual([4096, 905]);
    source.query.mockClear();
    expect(queryVolumeProfileBins(source, make([0.01, 0.24]))).toEqual([]);
    expect(source.query).not.toHaveBeenCalled();
});

it('conserves sides and neutral through real indexed bin changes without rebuilding data', () => {
    const s = new VolumeProfileStore({ series: { kind: 'root', symbol: 'ES', exchange: 'CME', contract: null }, tickSize });
    s.setBatches([{ cacheKey: 'a', startMs: 0, endMs: 60000, minutes: [{ minuteStartMs: 0, minuteEndMs: 60000,
        profilePrice: [0.5, -0.25, 0.5, 0], profileBidVolume: [2, 4, 3, 0], profileAskVolume: [1, 2, 1, 0], profileNoAggressorVolume: [3, 0, 2, 0] }] }]);
    const before = s.stats();
    for (const binCount of [1, 2, 3, 10]) {
        const rows = queryVolumeProfileBins(s, make([-0.25, 0.75], { binMode: 'custom', binCount }), { startMs: 0, endMs: 60000 });
        expect(rows.reduce((sum, b) => sum + b.total, 0)).toBe(18);
        expect(rows.reduce((sum, b) => sum + b.bid, 0)).toBe(9);
        expect(rows.reduce((sum, b) => sum + b.ask, 0)).toBe(4);
        expect(rows.reduce((sum, b) => sum + b.unclassified, 0)).toBe(5);
        expect(rows.reduce((sum, b) => sum + b.delta, 0)).toBe(-5);
    }
    const window = s.createWindow(); window.setRange(0, 60000);
    expect(queryVolumeProfileBins(window, make([-0.25, 0.75]))).toEqual(queryVolumeProfileBins(s, make([-0.25, 0.75]), { startMs: 0, endMs: 60000 }));
    expect(s.stats().normalizedMinutes).toBe(before.normalizedMinutes);
    expect(before.blockBuilds).toBeGreaterThan(0);
    expect(s.stats().blockBuilds).toBe(before.blockBuilds);
    s.dispose();
});

it('sanitizes saved settings and persists values without field metadata', () => {
    localStorage.clear();
    const options = normalizeVolumeProfileOptions({ binMode: 'bad', binCount: -2, width: 5, opacity: -1, askColor: 'invalid', timeScope: 'session', fields: ['stale'] });
    expect(options).toMatchObject({ binMode: 'auto', binCount: 10, width: 0.75, opacity: 0, askColor: '#26a69a', timeScope: 'visible' });
    expect(options.fields).toBeUndefined();
    expect(options.updateDelayMs).toBe(150);
    expect(normalizeVolumeProfileOptions({ updateDelayMs: 5000 }).updateDelayMs).toBe(1000);
    expect(normalizeVolumeProfileOptions({ updateDelayMs: -1 }).updateDelayMs).toBe(0);
    expect(normalizeVolumeProfileOptions({ updateDelayMs: NaN }).updateDelayMs).toBe(150);
    saveIndicatorOptions('volumeProfile', { ...options, binMode: 'custom', binCount: 17, fields: ['old'] });
    expect(loadSavedIndicatorOptions('volumeProfile').fields).toBeUndefined();
    const indicator = createVolumeProfileIndicator();
    expect(indicator.options.binCount).toBe(17);
    expect(indicator.options.binMode).toBe('custom');
    expect(indicator.enabled).toBe(false);
    expect(indicator.options.fields[0].key).toBe('binMode');
});
