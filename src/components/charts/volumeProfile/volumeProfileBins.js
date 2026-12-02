/* global BigInt */
import { tickDefinition } from './normalizeMinuteProfile';

// Match source-grid tolerance, expressed in ticks. Bounds include tick centers.
function snapNearInteger(position) {
    const tolerance = Math.min(1e-4, Math.max(1e-7, Math.abs(position) * Number.EPSILON * 4));
    return Math.abs(position - Math.round(position)) <= tolerance ? Math.round(position) : position;
}

// A lightweight plan, independent of data, styling, and the scale's pixel direction.
export function createVolumeProfileBinPlan({ priceBounds, tickSize, binMode = 'auto', binCount = 10 }) {
    const grid = tickDefinition(tickSize);
    if (!Array.isArray(priceBounds) || priceBounds.length !== 2 || !priceBounds.every(Number.isFinite)) throw new Error('Expected two finite price bounds.');
    if (!['auto', 'custom'].includes(binMode) || !Number.isSafeInteger(binCount) || binCount < 1) throw new Error('Invalid volume profile bin settings.');
    const lowPrice = Math.min(...priceBounds), highPrice = Math.max(...priceBounds);
    const lowTick = Math.ceil(snapNearInteger(lowPrice * grid.denominator / grid.numerator));
    const highTick = Math.floor(snapNearInteger(highPrice * grid.denominator / grid.numerator));
    const tickCount = Math.max(0, highTick - lowTick + 1);
    if (![lowTick, highTick, highTick + 1, tickCount].every(Number.isSafeInteger)) throw new Error('Visible prices exceed safe tick indexing.');
    const count = binMode === 'auto' ? tickCount : Math.min(binCount, tickCount);
    const edge = i => {
        if (!Number.isSafeInteger(i) || i < 0 || i > count) throw new Error('Invalid bin edge index.');
        if (!count) return lowTick;
        // BigInt fallback avoids boundary drift when i * tickCount exceeds Number precision.
        const product = i * tickCount;
        return lowTick + (Number.isSafeInteger(product) ? Math.floor(product / count)
            : Number(BigInt(i) * BigInt(tickCount) / BigInt(count)));
    };
    const bin = i => {
        if (!Number.isSafeInteger(i) || i < 0 || i >= count) throw new Error('Invalid bin index.');
        const low = edge(i), high = edge(i + 1);
        const priceLow = (low - 0.5) * grid.numerator / grid.denominator;
        const priceHigh = (high - 0.5) * grid.numerator / grid.denominator;
        return { lowTick: low, highTickExclusive: high, priceLow, priceHigh,
            clippedPriceLow: Math.max(lowPrice, priceLow), clippedPriceHigh: Math.min(highPrice, priceHigh) };
    };
    return Object.freeze({ lowTick, highTick, tickCount, count, edge, bin });
}

// Query a Phase 2 index/store (startMs/endMs) or an already selected visible window.
// Chunking preserves Auto semantics beyond the index's 4096-range per-call budget.
// Call on viewport/data/bin changes, never inside Pixi draw(). Empty rows are retained.
export function queryVolumeProfileBins(source, plan, timeRange = {}) {
    const rows = [];
    for (let offset = 0; offset < plan.count; offset += 4096) {
        const geometry = Array.from({ length: Math.min(4096, plan.count - offset) }, (_, i) => plan.bin(offset + i));
        const { values } = source.query({ ...timeRange, ranges: geometry.map(b => [b.lowTick, b.highTickExclusive]) });
        if (values.length !== geometry.length) throw new Error('Incomplete volume profile query result.');
        for (let i = 0; i < geometry.length; i++) rows.push({ ...geometry[i], ...values[i] });
    }
    return rows;
}
