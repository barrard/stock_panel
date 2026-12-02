import { DAY_MS, MINUTE_MS, intersects, mergeIntervals, missingIntervals, minuteRange, seriesKey } from './historyIntervals';

function aborted() { return Object.assign(new Error('Volume profile history disposed.'), { name: 'AbortError' }); }
function distributionKey(m) {
    return JSON.stringify(m.profilePrice.map((p, i) => [p, m.profileBidVolume[i], m.profileAskVolume[i], m.profileNoAggressorVolume[i]])
        .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3]));
}

// Time/transport cache only: keeps source price arrays intact; no volume index or histogram bins.
export default class VolumeProfileHistoryCache {
    constructor({ fetchHistory, now = Date.now, maxConcurrent = 2, maxBatches = 32,
        maxMinutes = 30000, maxPriceLevels = 500000, historicalTtlMs = 600000, partialTtlMs = 30000 } = {}) {
        if (typeof fetchHistory !== 'function') throw new Error('fetchHistory is required.');
        if (![maxConcurrent, maxBatches, maxMinutes, maxPriceLevels, historicalTtlMs, partialTtlMs]
            .every(v => Number.isSafeInteger(v) && v > 0)) throw new Error('History cache limits must be positive integers.');
        Object.assign(this, { fetchHistory, now, maxConcurrent, maxBatches, maxMinutes, maxPriceLevels, historicalTtlMs, partialTtlMs });
        this.batches = new Map();
        this.windows = [];
        this.rows = new Map();
        this.conflicts = new Map();
        this.pending = new Set();
        this.pins = new Map();
        this.active = 0;
        this.useCounter = 0;
        this.disposed = false;
    }

    pin(owner, series, startMs, endMs) {
        this.pins.set(owner, { key: seriesKey(series), range: minuteRange(startMs, endMs) });
    }
    unpin(owner) { this.pins.delete(owner); this.evict(); }
    isPinned(batch) {
        return [...this.pins.values()].some(p => p.key === batch.key && intersects(p.range, [batch.startMs, batch.endMs]));
    }

    rebuild() {
        const bySeries = new Map();
        const conflicts = new Map();
        for (const batch of this.batches.values()) {
            if (!bySeries.has(batch.key)) bySeries.set(batch.key, new Map());
            if (!conflicts.has(batch.key)) conflicts.set(batch.key, new Set());
            const rows = bySeries.get(batch.key);
            const blocked = conflicts.get(batch.key);
            for (const m of batch.minutes) {
                if (blocked.has(m.minuteStartMs)) continue;
                const previous = rows.get(m.minuteStartMs);
                if (previous && distributionKey(previous) !== distributionKey(m)) {
                    rows.delete(m.minuteStartMs);
                    blocked.add(m.minuteStartMs);
                } else if (!previous) rows.set(m.minuteStartMs, m);
            }
        }
        this.rows = new Map([...bySeries].map(([key, rows]) => [key, [...rows.values()].sort((a, b) => a.minuteStartMs - b.minuteStartMs)]));
        this.conflicts = conflicts;
    }

    prune() {
        const time = this.now();
        let changed = false;
        for (const [id, batch] of this.batches) {
            if (batch.expiresAt <= time) { this.batches.delete(id); changed = true; }
        }
        this.windows = this.windows.filter(w => w.expiresAt > time);
        if (changed) this.rebuild();
    }

    evict(candidate = this.batches) {
        const totals = () => [...candidate.values()].reduce((s, b) => {
            s.minutes += b.minutes.length; s.levels += b.levels; return s;
        }, { minutes: 0, levels: 0 });
        const over = () => { const t = totals(); return candidate.size > this.maxBatches || t.minutes > this.maxMinutes || t.levels > this.maxPriceLevels; };
        for (const batch of [...candidate.values()].sort((a, b) => a.lastUsed - b.lastUsed)) {
            if (!over()) break;
            if (!this.isPinned(batch)) candidate.delete(batch.id);
        }
        if (over()) throw new Error('Visible volume profile exceeds the history cache budget; narrow the time range.');
        if (candidate === this.batches) this.rebuild();
    }

    loaded(key) {
        return mergeIntervals([
            ...[...this.batches.values()].filter(b => b.key === key).map(b => [b.startMs, b.endMs]),
            ...this.windows.filter(w => w.key === key && w.batchIds.every(id => this.batches.has(id))).map(w => w.range),
        ]);
    }

    ingest(payload, task) {
        if (payload?.schemaVersion !== 1 || seriesKey(payload.series) !== task.key
            || payload.markerUnit !== 'milliseconds' || payload.markerMeaning !== 'end'
            || !payload.coverage?.queryComplete || payload.requested?.[0] !== task.range[0]
            || payload.requested?.[1] !== task.range[1] || !Array.isArray(payload.batches)) {
            throw new Error('Invalid volume profile history response.');
        }
        const time = this.now();
        const candidate = new Map(this.batches);
        for (const batch of payload.batches) {
            if (!Number.isSafeInteger(batch.startMs) || !Number.isSafeInteger(batch.endMs) || batch.startMs >= batch.endMs
                || typeof batch.cacheKey !== 'string' || !Array.isArray(batch.minutes)) throw new Error('Invalid saved profile batch.');
            const id = `${task.key}:${batch.cacheKey}`;
            for (const m of batch.minutes) {
                const fields = ['profilePrice', 'profileBidVolume', 'profileAskVolume', 'profileNoAggressorVolume'];
                if (!Number.isSafeInteger(m.minuteStartMs) || m.minuteStartMs % MINUTE_MS || m.minuteEndMs !== m.minuteStartMs + MINUTE_MS
                    || m.minuteStartMs < batch.startMs || m.minuteEndMs > batch.endMs
                    || fields.some(f => !Array.isArray(m[f]) || m[f].length !== m.profilePrice?.length)
                    || !m.profilePrice.every(Number.isFinite)
                    || fields.slice(1).some(f => !m[f].every(n => Number.isSafeInteger(n) && n >= 0))) {
                    throw new Error('Invalid millisecond profile minute.');
                }
            }
            const covered = mergeIntervals(batch.minutes.map(m => [m.minuteStartMs, m.minuteEndMs]));
            const partial = batch.endMs > payload.asOfMs || missingIntervals([batch.startMs, batch.endMs], covered).length > 0;
            candidate.set(id, { ...batch, id, key: task.key, lastUsed: ++this.useCounter,
                levels: batch.minutes.reduce((sum, m) => sum + m.profilePrice.length, 0),
                expiresAt: time + (partial ? this.partialTtlMs : this.historicalTtlMs), issues: payload.issues || [] });
        }
        this.evict(candidate);
        this.batches = candidate;
        // Remember successful negative lookups briefly, without calling them zero-volume coverage.
        this.windows.push({ key: task.key, range: task.range, batchIds: payload.batches.map(b => `${task.key}:${b.cacheKey}`), issues: payload.issues || [],
            expiresAt: time + this.partialTtlMs });
        if (this.windows.length > 64) this.windows.splice(0, this.windows.length - 64);
        this.rebuild();
    }

    ensure(series, startMs, endMs) {
        if (this.disposed) return Promise.reject(aborted());
        this.prune();
        const key = seriesKey(series);
        const range = minuteRange(startMs, endMs);
        const covered = [...this.loaded(key), ...[...this.pending].filter(p => !p.cancelled && p.key === key).map(p => p.range)];
        for (const [start, end] of missingIntervals(range, covered)) {
            for (let cursor = start; cursor < end; cursor += DAY_MS) {
                const task = { key, series, range: [cursor, Math.min(end, cursor + DAY_MS)], controller: new AbortController(), started: false };
                task.promise = new Promise((resolve, reject) => { task.resolve = resolve; task.reject = reject; });
                // A disposed/prefetch task may lose its observer. Keep rejection handled internally too.
                task.promise.catch(() => {});
                this.pending.add(task);
            }
        }
        const waiting = [...this.pending].filter(p => !p.cancelled && p.key === key && intersects(p.range, range)).map(p => p.promise);
        this.drain();
        return Promise.all(waiting);
    }

    drain() {
        if (this.disposed) return;
        for (const task of this.pending) {
            if (this.active >= this.maxConcurrent) break;
            if (task.started || task.cancelled) continue;
            task.started = true;
            this.active++;
            Promise.resolve().then(() => {
                if (task.controller.signal.aborted) throw aborted();
                return this.fetchHistory({ symbol: task.series.symbol, exchange: task.series.exchange,
                    startMs: task.range[0], endMs: task.range[1], signal: task.controller.signal });
            })
                .then(payload => { if (this.disposed || task.controller.signal.aborted) throw aborted(); this.ingest(payload, task); })
                .then(() => this.finish(task), error => this.finish(task, error));
        }
    }

    finish(task, error) {
        // Remove settled work before waking consumers: a subsequent ensure must see real cache coverage.
        this.pending.delete(task);
        this.active--;
        if (error) task.reject(error); else task.resolve();
        this.drain();
    }

    cancelUnpinned() {
        for (const task of this.pending) {
            if ([...this.pins.values()].some(p => p.key === task.key && intersects(p.range, task.range))) continue;
            task.cancelled = true;
            task.controller.abort();
            task.reject(aborted());
            if (!task.started) this.pending.delete(task);
        }
    }

    read(series, startMs, endMs) {
        this.prune();
        const key = seriesKey(series);
        const range = minuteRange(startMs, endMs);
        const rows = this.rows.get(key) || [];
        let low = 0, high = rows.length;
        while (low < high) { const mid = (low + high) >>> 1; if (rows[mid].minuteStartMs < range[0]) low = mid + 1; else high = mid; }
        let end = low;
        while (end < rows.length && rows[end].minuteStartMs < range[1]) end++;
        const minutes = rows.slice(low, end);
        const availableIntervals = mergeIntervals(minutes.map(m => [m.minuteStartMs, m.minuteEndMs]));
        const issues = [...this.batches.values()].filter(b => b.key === key && intersects([b.startMs, b.endMs], range)).flatMap(b => b.issues);
        issues.push(...this.windows.filter(w => w.key === key && intersects(w.range, range)).flatMap(w => w.issues));
        for (const minuteStartMs of this.conflicts.get(key) || []) {
            if (minuteStartMs >= range[0] && minuteStartMs < range[1]) issues.push({ minuteStartMs, reason: 'conflicting-unversioned-minutes' });
        }
        for (const b of this.batches.values()) {
            if (b.key === key && intersects([b.startMs, b.endMs], range)) b.lastUsed = ++this.useCounter;
        }
        return { series, requested: range, minutes, issues: [...new Map(issues.map(issue => [JSON.stringify(issue), issue])).values()],
            coverage: { queryComplete: missingIntervals(range, this.loaded(key)).length === 0,
                sourceCompleted: 'unknown', verifiedCoverage: [], availableIntervals,
                unconfirmedIntervals: missingIntervals(range, availableIntervals),
                activeMinutePartial: minutes.some(m => m.completeness === 'partial') } };
    }

    dispose() {
        this.disposed = true;
        for (const task of this.pending) { task.controller.abort(); task.reject(aborted()); }
        this.pending.clear(); this.batches.clear(); this.windows = []; this.rows.clear(); this.conflicts.clear(); this.pins.clear();
    }
}
