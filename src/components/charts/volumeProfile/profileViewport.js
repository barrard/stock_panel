import { DAY_MS, minuteRange } from './historyIntervals';

// Grids verified against saved source fixtures. Do not substitute rounded display tick sizes.
export const PROFILE_TICK_SIZES = Object.freeze({
    ES: Object.freeze({ numerator: 1, denominator: 4 }),
    CL: Object.freeze({ numerator: 1, denominator: 100 }),
    ZN: Object.freeze({ numerator: 1, denominator: 64 }),
});

export function profileViewport(chart) {
    const bars = chart.slicedData || [];
    // Ignore generated padding. Temporary *real* candles still define a visible interval.
    let first, last;
    for (let i = 0; i < bars.length; i++) if (!bars[i].isFake) { first = bars[i]; break; }
    for (let i = bars.length - 1; i >= 0; i--) if (!bars[i].isFake) { last = bars[i]; break; }
    if (!first || !last) return { message: 'No candles in view.' };
    const bounds = bar => Number.isFinite(bar.barStart) && Number.isFinite(bar.barEnd)
        ? { barStart: bar.barStart, barEnd: bar.barEnd } : chart.barBoundsForBar?.(bar);
    const a = bounds(first), b = bounds(last);
    if (!a || !b || !Number.isFinite(a.barStart) || !Number.isFinite(b.barEnd) || a.barStart < 0 || b.barEnd <= a.barStart) {
        return { message: 'Volume profile needs time-based candle bounds.' };
    }
    // Actual elapsed time includes market gaps; a month of 30-minute candles is still a month.
    if (Math.ceil(b.barEnd / 60000) * 60000 - Math.floor(a.barStart / 60000) * 60000 > 14 * DAY_MS) {
        return { message: 'Zoom to 14 days or less for volume profile.' };
    }
    const range = minuteRange(a.barStart, b.barEnd);
    const priceBounds = chart.priceScale.domain();
    const width = chart.width - chart.margin.left - chart.margin.right;
    const height = chart.mainChartContainerHeight;
    if (!priceBounds.every(Number.isFinite) || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return { message: 'Waiting for chart layout.' };
    }
    return { range, priceBounds, width, height };
}
