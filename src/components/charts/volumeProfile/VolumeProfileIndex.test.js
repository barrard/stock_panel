/* global BigInt */
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import normalize, { decodeVolume } from './normalizeMinuteProfile';
import VolumeProfileStore from './VolumeProfileStore';
import VolumeProfileIndex from './VolumeProfileIndex';

const M = 60000;
const start = 1792503000000;
const series = { kind: 'root', symbol: 'ES', exchange: 'CME', contract: null };
const tickSize = { numerator: 1, denominator: 4 };
const raw = (t, bid = 2, ask = 3, neutral = 1) => ({ minuteStartMs: t, minuteEndMs: t + M, datetime: t + M,
    profilePrice: [10.5, 10, 10.25, 10.25], profileBidVolume: [bid, 0, 1, 2],
    profileAskVolume: [ask, 0, 0, 1], profileNoAggressorVolume: [neutral, 0, 0, 0],
    volume: bid + ask + neutral + 4, bidVolume: bid + 3, askVolume: ask + 1 });
const batch = (minutes, key = 'session', a = start, b = start + 200 * M) => ({ cacheKey: key, startMs: a, endMs: b, minutes });
const store = options => new VolumeProfileStore({ series, tickSize, ...options });
const norm = (m, options = {}) => normalize(m, { series, tickSize, session: { key: 'session', startMs: start, endMs: start + 200 * M }, ...options });
const query = (s, a = start, b = start + 200 * M, ranges = [[-Infinity, Infinity]]) => s.query({ startMs: a, endMs: b, ranges });

// Deliberately independent: raw minute rows and levels are scanned, never prefixes or blocks.
function reference(minutes, a, b, ranges, grid = 0.25) {
    a = Math.floor(a / M) * M; b = Math.ceil(b / M) * M;
    return ranges.map(([low, high]) => {
        let bid = 0, ask = 0, unclassified = 0;
        for (const m of minutes) if (m.minuteStartMs >= a && m.minuteStartMs < b) {
            for (let i = 0; i < m.profilePrice.length; i++) {
                const tick = Math.round(m.profilePrice[i] / grid);
                if (tick >= low && tick < high) {
                    bid += m.profileBidVolume[i]; ask += m.profileAskVolume[i]; unclassified += m.profileNoAggressorVolume[i];
                }
            }
        }
        return { bid, ask, unclassified, total: bid + ask + unclassified, delta: ask - bid };
    });
}

it('decodes both uint64 words and refuses signed, malformed, fractional and unsafe volumes', () => {
    expect(decodeVolume({ low: -1, high: 1, unsigned: true })).toBe(8589934591);
    expect(decodeVolume({ low: -1, high: 2097151, unsigned: true })).toBe(Number.MAX_SAFE_INTEGER);
    expect(decodeVolume('4294967297')).toBe(4294967297);
    expect(decodeVolume(BigInt(10))).toBe(10);
    for (const v of [NaN, Infinity, -1, 0.5, 'x', '18446744073709551615', { low: 0, high: 2097152, unsigned: true },
        { low: 0, high: -1, unsigned: false }, { low: 0, high: 4294967295, unsigned: false }, { low: 0 }]) expect(() => decodeVolume(v)).toThrow();
});

it('sorts supplied tick positions, merges repeated prices, conserves all sides, and leaves input intact', () => {
    const m = raw(start), before = JSON.stringify(m), p = norm(m);
    expect([...p.tickIndexes]).toEqual([40, 41, 42]);
    expect([...p.bidPrefix]).toEqual([0, 0, 3, 5]);
    expect(p.total).toBe(10);
    expect(p.ask).toBe(4);
    expect(p.unclassified).toBe(1);
    expect(JSON.stringify(m)).toBe(before);
    expect(p.source.cacheKey).toBe('session');
});

it('rejects incompatible grids, malformed arrays, timestamps, scalar mismatches and unsafe sums', () => {
    for (const m of [ { ...raw(start), profilePrice: [10.01, 10, 10.25, 10.25] },
        { ...raw(start), profileBidVolume: [1] }, { ...raw(start), volume: 999 },
        { ...raw(start), minuteEndMs: start + M + 1 }, { ...raw(start), datetime: (start + M) / 1000 },
        { ...raw(start), profileBidVolume: [NaN, 0, 1, 2] },
        { ...raw(start), volume: undefined, bidVolume: undefined, profileBidVolume: [Number.MAX_SAFE_INTEGER, 0, 1, 2] } ]) expect(() => norm(m)).toThrow();
    expect(() => norm(raw(start), { tickSize: { numerator: 0, denominator: 4 } })).toThrow();
    const negative = { ...raw(start), profilePrice: [-0.5, -1, -0.75, -0.75] };
    expect([...norm(negative).tickIndexes]).toEqual([-4, -3, -2]);
});

it('matches all three audited canonical examples and validates every captured source minute', () => {
    const fixtures = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(process.cwd(), 'docs/volume-profile/source-fixtures.json.gz')))).profiles;
    const examples = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'docs/volume-profile/normalized-examples.json')));
    const grids = { ES: tickSize, CL: { numerator: 1, denominator: 100 }, ZN: { numerator: 1, denominator: 64 } };
    let checked = 0;
    const matchingExamples = new Map();
    for (const d of fixtures) for (const m of d.data) {
        const end = m.datetime * 1000, a = end - M;
        if (a < d.startIndex || end > d.finishIndex) continue;
        const p = normalize({ ...m, datetime: end, minuteStartMs: a, minuteEndMs: end }, {
            series: { kind: 'root', symbol: d.symbol, exchange: d.exchange, contract: null }, tickSize: grids[d.symbol],
            session: { key: d.cacheKey, startMs: d.startIndex, endMs: d.finishIndex } });
        checked++;
        const e = examples.find(e => e.source.cacheKey === d.cacheKey && e.minuteStartMs === a);
        if (e) matchingExamples.set(e.source.cacheKey, p);
    }
    for (const e of examples) {
        const p = matchingExamples.get(e.source.cacheKey);
        expect(p).toBeDefined();
        expect([...p.tickIndexes]).toEqual(e.tickIndexes);
        for (const [prefix, volumes] of [['bidPrefix', 'bidVolumes'], ['askPrefix', 'askVolumes'], ['unclassifiedPrefix', 'unclassifiedVolumes']]) {
            expect(e[volumes]).toEqual(e[volumes].map((_, i) => p[prefix][i + 1] - p[prefix][i]));
        }
        expect(p.total).toBe(e.totalVolume);
    }
    expect(checked).toBeGreaterThan(12000);
});

it('uses full blocks and individual edge minutes with exact half-open time and price boundaries', () => {
    const s = store(); const minutes = Array.from({ length: 100 }, (_, i) => raw(start + i * M, i + 1));
    s.upsertBatch(batch(minutes));
    const ranges = [[40, 41], [41, 42], [42, 43], [43, 50], [-Infinity, Infinity]];
    const result = query(s, start + M, start + 99 * M, ranges);
    expect(result.values).toEqual(reference(minutes, start + M, start + 99 * M, ranges));
    expect(result.blocks).toBe(2);
    expect(result.edgeMinutes).toBe(34);
    expect(query(s, start + M + 1, start + 2 * M + 1).values).toEqual(reference(minutes, start + M + 1, start + 2 * M + 1, [[-Infinity, Infinity]]));
    expect(query(s, start + 120 * M, start + 130 * M).values[0].total).toBe(0);
});

it('agrees with a raw reference over deterministic randomized windows, gaps, bins and sides', () => {
    let seed = 42;
    const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
    const s = store(); const minutes = [];
    for (let i = 0; i < 600; i++) if (random(7)) {
        const price = () => (random(160) - 80) / 4;
        const m = { minuteStartMs: start + i * M, minuteEndMs: start + (i + 1) * M,
            profilePrice: Array.from({ length: 7 }, price), profileBidVolume: Array.from({ length: 7 }, () => random(500)),
            profileAskVolume: Array.from({ length: 7 }, () => random(500)), profileNoAggressorVolume: Array.from({ length: 7 }, () => random(50)) };
        minutes.push(m);
    }
    s.setBatches([batch(minutes.filter(m => m.minuteStartMs < start + 300 * M), 'a', start, start + 300 * M),
        batch(minutes.filter(m => m.minuteStartMs >= start + 300 * M), 'b', start + 300 * M, start + 600 * M)]);
    for (let n = 0; n < 250; n++) {
        const a = random(650), b = a + 1 + random(650 - a);
        const ranges = Array.from({ length: 1 + random(30) }, () => { const low = random(220) - 110; return [low, low + 1 + random(100)]; });
        expect(query(s, start + a * M, start + b * M, ranges).values).toEqual(reference(minutes, start + a * M, start + b * M, ranges));
    }
});

it('reuses prefixes across repeated snapshots and queries; corrections rebuild only the changed block', () => {
    const s = store(); const minutes = Array.from({ length: 100 }, (_, i) => raw(start + i * M));
    s.upsertBatch(batch(minutes));
    query(s, start, start + 32 * M);
    query(s, start + 64 * M, start + 96 * M);
    const before = s.stats();
    s.upsertBatch(batch([...minutes]));
    expect(s.stats().normalizedMinutes).toBe(before.normalizedMinutes);
    expect(s.stats().blockBuilds).toBe(before.blockBuilds);
    s.replaceMinute('session', raw(start + M, 100));
    expect(s.stats().blockBuilds).toBe(before.blockBuilds + 1);
    expect(s.stats().cachedQueries).toBe(1); // The nonintersecting window survives.
    expect(query(s, start, start + 32 * M).values).toEqual(reference([minutes[0], raw(start + M, 100), ...minutes.slice(2)], start, start + 32 * M, [[-Infinity, Infinity]]));
    const hits = s.stats().cacheHits;
    query(s, start + 64 * M, start + 96 * M);
    expect(s.stats().cacheHits).toBe(hits + 1);
    const answer = query(s); answer.values[0].bid = -99;
    expect(query(s).values[0].bid).toBeGreaterThan(0);
});

it('deduplicates identical cross-batch minutes, quarantines conflicts, and restores after eviction', () => {
    const s = store();
    s.setBatches([batch([raw(start)], 'a'), batch([raw(start)], 'b')]);
    expect(s.stats().minutes).toBe(1);
    s.upsertBatch(batch([raw(start, 100)], 'b'));
    expect(s.stats().minutes).toBe(0);
    expect(s.issues[0].reason).toBe('conflicting-unversioned-minutes');
    s.removeBatch('b');
    expect(s.stats().minutes).toBe(1);
    expect(s.issues).toEqual([]);
});

it('handles prepend, gaps, complete snapshot replacement, eviction and an empty snapshot', () => {
    const s = store();
    s.upsertBatch(batch([raw(start + 50 * M)], 'later', start + 50 * M));
    s.upsertBatch(batch([raw(start)], 'earlier', start, start + 50 * M));
    expect(query(s).values[0].total).toBe(20);
    s.upsertBatch(batch([], 'later', start + 50 * M));
    expect(query(s).values[0].total).toBe(10);
    s.setBatches([]);
    expect(s.stats().typedArrayBytes).toBe(0);
    expect(query(s).values[0].total).toBe(0);
    s.dispose();
    expect(() => query(s)).toThrow(/disposed/);
});

it('queries interleaved session ownership and overlapping block spans without double counting', () => {
    const s = store();
    const a = [raw(start), raw(start + 10 * M), raw(start + 31 * M)];
    const b = [raw(start + 5 * M), raw(start + 15 * M)];
    s.setBatches([batch(a, 'a'), batch(b, 'b')]);
    for (const [low, high] of [[0, 32], [6, 16], [11, 32], [30, 32]]) {
        expect(query(s, start + low * M, start + high * M).values).toEqual(reference([...a, ...b], start + low * M, start + high * M, [[-Infinity, Infinity]]));
    }
});

it('updates only outside drawing, enforces budgets atomically, and rejects cross-series input', () => {
    const index = new VolumeProfileIndex({ series, tickSize, maxMinutes: 1 });
    index.applyChanges({ upserts: [norm(raw(start))] });
    expect(() => query(index)).toThrow(/Flush/);
    index.flush();
    expect(() => index.applyChanges({ upserts: [norm(raw(start + M))] })).toThrow(/budget/);
    expect(query(index).values[0].total).toBe(10);
    expect(() => index.applyChanges({ upserts: [norm(raw(start), { series: { ...series, symbol: 'CL' } })] })).toThrow(/Incompatible/);
    expect(() => query(index, start, start + M, [[2, 1]])).toThrow(/tick ranges/);
    const s = store(); s.upsertBatch(batch([raw(start)]));
    expect(() => s.upsertBatch(batch([raw(start + M), { ...raw(start + 2 * M), volume: 999 }]))).toThrow();
    expect(query(s).values[0].total).toBe(10);
});

it('rejects accumulated overflow atomically even when individual minutes are safe', () => {
    const huge = t => ({ minuteStartMs: t, minuteEndMs: t + M, profilePrice: [1],
        profileBidVolume: [Number.MAX_SAFE_INTEGER], profileAskVolume: [0], profileNoAggressorVolume: [0] });
    const s = store(); s.upsertBatch(batch([huge(start)]));
    expect(() => s.upsertBatch(batch([huge(start), huge(start + M)]))).toThrow(/safe integer/);
    expect(query(s).values[0].total).toBe(Number.MAX_SAFE_INTEGER);
});

it('syncs only its series from the transport cache and evicts removed batches', () => {
    const s = store();
    const cache = { batches: new Map([['es', { ...batch([raw(start)]), key: s.key }], ['cl', { ...batch([raw(start)]), key: 'other' }]]) };
    s.syncHistory(cache);
    expect(s.stats().batches).toBe(1);
    cache.batches.delete('es'); s.syncHistory(cache);
    expect(s.stats().minutes).toBe(0);
});

it('maintains an optional visible window through small pans, price zooms, corrections and eviction', () => {
    const s = store(); let minutes = Array.from({ length: 150 }, (_, i) => raw(start + i * M, i + 1, i + 2, i % 5));
    s.upsertBatch(batch(minutes));
    const window = s.createWindow(), ranges = [[40, 41], [41, 42], [42, 43], [-Infinity, Infinity]];
    window.setRange(start + 10 * M, start + 100 * M);
    for (const [a, b] of [[11, 101], [12, 102], [10, 90], [0, 150], [140, 150], [0, 5]]) {
        window.setRange(start + a * M, start + b * M);
        expect(window.query({ ranges }).values).toEqual(reference(minutes, start + a * M, start + b * M, ranges));
    }
    expect(window.stats().smallPans).toBeGreaterThan(0);
    window.setRange(start + 10 * M, start + 100 * M);
    const before = window.stats();
    for (let i = 0; i < 10; i++) expect(window.query({ ranges: [[40 + i, 42 + i]] }).values)
        .toEqual(reference(minutes, start + 10 * M, start + 100 * M, [[40 + i, 42 + i]]));
    expect(window.stats()).toEqual(before); // Query never changes/rebuilds its histogram.
    const corrected = raw(start + 20 * M, 500);
    s.replaceMinute('session', corrected);
    minutes = minutes.map(m => m.minuteStartMs === corrected.minuteStartMs ? corrected : m);
    expect(window.query({ ranges }).values).toEqual(reference(minutes, start + 10 * M, start + 100 * M, ranges));
    expect(window.stats().correctionUpdates).toBe(before.correctionUpdates + 1);
    s.replaceMinute('session', raw(start + 120 * M, 999));
    expect(window.stats().correctionUpdates).toBe(before.correctionUpdates + 1);
    s.setBatches([]);
    expect(window.query({ ranges }).values.every(v => v.total === 0)).toBe(true);
    s.dispose();
    expect(() => window.query({ ranges })).toThrow(/disposed/);
});

it('coalesces multiple changes before flush and keeps a window accurate through removals and appends', () => {
    const index = new VolumeProfileIndex({ series, tickSize });
    const first = norm(raw(start)), next = norm(raw(start + M));
    index.applyChanges({ upserts: [first] }); index.flush();
    const window = index.createWindow(); window.setRange(start, start + 10 * M);
    index.applyChanges({ removals: [start], upserts: [first] }); // Same snapshot wins over removal.
    expect(index.dirty.size).toBe(0);
    index.applyChanges({ upserts: [norm(raw(start, 100)), next] });
    index.applyChanges({ upserts: [norm(raw(start, 200))], removals: [start + M] });
    expect(() => window.query({ ranges: [[-Infinity, Infinity]] })).toThrow(/Flush/);
    index.flush();
    expect(window.query({ ranges: [[-Infinity, Infinity]] }).values).toEqual(reference([raw(start, 200)], start, start + 10 * M, [[-Infinity, Infinity]]));
    expect(() => index.applyChanges({ upserts: [first, first] })).toThrow(/Duplicate/);
    window.dispose(); expect(index.windows.size).toBe(0);
});

it('matches the raw reference after randomized window moves and complete minute replacements', () => {
    const s = store(); let seed = 17;
    const random = n => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed % n; };
    const minutes = new Map(Array.from({ length: 180 }, (_, i) => [start + i * M, raw(start + i * M, random(100), random(100), random(10))]));
    s.upsertBatch(batch([...minutes.values()], 'session', start, start + 240 * M));
    const window = s.createWindow();
    const ranges = [[40, 41], [41, 42], [42, 43], [-Infinity, Infinity]];
    for (let step = 0; step < 150; step++) {
        const a = random(220), b = a + 1 + random(240 - a);
        window.setRange(start + a * M, start + b * M);
        const t = start + random(240) * M;
        if (step % 7 === 0) {
            minutes.delete(t);
            s.upsertBatch(batch([...minutes.values()], 'session', start, start + 240 * M));
        } else {
            const m = raw(t, random(100), random(100), random(10));
            minutes.set(t, m); s.replaceMinute('session', m);
        }
        const expected = reference([...minutes.values()], start + a * M, start + b * M, ranges);
        expect(window.query({ ranges }).values).toEqual(expected);
        expect(query(s, start + a * M, start + b * M, ranges).values).toEqual(expected);
    }
});
