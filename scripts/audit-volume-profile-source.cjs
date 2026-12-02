#!/usr/bin/env node
// Phase 0 only: read MongoDB directly; never invoke history replay or cache writers.
// Offline: node scripts/audit-volume-profile-source.cjs --check
// Capture: node scripts/audit-volume-profile-source.cjs --capture
// Requires the adjacent TD_service_lite dependencies/configuration for capture only.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const outDir = path.resolve(__dirname, '../docs/volume-profile');
const fixturePath = path.join(outDir, 'source-fixtures.json.gz');
const reportPath = path.join(outDir, 'source-audit.json');
const ticks = { ES: 0.25, CL: 0.01, ZN: 0.015625 }; // Audit grids, not instrument discovery.

function uint64(value) {
    let n;
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 0) throw Error('Unsafe unsigned volume');
        return value;
    }
    if (typeof value === 'string' && /^\d+$/.test(value)) n = BigInt(value);
    else if (value && Number.isInteger(value.low) && Number.isInteger(value.high)
        && value.low >= -2147483648 && value.low <= 4294967295
        && value.high >= -2147483648 && value.high <= 4294967295) {
        if (value.unsigned === false && value.high < 0) throw Error('Negative signed volume');
        n = (BigInt(value.high >>> 0) << 32n) + BigInt(value.low >>> 0);
    } else throw Error('Missing/invalid unsigned volume');
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('Unsafe unsigned volume');
    return Number(n);
}

function millis(value) {
    if (!Number.isSafeInteger(value) || value <= 0) throw Error('Invalid datetime');
    // Only for auditing the observed modern fixtures; production adapters must declare units.
    return value < 100000000000 ? value * 1000 : value;
}

function metadata(doc) {
    const match = /^RequestVolumeProfileMinuteBars-(.+)-([^-]+)-(\d+)-(\d+)-(\d+)$/.exec(doc.cacheKey);
    if (!match) throw Error('Unexpected profile cache key');
    return { cacheKey: doc.cacheKey, symbol: match[1], exchange: match[2], period: +match[3],
        startMs: +match[4], endMs: +match[5], storedSession: doc.session || null };
}

function auditDocument(doc, candleDoc) {
    const meta = metadata(doc);
    const result = { ...meta, minutes: doc.data.length, priceLevels: 0, timestampUnits: {},
        firstMarkerMs: null, lastMarkerMs: null, unsortedMinutes: 0, duplicatePriceMinutes: 0,
        duplicateMinuteRows: 0, conflictingMinuteRows: 0, missingMinuteSlots: 0,
        malformedMinutes: 0, offGridLevels: 0, neutralMinutes: 0, zeroVolumeMinutes: 0,
        totals: { bid: 0, ask: 0, neutral: 0, reported: 0 },
        totalMismatchMinutes: 0, sideMismatchMinutes: 0, nonMinuteMarkers: 0,
        missingArrays: {}, examples: [], candleComparison: {}, candleMismatchExamples: [] };
    const seen = new Map();
    const candles = new Map((candleDoc?.data || []).map(b => [millis(b.datetime), b]));
    const fields = ['profileBidVolume', 'profileAskVolume', 'profileNoAggressorVolume'];
    for (const b of doc.data) {
        try {
            const t = millis(b.datetime);
            const unit = b.datetime < 100000000000 ? 'seconds' : 'milliseconds';
            result.timestampUnits[unit] = (result.timestampUnits[unit] || 0) + 1;
            if (t % 60000) result.nonMinuteMarkers++;
            const signature = JSON.stringify(b);
            if (seen.has(t)) {
                result.duplicateMinuteRows++;
                if (seen.get(t) !== signature) result.conflictingMinuteRows++;
            }
            seen.set(t, signature);
            if (!Array.isArray(b.profilePrice)) throw Error('Missing price array');
            const length = b.profilePrice.length;
            for (const f of fields) {
                if (!Array.isArray(b[f])) {
                    result.missingArrays[f] = (result.missingArrays[f] || 0) + 1;
                    throw Error('Missing ' + f);
                }
                if (b[f].length !== length) throw Error('Array length mismatch: ' + f);
            }
            if (b.profilePrice.some((p, i, arr) => i && p < arr[i - 1])) result.unsortedMinutes++;
            const grid = ticks[meta.symbol];
            const indexes = b.profilePrice.map(p => {
                if (!Number.isFinite(p)) throw Error('Invalid price');
                if (Math.abs(p / grid - Math.round(p / grid)) > 1e-6) result.offGridLevels++;
                return Math.round(p / grid);
            });
            if (new Set(indexes).size !== length) result.duplicatePriceMinutes++;
            const sums = fields.map(f => b[f].reduce((sum, n) => {
                const total = sum + uint64(n);
                if (!Number.isSafeInteger(total)) throw Error('Unsafe volume sum');
                return total;
            }, 0));
            const reported = uint64(b.volume);
            result.priceLevels += length;
            result.totals.bid += sums[0]; result.totals.ask += sums[1];
            result.totals.neutral += sums[2]; result.totals.reported += reported;
            if (sums[2]) result.neutralMinutes++;
            if (!reported) result.zeroVolumeMinutes++;
            if (sums.reduce((a, n) => a + n, 0) !== reported) result.totalMismatchMinutes++;
            if (sums[0] !== uint64(b.bidVolume) || sums[1] !== uint64(b.askVolume)) result.sideMismatchMinutes++;
            for (const offset of [-60000, 0, 60000]) {
                const c = candles.get(t + offset);
                const key = String(offset);
                result.candleComparison[key] ||= { compared: 0, ohlcvMatches: 0 };
                if (c) {
                    result.candleComparison[key].compared++;
                    if (['open', 'high', 'low', 'close'].every(f => c[f] === b[f])
                        && uint64(c.volume) === reported) result.candleComparison[key].ohlcvMatches++;
                    else if (offset === 0 && result.candleMismatchExamples.length < 3) {
                        result.candleMismatchExamples.push({ markerMs: t, profileVolume: reported,
                            candleVolume: uint64(c.volume), fields: ['open', 'high', 'low', 'close'].filter(f => c[f] !== b[f]) });
                    }
                }
            }
        } catch (e) {
            result.malformedMinutes++;
            if (result.examples.length < 5) result.examples.push({ datetime: b.datetime, error: e.message });
        }
    }
    const times = [...seen.keys()].sort((a, b) => a - b);
    result.firstMarkerMs = times[0] ?? null;
    result.lastMarkerMs = times.at(-1) ?? null;
    for (let i = 1; i < times.length; i++) result.missingMinuteSlots += Math.max(0, (times[i] - times[i - 1]) / 60000 - 1);
    result.firstMarkerOffsetMs = times.length ? times[0] - meta.startMs : null;
    result.lastMarkerOffsetMs = times.length ? times.at(-1) - meta.endMs : null;
    return result;
}

function summarize(fixture) {
    const docs = fixture.profiles.map(d => {
        const m = metadata(d);
        return auditDocument(d, fixture.candles.find(c =>
            c.cacheKey === `RequestTimeBarReplay-${m.symbol}-${m.exchange}-2-1-${m.startMs}-${m.endMs}`));
    });
    const latestStart = Math.max(...docs.filter(d => d.symbol === 'ES').map(d => d.startMs));
    const recentES = docs.filter(d => d.symbol === 'ES' && d.storedSession && d.startMs >= latestStart - 7 * 86400000)
        .sort((a, b) => b.startMs - a.startMs);
    const workloads = [
        ['one-session', recentES.filter(d => d.storedSession === 'RTH').slice(0, 1)],
        ['several-sessions', recentES.slice(0, 4)],
        ['large-multi-session', recentES],
    ].map(([name, rows]) => ({ name, cacheKeys: rows.map(d => d.cacheKey),
        sessions: rows.length, minuteRows: rows.reduce((s, d) => s + d.minutes, 0),
        priceLevels: rows.reduce((s, d) => s + d.priceLevels, 0) }));
    const overlap = { repeatedMinuteRows: 0, conflictingDistributions: 0, examples: [] };
    const seen = new Map();
    for (const doc of fixture.profiles) {
        const m = metadata(doc);
        for (const b of doc.data) {
            const key = `${m.symbol}:${m.exchange}:${millis(b.datetime)}`;
            const signature = JSON.stringify(b.profilePrice.map((price, i) => [price,
                b.profileBidVolume[i], b.profileAskVolume[i], b.profileNoAggressorVolume[i]])
                .sort((a, b) => a[0] - b[0]));
            const prev = seen.get(key);
            if (prev) {
                overlap.repeatedMinuteRows++;
                const differs = prev.signature !== signature;
                if (differs) overlap.conflictingDistributions++;
                if (overlap.examples.length < 5) overlap.examples.push({ key, cacheKeys: [prev.cacheKey, m.cacheKey], differs });
            }
            seen.set(key, { signature, cacheKey: m.cacheKey });
        }
    }
    return { capturedAt: fixture.capturedAt, scope: 'Selected records only; not a database-wide integrity check.',
        inventory: fixture.inventory, documents: docs, crossDocumentOverlap: overlap, workloads };
}

async function capture() {
    const backend = path.resolve(__dirname, '../../TD_service_lite');
    require(path.join(backend, 'node_modules/dotenv')).config({ path: path.join(backend, '.env') });
    const { MongoClient } = require(path.join(backend, 'node_modules/mongodb'));
    const client = new MongoClient(process.env.MONGODB_URI || process.env.MONGO_URI ||
        `mongodb://${process.env.DB_HOST || 'localhost'}/${process.env.DB_NAME || 'stock_app'}`,
        { serverSelectionTimeoutMS: 5000 });
    const fixture = { schemaVersion: 1, capturedAt: new Date().toISOString(), profiles: [], candles: [], inventory: [] };
    try {
        await client.connect();
        const col = client.db(process.env.DB_NAME || 'stock_app').collection('rithmicdatas');
        // Anchored cacheKey queries use the existing unique index and include legacy metadata-less documents.
        for (const symbol of ['ES', 'CL', 'ZN']) {
            const base = { cacheKey: { $regex: `^RequestVolumeProfileMinuteBars-${symbol}-` } };
            const inventory = await col.find(base, { projection: { _id: 0, cacheKey: 1, session: 1 },
                hint: 'cacheKey_1', maxTimeMS: 30000 }).toArray();
            fixture.inventory.push({ symbol, documents: inventory.length,
                sessions: inventory.reduce((s, d) => { const k = d.session || 'missing'; s[k] = (s[k] || 0) + 1; return s; }, {}) });
            const selectors = symbol === 'ZN' ? [{ filter: {}, limit: 1 }] : [
                { filter: { session: 'RTH' }, limit: symbol === 'ES' ? 5 : 2 },
                { filter: { session: 'OVN' }, limit: symbol === 'ES' ? 5 : 2 },
                { filter: { session: { $exists: false } }, limit: 1 },
                // Around spring DST: Friday before and Monday after, when present.
                ...[Date.parse('2026-03-06T00:00:00Z'), Date.parse('2026-03-09T00:00:00Z')].map(start =>
                    ({ filter: { startIndex: { $gte: start, $lt: start + 86400000 } }, limit: 1 })),
            ];
            for (const { filter, limit } of selectors) {
                const rows = await col.find({ ...base, ...filter }, { hint: 'cacheKey_1', maxTimeMS: 30000 })
                    .sort({ cacheKey: -1 }).limit(limit).toArray();
                for (const d of rows) {
                    if (fixture.profiles.some(p => p.cacheKey === d.cacheKey)) continue;
                    delete d._id; delete d.__v;
                    fixture.profiles.push(d);
                    const m = metadata(d);
                    const candleKey = `RequestTimeBarReplay-${m.symbol}-${m.exchange}-2-1-${m.startMs}-${m.endMs}`;
                    const candle = await col.findOne({ cacheKey: candleKey }, { projection: { _id: 0, cacheKey: 1, data: 1 }, maxTimeMS: 10000 });
                    if (candle) fixture.candles.push(candle);
                    console.log(`Captured ${m.symbol} ${m.storedSession || 'legacy'}: ${d.data.length} minute rows`);
                }
            }
        }
    } finally { await client.close(); }
    fs.mkdirSync(outDir, { recursive: true });
    const bytes = Buffer.from(JSON.stringify(fixture));
    fs.writeFileSync(fixturePath, zlib.gzipSync(bytes));
    const report = summarize(fixture);
    report.fixture = { file: path.basename(fixturePath), uncompressedBytes: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`Saved ${fixture.profiles.length} source batches and audit to ${outDir}`);
}

function check() {
    assert.equal(uint64({ low: -1, high: 1, unsigned: true }), 8589934591);
    assert.equal(uint64({ low: 0, high: 1, unsigned: true }), 4294967296);
    assert.equal(uint64('9007199254740991'), Number.MAX_SAFE_INTEGER);
    for (const bad of [-1, 1.5, { low: 0, high: 2097152, unsigned: true }, '9007199254740992']) {
        assert.throws(() => uint64(bad));
    }
    const bytes = zlib.gunzipSync(fs.readFileSync(fixturePath));
    const saved = JSON.parse(fs.readFileSync(reportPath));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), saved.fixture.sha256);
    const report = summarize(JSON.parse(bytes));
    const { fixture, ...expected } = saved;
    assert.deepEqual(report, expected);
    assert.ok(report.documents.length >= 4, 'Need multiple instruments and sessions');
    for (const d of report.documents) {
        assert.equal(d.malformedMinutes, 0, d.cacheKey);
        assert.equal(d.offGridLevels, 0, d.cacheKey);
        assert.equal(d.totalMismatchMinutes, 0, d.cacheKey);
        assert.equal(d.sideMismatchMinutes, 0, d.cacheKey);
    }
    const raw = JSON.parse(bytes);
    const examples = JSON.parse(fs.readFileSync(path.join(outDir, 'normalized-examples.json')));
    for (const example of examples) {
        const original = raw.profiles.find(d => d.cacheKey === example.source.cacheKey)
            .data.find(b => millis(b.datetime) === example.minuteEndMs);
        assert.equal(example.minuteEndMs - example.minuteStartMs, 60000);
        const tick = example.tickSize.numerator / example.tickSize.denominator;
        const rows = original.profilePrice.map((price, i) => [Math.round(price / tick),
            original.profileBidVolume[i], original.profileAskVolume[i], original.profileNoAggressorVolume[i]])
            .sort((a, b) => a[0] - b[0]);
        for (const [i, field] of ['tickIndexes', 'bidVolumes', 'askVolumes', 'unclassifiedVolumes'].entries()) {
            assert.deepEqual(example[field], rows.map(r => r[i]));
        }
        assert.equal(example.totalVolume, uint64(original.volume));
        assert.equal(example.series.kind, 'root');
        assert.equal(example.series.contract, null);
    }
    console.log(`PASS: uint64 edge cases, fixture checksum, reproducible audit, ${examples.length} normalized examples, and ${report.documents.length} source batches`);
}

if (require.main === module) {
    if (process.argv.includes('--capture')) capture().catch(e => { console.error(e.name + ': ' + e.message); process.exitCode = 1; });
    else if (process.argv.includes('--check')) check();
    else console.log('Use --capture (read-only MongoDB sampling) or --check (offline verification).');
}
module.exports = { uint64, millis, metadata, auditDocument };
