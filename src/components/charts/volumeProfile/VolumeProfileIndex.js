import { MINUTE_MS, intersects, minuteRange, seriesKey } from './historyIntervals';
import { isNormalizedMinute, tickDefinition } from './normalizeMinuteProfile';
import VolumeProfileWindow from './VolumeProfileWindow';
import { aggregateProfiles, lowerBound, profileBytes, rangeVolumes, safeAdd, validateTickRanges } from './profileMath';

// Canonical minute and block buffers are internal, immutable by convention. Query outputs are copies.
export default class VolumeProfileIndex {
    constructor({ series, tickSize, blockMinutes = 32, maxMinutes = 30000, maxPriceLevels = 500000, maxCachedQueries = 16 } = {}) {
        this.seriesKey = seriesKey(series);
        this.tickSize = tickDefinition(tickSize);
        if (![blockMinutes, maxMinutes, maxPriceLevels, maxCachedQueries].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid index limits.');
        Object.assign(this, { blockMinutes, maxMinutes, maxPriceLevels, maxCachedQueries });
        this.minutes = new Map();
        this.windows = new Set();
        this.pendingChanges = new Map();
        this.blocks = new Map();
        this.dirty = new Set();
        this.orderedBlocks = [];
        this.blockMaxEnds = [];
        this.cache = new Map();
        this.levels = 0;
        this.total = 0;
        this.generation = 0;
        this.counters = { blockBuilds: 0, planBuilds: 0, cacheHits: 0 };
    }

    blockKey(m) {
        return JSON.stringify([m.sessionKey, m.sessionStartMs, m.sessionEndMs,
            Math.floor((m.minuteStartMs - m.sessionStartMs) / (this.blockMinutes * MINUTE_MS))]);
    }

    // Validate the entire update before touching index state. Replacements are complete snapshots.
    applyChanges({ upserts = [], removals = [] } = {}) {
        const changes = new Map();
        for (const time of removals) {
            if (!Number.isSafeInteger(time) || time < 0 || time % MINUTE_MS) throw new Error('Invalid minute removal key.');
            if (this.minutes.has(time)) changes.set(time, null);
        }
        const seen = new Set();
        for (const m of upserts) {
            if (!isNormalizedMinute(m) || m.seriesKey !== this.seriesKey
                || m.tickSize.numerator !== this.tickSize.numerator || m.tickSize.denominator !== this.tickSize.denominator) throw new Error('Incompatible canonical minute.');
            if (seen.has(m.minuteStartMs)) throw new Error('Duplicate minute upsert.');
            seen.add(m.minuteStartMs);
            if (this.minutes.get(m.minuteStartMs) !== m) changes.set(m.minuteStartMs, m);
            else changes.delete(m.minuteStartMs);
        }
        let size = this.minutes.size, levels = this.levels, total = this.total;
        // Subtract all replaced values first, so an otherwise valid batch cannot overflow transiently.
        for (const time of changes.keys()) {
            const old = this.minutes.get(time);
            if (old) { size--; levels -= old.tickIndexes.length; total -= old.total; }
        }
        for (const m of changes.values()) if (m) { size++; levels += m.tickIndexes.length; total = safeAdd(total, m.total); }
        if (size > this.maxMinutes || levels > this.maxPriceLevels) throw new Error('Volume index budget exceeded; narrow the retained range.');
        if (!changes.size) return false;
        for (const [time, m] of changes) {
            const old = this.minutes.get(time);
            const pending = this.pendingChanges.get(time);
            this.pendingChanges.set(time, { time, old: pending ? pending.old : old, next: m });
            if (old) {
                const key = this.blockKey(old), block = this.blocks.get(key);
                block.minutes.delete(time);
                this.dirty.add(key);
            }
            if (m) {
                const key = this.blockKey(m);
                if (!this.blocks.has(key)) this.blocks.set(key, { minutes: new Map() });
                this.blocks.get(key).minutes.set(time, m);
                this.minutes.set(time, m);
                this.dirty.add(key);
            } else this.minutes.delete(time);
        }
        this.levels = levels;
        this.total = total;
        this.generation++;
        const changedTimes = [...changes.keys()].sort((a, b) => a - b);
        const affected = range => {
            const pos = lowerBound(changedTimes, range[0]);
            return pos < changedTimes.length && changedTimes[pos] < range[1];
        };
        for (const [key, entry] of this.cache) if (affected(entry.range)) this.cache.delete(key);
        if (this.plan && affected(this.plan.range)) this.plan = null;
        return true;
    }

    // Call after a scheduled group of changes, outside a draw callback. Queries never rebuild blocks.
    flush() {
        if (!this.dirty.size) return;
        for (const key of this.dirty) {
            const block = this.blocks.get(key);
            if (!block.minutes.size) { this.blocks.delete(key); continue; }
            block.ordered = [...block.minutes.values()].sort((a, b) => a.minuteStartMs - b.minuteStartMs);
            block.startMs = block.ordered[0].minuteStartMs;
            block.endMs = block.ordered[block.ordered.length - 1].minuteEndMs;
            block.profile = aggregateProfiles(block.ordered);
            this.counters.blockBuilds++;
        }
        this.dirty.clear();
        this.orderedBlocks = [...this.blocks.values()].sort((a, b) => a.startMs - b.startMs);
        let maxEnd = 0;
        this.blockMaxEnds = this.orderedBlocks.map(b => { maxEnd = Math.max(maxEnd, b.endMs); return maxEnd; });
        for (const window of this.windows) window.updateMinutes([...this.pendingChanges.values()]);
        this.pendingChanges.clear();
    }

    units(range) {
        if (this.plan && this.plan.range[0] === range[0] && this.plan.range[1] === range[1]) return this.plan;
        const profiles = [];
        let blocks = 0, edgeMinutes = 0;
        // Prefix max ends also handle interleaved saved-window ownership safely.
        const first = lowerBound(this.blockMaxEnds, range[0] + 1);
        for (let i = first; i < this.orderedBlocks.length; i++) {
            const b = this.orderedBlocks[i];
            if (b.startMs >= range[1]) break;
            if (!intersects([b.startMs, b.endMs], range)) continue;
            if (b.startMs >= range[0] && b.endMs <= range[1]) { profiles.push(b.profile); blocks++; }
            else {
                for (let j = lowerBound(b.ordered, range[0], m => m.minuteStartMs);
                    j < b.ordered.length && b.ordered[j].minuteStartMs < range[1]; j++) {
                    profiles.push(b.ordered[j]); edgeMinutes++;
                }
            }
        }
        this.counters.planBuilds++;
        this.plan = { range, profiles, blocks, edgeMinutes };
        return this.plan;
    }

    visitMinutes(startMs, endMs, visitor) {
        if (this.dirty.size) throw new Error('Flush volume index updates before visiting minutes.');
        if (startMs >= endMs) return;
        const first = lowerBound(this.blockMaxEnds, startMs + 1);
        for (let i = first; i < this.orderedBlocks.length; i++) {
            const b = this.orderedBlocks[i];
            if (b.startMs >= endMs) break;
            if (b.endMs <= startMs) continue;
            for (let j = lowerBound(b.ordered, startMs, m => m.minuteStartMs);
                j < b.ordered.length && b.ordered[j].minuteStartMs < endMs; j++) visitor(b.ordered[j]);
        }
    }

    createWindow() { return new VolumeProfileWindow(this); }

    // Explicit half-open tick intervals only. Bin generation and pixel layout belong to later phases.
    query({ startMs, endMs, ranges }) {
        if (this.dirty.size) throw new Error('Flush volume index updates before querying.');
        const range = minuteRange(startMs, endMs);
        validateTickRanges(ranges);
        // Explicit infinity tokens avoid JSON null collisions in cache keys.
        const key = JSON.stringify([range, ranges.map(r => r.map(n => Number.isFinite(n) ? n : String(n)))]);
        let result = this.cache.get(key);
        if (result) { this.counters.cacheHits++; this.cache.delete(key); this.cache.set(key, result); }
        else {
            const plan = this.units(range);
            const values = ranges.map(([low, high]) => {
                const sum = [0, 0, 0];
                for (const p of plan.profiles) {
                    const v = rangeVolumes(p, low, high);
                    for (let side = 0; side < 3; side++) sum[side] = safeAdd(sum[side], v[side]);
                }
                return { bid: sum[0], ask: sum[1], unclassified: sum[2], total: safeAdd(safeAdd(sum[0], sum[1]), sum[2]), delta: sum[1] - sum[0] };
            });
            result = { range, values, blocks: plan.blocks, edgeMinutes: plan.edgeMinutes };
            this.cache.set(key, result);
            if (this.cache.size > this.maxCachedQueries) this.cache.delete(this.cache.keys().next().value);
        }
        return { requested: [...result.range], values: result.values.map(v => ({ ...v })),
            blocks: result.blocks, edgeMinutes: result.edgeMinutes };
    }

    stats() {
        let minuteBytes = 0, blockBytes = 0;
        for (const m of this.minutes.values()) minuteBytes += profileBytes(m);
        for (const b of this.blocks.values()) if (b.profile) blockBytes += profileBytes(b.profile);
        return { ...this.counters, generation: this.generation, minutes: this.minutes.size, priceLevels: this.levels,
            blocks: this.blocks.size, dirtyBlocks: this.dirty.size, cachedQueries: this.cache.size,
            minuteBytes, blockBytes, typedArrayBytes: minuteBytes + blockBytes };
    }

    clear() {
        for (const window of this.windows) window.dispose();
        this.pendingChanges.clear();
        this.minutes.clear(); this.blocks.clear(); this.dirty.clear(); this.cache.clear();
        this.orderedBlocks = []; this.blockMaxEnds = []; this.plan = null;
        this.levels = 0; this.total = 0; this.generation++;
    }
}
