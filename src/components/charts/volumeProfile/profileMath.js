// Pure sparse-price primitives. Prefix arrays contain a leading zero.
export function safeAdd(a, b) {
    const sum = a + b;
    if (!Number.isSafeInteger(sum) || sum < 0) throw new Error('Volume exceeds the safe integer range.');
    return sum;
}

export function lowerBound(values, target, select = v => v) {
    let low = 0, high = values.length;
    while (low < high) {
        const mid = low + Math.floor((high - low) / 2);
        if (select(values[mid]) < target) low = mid + 1; else high = mid;
    }
    return low;
}

export function prefixProfile(ticks, bid, ask, unclassified) {
    const tickIndexes = Float64Array.from(ticks);
    const bidPrefix = new Float64Array(ticks.length + 1);
    const askPrefix = new Float64Array(ticks.length + 1);
    const unclassifiedPrefix = new Float64Array(ticks.length + 1);
    for (let i = 0; i < ticks.length; i++) {
        bidPrefix[i + 1] = safeAdd(bidPrefix[i], bid[i]);
        askPrefix[i + 1] = safeAdd(askPrefix[i], ask[i]);
        unclassifiedPrefix[i + 1] = safeAdd(unclassifiedPrefix[i], unclassified[i]);
    }
    return { tickIndexes, bidPrefix, askPrefix, unclassifiedPrefix };
}

export function aggregateProfiles(profiles) {
    const prices = new Map();
    for (const p of profiles) {
        for (let i = 0; i < p.tickIndexes.length; i++) {
            const tick = p.tickIndexes[i];
            const row = prices.get(tick) || [0, 0, 0];
            row[0] = safeAdd(row[0], p.bidPrefix[i + 1] - p.bidPrefix[i]);
            row[1] = safeAdd(row[1], p.askPrefix[i + 1] - p.askPrefix[i]);
            row[2] = safeAdd(row[2], p.unclassifiedPrefix[i + 1] - p.unclassifiedPrefix[i]);
            prices.set(tick, row);
        }
    }
    const ticks = [...prices.keys()].sort((a, b) => a - b);
    return prefixProfile(ticks, ticks.map(t => prices.get(t)[0]), ticks.map(t => prices.get(t)[1]), ticks.map(t => prices.get(t)[2]));
}

export function rangeVolumes(profile, lowTick, highTickExclusive) {
    const low = lowerBound(profile.tickIndexes, lowTick);
    const high = lowerBound(profile.tickIndexes, highTickExclusive);
    return [profile.bidPrefix[high] - profile.bidPrefix[low], profile.askPrefix[high] - profile.askPrefix[low],
        profile.unclassifiedPrefix[high] - profile.unclassifiedPrefix[low]];
}

export function profileBytes(p) {
    return p.tickIndexes.byteLength + p.bidPrefix.byteLength + p.askPrefix.byteLength + p.unclassifiedPrefix.byteLength;
}

export function validateTickRanges(ranges) {
    if (!Array.isArray(ranges) || ranges.length > 4096 || ranges.some(r => !Array.isArray(r) || r.length !== 2
        || !(Number.isSafeInteger(r[0]) || r[0] === -Infinity)
        || !(Number.isSafeInteger(r[1]) || r[1] === Infinity) || r[0] >= r[1])) throw new Error('Invalid half-open tick ranges (maximum 4096).');
}
