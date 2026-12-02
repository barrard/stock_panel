/* global BigInt */
import { MINUTE_MS, seriesKey } from './historyIntervals';
import { prefixProfile, safeAdd } from './profileMath';

const canonical = new WeakSet();
export function isNormalizedMinute(value) { return canonical.has(value); }

// Decode both uint64 words before conversion to Number. Never silently truncate high bits.
export function decodeVolume(value) {
    if (typeof value === 'number') {
        if (Number.isSafeInteger(value) && value >= 0) return value;
        throw new Error('Invalid or unsafe scalar volume.');
    }
    let result;
    if (typeof value === 'bigint') result = value;
    else if (typeof value === 'string' && /^\d+$/.test(value)) result = BigInt(value);
    else if (value && [value.low, value.high].every(n => Number.isInteger(n) && n >= -2147483648 && n <= 4294967295)) {
        if (value.unsigned === false && (value.high >>> 0) >= 2147483648) throw new Error('Negative signed scalar volume.');
        result = (BigInt(value.high >>> 0) << BigInt(32)) + BigInt(value.low >>> 0);
    } else throw new Error('Invalid scalar volume encoding.');
    if (result < BigInt(0) || result > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid or unsafe scalar volume.');
    return Number(result);
}

export function tickDefinition(tickSize) {
    const { numerator, denominator } = tickSize || {};
    if (![numerator, denominator].every(n => Number.isSafeInteger(n) && n > 0)
        || !Number.isFinite(numerator / denominator) || numerator / denominator <= 0) {
        throw new Error('An explicit positive rational tick size is required.');
    }
    return Object.freeze({ numerator, denominator });
}

export function priceToTick(price, tickSize) {
    const position = price * tickSize.denominator / tickSize.numerator;
    const tick = Math.round(position);
    // Verify the supplied price, rather than moving an off-grid price onto the grid.
    const tolerance = Math.min(1e-4, Math.max(1e-7, Math.abs(position) * Number.EPSILON * 4));
    if (!Number.isFinite(price) || !Number.isSafeInteger(tick) || Math.abs(position - tick) > tolerance) {
        throw new Error('Price is not on the declared exact tick grid.');
    }
    return tick;
}

export default function normalizeMinuteProfile(raw, { series, tickSize, session }) {
    const key = seriesKey(series);
    const grid = tickDefinition(tickSize);
    const { minuteStartMs, minuteEndMs } = raw;
    if (!Number.isSafeInteger(minuteStartMs) || minuteStartMs < 0 || minuteStartMs % MINUTE_MS
        || minuteEndMs !== minuteStartMs + MINUTE_MS || !Number.isSafeInteger(minuteEndMs)
        || (raw.datetime !== undefined && raw.datetime !== minuteEndMs)) throw new Error('Expected explicit millisecond minute bounds and end marker.');
    if (!session || typeof session.key !== 'string' || !session.key
        || ![session.startMs, session.endMs].every(Number.isSafeInteger) || session.startMs < 0
        || session.startMs > minuteStartMs || session.endMs < minuteEndMs) throw new Error('Minute is outside its declared saved session.');
    const prices = raw.profilePrice;
    const arrays = [raw.profileBidVolume, raw.profileAskVolume, raw.profileNoAggressorVolume];
    if (!Array.isArray(prices) || arrays.some(a => !Array.isArray(a) || a.length !== prices.length)) throw new Error('Invalid parallel price/volume arrays.');
    const rows = new Map();
    for (let i = 0; i < prices.length; i++) {
        const tick = priceToTick(prices[i], grid);
        const row = rows.get(tick) || [0, 0, 0];
        for (let j = 0; j < 3; j++) {
            const v = arrays[j][i];
            if (!Number.isSafeInteger(v) || v < 0) throw new Error('Invalid per-price volume.');
            row[j] = safeAdd(row[j], v);
        }
        rows.set(tick, row);
    }
    const ticks = [...rows.keys()].sort((a, b) => a - b);
    const profile = prefixProfile(ticks, ticks.map(t => rows.get(t)[0]), ticks.map(t => rows.get(t)[1]), ticks.map(t => rows.get(t)[2]));
    const bid = profile.bidPrefix[ticks.length], ask = profile.askPrefix[ticks.length], unclassified = profile.unclassifiedPrefix[ticks.length];
    const total = safeAdd(safeAdd(bid, ask), unclassified);
    for (const [field, actual] of [['volume', total], ['bidVolume', bid], ['askVolume', ask]]) {
        if (raw[field] !== undefined && decodeVolume(raw[field]) !== actual) throw new Error(`Scalar ${field} disagrees with price-level volumes.`);
    }
    const result = Object.freeze({ ...profile, schemaVersion: 1, seriesKey: key, tickSize: grid,
        minuteStartMs, minuteEndMs, sessionKey: session.key, sessionStartMs: session.startMs, sessionEndMs: session.endMs,
        bid, ask, unclassified, total, completeness: raw.completeness || 'unknown', revision: raw.revision ?? null,
        source: Object.freeze({ kind: 'saved-minute-profile', cacheKey: session.key }) });
    canonical.add(result);
    return result;
}

export function sameMinuteDistribution(a, b) {
    if (a.total !== b.total || a.bid !== b.bid || a.ask !== b.ask || a.unclassified !== b.unclassified
        || a.tickIndexes.length !== b.tickIndexes.length) return false;
    for (const field of ['tickIndexes', 'bidPrefix', 'askPrefix', 'unclassifiedPrefix']) {
        for (let i = 0; i < a[field].length; i++) if (a[field][i] !== b[field][i]) return false;
    }
    return true;
}
