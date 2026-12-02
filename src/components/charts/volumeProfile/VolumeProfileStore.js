import { MINUTE_MS, seriesKey } from './historyIntervals';
import normalizeMinuteProfile, { sameMinuteDistribution, tickDefinition } from './normalizeMinuteProfile';
import VolumeProfileIndex from './VolumeProfileIndex';

// One store per series/grid. Batch snapshots replace; minute snapshots never add to prior volumes.
export default class VolumeProfileStore {
    constructor({ series, tickSize, ...indexOptions } = {}) {
        this.key = seriesKey(series);
        this.series = Object.freeze({ ...series });
        this.tickSize = tickDefinition(tickSize);
        this.index = new VolumeProfileIndex({ series: this.series, tickSize: this.tickSize, ...indexOptions });
        this.batches = new Map();
        this.liveMinutes = new Map();
        this.issues = [];
        this.normalizedMinutes = 0;
        this.disposed = false;
    }

    prepare(batch) {
        if (!batch || typeof batch.cacheKey !== 'string' || !batch.cacheKey
            || ![batch.startMs, batch.endMs].every(Number.isSafeInteger) || batch.startMs < 0 || batch.startMs >= batch.endMs
            || !Array.isArray(batch.minutes)) throw new Error('Invalid profile batch.');
        const old = this.batches.get(batch.cacheKey);
        if (old && old.startMs === batch.startMs && old.endMs === batch.endMs && old.rawMinutes === batch.minutes) return old;
        const reusable = old && old.startMs === batch.startMs && old.endMs === batch.endMs;
        const memo = reusable ? old.memo : new WeakMap();
        const minutes = new Map();
        const session = { key: batch.cacheKey, startMs: batch.startMs, endMs: batch.endMs };
        for (const raw of batch.minutes) {
            let m = memo.get(raw);
            if (!m) {
                m = normalizeMinuteProfile(raw, { series: this.series, tickSize: this.tickSize, session });
                memo.set(raw, m);
                this.normalizedMinutes++;
            }
            if (minutes.has(m.minuteStartMs)) throw new Error('Duplicate minute inside one saved batch.');
            // Repeated fresh response objects with identical values reuse existing prefix buffers.
            const previous = reusable && old.minutes.get(m.minuteStartMs);
            if (previous && previous.revision === m.revision && previous.completeness === m.completeness && sameMinuteDistribution(previous, m)) {
                m = previous;
                memo.set(raw, m);
            }
            minutes.set(m.minuteStartMs, m);
        }
        return { cacheKey: batch.cacheKey, startMs: batch.startMs, endMs: batch.endMs, rawMinutes: batch.minutes, memo, minutes };
    }

    commit(candidate, force = false) {
        if (!force && candidate.size === this.batches.size && [...candidate].every(([key, value]) => this.batches.get(key) === value)) return;
        const owners = new Map(), conflicts = new Map();
        let retainedMinutes = 0, retainedLevels = 0;
        for (const b of candidate.values()) {
            retainedMinutes += b.minutes.size;
            for (const m of b.minutes.values()) retainedLevels += m.tickIndexes.length;
        }
        // Count duplicate/conflicting representations too: quarantined data still occupies memory.
        if (candidate.size > 64 || retainedMinutes > this.index.maxMinutes || retainedLevels > this.index.maxPriceLevels) throw new Error('Volume store budget exceeded; narrow the retained range.');
        for (const b of [...candidate.values()].sort((a, b) => a.cacheKey.localeCompare(b.cacheKey))) {
            for (const [time, m] of b.minutes) {
                if (conflicts.has(time)) { conflicts.get(time).push(b.cacheKey); continue; }
                const previous = owners.get(time);
                if (!previous) owners.set(time, m);
                else if (!sameMinuteDistribution(previous, m)) {
                    owners.delete(time);
                    conflicts.set(time, [previous.sessionKey, m.sessionKey]);
                }
            }
        }
        // Versioned full live snapshots own overlapping minutes, including late saved responses.
        for (const [time, m] of this.liveMinutes) { owners.set(time, m); conflicts.delete(time); }
        const removals = [...this.index.minutes.keys()].filter(t => !owners.has(t));
        const upserts = [...owners.values()].filter(m => this.index.minutes.get(m.minuteStartMs) !== m);
        this.index.applyChanges({ upserts, removals });
        this.index.flush();
        this.batches = candidate;
        this.issues = [...conflicts].map(([minuteStartMs, cacheKeys]) => ({ minuteStartMs, cacheKeys, reason: 'conflicting-unversioned-minutes' }));
    }

    // Authoritative retained-batch snapshot: omitted batches are evicted from the index too.
    setBatches(batches) {
        if (this.disposed) throw new Error('Volume store disposed.');
        if (!Array.isArray(batches)) throw new Error('Expected saved batches.');
        const candidate = new Map();
        for (const b of batches) {
            if (candidate.has(b.cacheKey)) throw new Error('Duplicate batch identity.');
            candidate.set(b.cacheKey, this.prepare(b));
        }
        this.commit(candidate);
    }

    upsertBatch(batch) {
        if (this.disposed) throw new Error('Volume store disposed.');
        const candidate = new Map(this.batches);
        candidate.set(batch.cacheKey, this.prepare(batch));
        this.commit(candidate);
    }

    // Adapter for the Phase 1 transport cache. Call after data changes, never in draw().
    syncHistory(cache) {
        this.setBatches([...cache.batches.values()].filter(b => b.key === this.key));
    }

    removeBatch(cacheKey) {
        if (this.disposed) throw new Error('Volume store disposed.');
        const candidate = new Map(this.batches);
        candidate.delete(cacheKey);
        this.commit(candidate);
    }

    // Future live adapter can call this with a validated complete minute snapshot, not a volume delta.
    replaceMinute(cacheKey, raw) {
        const b = this.batches.get(cacheKey);
        if (!b) throw new Error('Load the owning session before replacing a minute.');
        if (!Number.isSafeInteger(raw.minuteStartMs) || raw.minuteEndMs !== raw.minuteStartMs + MINUTE_MS) throw new Error('Invalid minute snapshot.');
        this.upsertBatch({ cacheKey, startMs: b.startMs, endMs: b.endMs,
            minutes: [...b.rawMinutes.filter(m => m.minuteStartMs !== raw.minuteStartMs), { ...raw }] });
    }

    setLiveMinute(contract, raw) {
        if (this.disposed) return false;
        const start = raw.minuteStartMs;
        const sessionStart = Math.floor(start / 86400000) * 86400000;
        const m = normalizeMinuteProfile(raw, { series: this.series, tickSize: this.tickSize,
            session: { key: `live:${contract}:${sessionStart}`, startMs: sessionStart, endMs: sessionStart + 86400000 } });
        // Retain recovered minutes for the same 14-day horizon as historical requests.
        // No copying/scanning the retained map for each streamed minute.
        const newest = Math.max(this.liveNewest ?? start, start);
        const cutoff = newest - 14 * 86400000;
        if (start < cutoff) return false;
        const removals = [];
        const restores = [];
        const expired = [];
        if (this.liveOldest < cutoff) for (const time of this.liveMinutes.keys()) {
            if (time >= cutoff) continue;
            expired.push(time);
            const owners = [...this.batches.values()].map(b => b.minutes.get(time)).filter(Boolean);
            if (owners.length && owners.every(x => sameMinuteDistribution(x, owners[0]))) restores.push(owners[0]);
            else removals.push(time);
        }
        this.index.applyChanges({ upserts: [m, ...restores], removals });
        for (const time of expired) this.liveMinutes.delete(time);
        this.liveMinutes.set(start, m);
        this.liveNewest = newest;
        this.liveOldest = expired.length ? Math.min(...this.liveMinutes.keys()) : Math.min(this.liveOldest ?? start, start);
        // The chart flushes all pending block changes together in its scheduled update.
        return true;
    }

    clearLiveMinutes() {
        const previous = this.liveMinutes;
        const bounds = [this.liveNewest, this.liveOldest];
        this.liveMinutes = new Map();
        this.liveNewest = null; this.liveOldest = null;
        try { this.commit(new Map(this.batches), true); }
        catch (error) { this.liveMinutes = previous; [this.liveNewest, this.liveOldest] = bounds; throw error; }
    }

    query(options) {
        if (this.disposed) throw new Error('Volume store disposed.');
        return this.index.query(options);
    }

    createWindow() {
        if (this.disposed) throw new Error('Volume store disposed.');
        return this.index.createWindow();
    }

    stats() { return { ...this.index.stats(), batches: this.batches.size, normalizedMinutes: this.normalizedMinutes, conflicts: this.issues.length }; }

    dispose() {
        this.index.clear(); this.batches.clear(); this.liveMinutes.clear(); this.issues = []; this.disposed = true;
    }
}
