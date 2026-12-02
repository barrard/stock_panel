export const MINUTE_MS = 60000;
export const DAY_MS = 86400000;

export function mergeIntervals(intervals) {
    const result = [];
    for (const [start, end] of intervals.filter(([a, b]) => a < b).sort((a, b) => a[0] - b[0])) {
        const last = result[result.length - 1];
        if (last && start <= last[1]) last[1] = Math.max(last[1], end);
        else result.push([start, end]);
    }
    return result;
}

export function missingIntervals([start, end], covered) {
    const result = [];
    let cursor = start;
    for (const [a, b] of mergeIntervals(covered)) {
        if (b <= cursor || a >= end) continue;
        if (a > cursor) result.push([cursor, Math.min(a, end)]);
        cursor = Math.max(cursor, b);
    }
    if (cursor < end) result.push([cursor, end]);
    return result;
}

export function minuteRange(startMs, endMs) {
    if (![startMs, endMs].every(Number.isSafeInteger) || startMs < 0 || startMs >= endMs || endMs - startMs > 14 * DAY_MS) {
        throw new Error('Volume profile requires an increasing epoch-ms range of at most 14 days.');
    }
    const range = [Math.floor(startMs / MINUTE_MS) * MINUTE_MS, Math.ceil(endMs / MINUTE_MS) * MINUTE_MS];
    if (range[1] - range[0] > 14 * DAY_MS) throw new Error('Minute-aligned volume profile range exceeds 14 days.');
    return range;
}

export function seriesKey(series) {
    if (series.kind !== 'root' || series.contract != null || ![series.symbol, series.exchange]
        .every(v => typeof v === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(v))) {
        throw new Error('Saved profile history currently requires an explicit root series and exchange.');
    }
    return JSON.stringify(['root', series.symbol, series.exchange]);
}

export function intersects(a, b) { return a[0] < b[1] && a[1] > b[0]; }
