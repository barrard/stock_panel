import { MINUTE_MS, intersects, minuteRange } from './historyIntervals';
import { aggregateProfiles, prefixProfile, profileBytes, rangeVolumes, safeAdd, validateTickRanges } from './profileMath';

// Optional one-viewport accumulator. All aggregation happens in setRange()/index.flush(), never query().
export default class VolumeProfileWindow {
    constructor(index) {
        this.index = index;
        this.prices = new Map();
        this.profile = prefixProfile([], [], [], []);
        this.counters = { fullRebuilds: 0, smallPans: 0, addedMinutes: 0, removedMinutes: 0, correctionUpdates: 0 };
        this.disposed = false;
        index.windows.add(this);
    }

    check() {
        if (this.disposed) throw new Error('Volume window disposed.');
        if (this.index.dirty.size) throw new Error('Flush volume index updates before using a window.');
    }

    accumulate(m, sign) {
        for (let i = 0; i < m.tickIndexes.length; i++) {
            const tick = m.tickIndexes[i], row = this.prices.get(tick) || [0, 0, 0];
            for (const [j, field] of ['bidPrefix', 'askPrefix', 'unclassifiedPrefix'].entries()) {
                const v = m[field][i + 1] - m[field][i];
                row[j] = safeAdd(row[j], sign * v);
            }
            if (row.some(Boolean)) this.prices.set(tick, row); else this.prices.delete(tick);
        }
    }

    rebuildPrefix() {
        const ticks = [...this.prices.keys()].sort((a, b) => a - b);
        this.profile = prefixProfile(ticks, ticks.map(t => this.prices.get(t)[0]), ticks.map(t => this.prices.get(t)[1]), ticks.map(t => this.prices.get(t)[2]));
    }

    setRange(startMs, endMs) {
        this.check();
        const range = minuteRange(startMs, endMs), previous = this.range;
        if (previous && previous[0] === range[0] && previous[1] === range[1]) return;
        const movement = previous ? Math.abs(range[0] - previous[0]) + Math.abs(range[1] - previous[1]) : Infinity;
        if (previous && intersects(previous, range) && movement <= 4 * this.index.blockMinutes * MINUTE_MS) {
            const remove = (a, b) => this.index.visitMinutes(a, b, m => { this.accumulate(m, -1); this.counters.removedMinutes++; });
            const add = (a, b) => this.index.visitMinutes(a, b, m => { this.accumulate(m, 1); this.counters.addedMinutes++; });
            if (range[0] > previous[0]) remove(previous[0], range[0]);
            if (range[1] < previous[1]) remove(range[1], previous[1]);
            if (range[0] < previous[0]) add(range[0], previous[0]);
            if (range[1] > previous[1]) add(previous[1], range[1]);
            this.rebuildPrefix();
            this.counters.smallPans++;
        } else {
            this.profile = aggregateProfiles(this.index.units(range).profiles);
            this.prices.clear();
            this.accumulate(this.profile, 1);
            this.counters.fullRebuilds++;
        }
        this.range = range;
    }

    // Called once after a group of canonical updates and dirty-block rebuilds.
    updateMinutes(changes) {
        if (!this.range || this.disposed) return;
        const relevant = changes.filter(c => c.time >= this.range[0] && c.time < this.range[1]);
        if (!relevant.length) return;
        for (const c of relevant) if (c.old) this.accumulate(c.old, -1);
        for (const c of relevant) if (c.next) this.accumulate(c.next, 1);
        this.rebuildPrefix();
        this.counters.correctionUpdates++;
    }

    query({ ranges }) {
        this.check();
        if (!this.range) throw new Error('Set the visible volume window before querying.');
        validateTickRanges(ranges);
        return { requested: [...this.range], values: ranges.map(([low, high]) => {
            const [bid, ask, unclassified] = rangeVolumes(this.profile, low, high);
            return { bid, ask, unclassified, total: safeAdd(safeAdd(bid, ask), unclassified), delta: ask - bid };
        }) };
    }

    stats() { return { ...this.counters, prices: this.prices.size, typedArrayBytes: profileBytes(this.profile) }; }
    dispose() {
        this.index.windows.delete(this);
        this.prices.clear(); this.profile = prefixProfile([], [], [], []); this.range = null; this.disposed = true;
    }
}
