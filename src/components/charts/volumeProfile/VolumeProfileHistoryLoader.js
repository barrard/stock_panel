import { MINUTE_MS, minuteRange, seriesKey } from './historyIntervals';

// Debounced viewport lifecycle. Integrate with chart/indicator notifications in Phase 4.
export default class VolumeProfileHistoryLoader {
    constructor({ cache, onChange, debounceMs = 100, prefetchMs = 30 * MINUTE_MS, boundaryMs = 5 * MINUTE_MS, ownsCache = false }) {
        if (!cache || typeof onChange !== 'function') throw new Error('History loader requires a cache and onChange callback.');
        Object.assign(this, { cache, onChange, debounceMs, prefetchMs, boundaryMs, ownsCache });
        this.generation = 0;
        this.disposed = false;
    }

    setViewport(series, startMs, endMs) {
        if (this.disposed) return;
        seriesKey(series);
        const range = minuteRange(startMs, endMs);
        const generation = ++this.generation;
        clearTimeout(this.timer);
        this.cache.pin(this, series, ...range);
        // A shared cache keeps requests alive for its other consumers. Owned caches can abort obsolete work.
        if (this.ownsCache) this.cache.cancelUnpinned();
        this.current = { series, range };
        this.publish(generation, { loading: true, error: null });
        this.timer = setTimeout(async () => {
            try {
                await this.cache.ensure(series, ...range);
                this.publish(generation, { loading: false, error: null });
                if (!this.disposed && generation === this.generation) this.prefetch(series, range, generation);
            } catch (error) { this.publish(generation, { loading: false, error }); }
        }, this.debounceMs);
    }

    publish(generation, state) {
        if (!this.disposed && generation === this.generation) {
            const { series, range } = this.current;
            this.onChange({ ...this.cache.read(series, ...range), ...state });
        }
    }

    prefetch(series, range, generation) {
        if (this.prefetchMs <= 0) return;
        const snapshot = this.cache.read(series, ...range);
        const batches = [...this.cache.batches.values()].filter(b => b.key === seriesKey(series)
            && b.startMs < range[1] && b.endMs > range[0]);
        if (!snapshot.coverage.queryComplete || !batches.length) return;
        const first = Math.min(...batches.map(b => b.startMs));
        const last = Math.max(...batches.map(b => b.endMs));
        if (range[0] - first <= this.boundaryMs && first > 0) {
            this.cache.ensure(series, Math.max(0, first - this.prefetchMs), first)
                .then(() => this.publish(generation, { loading: false, error: null }))
                .catch(prefetchError => this.publish(generation, { loading: false, error: null, prefetchError }));
        }
        if (last - range[1] <= this.boundaryMs) {
            this.cache.ensure(series, last, last + this.prefetchMs)
                .then(() => this.publish(generation, { loading: false, error: null }))
                .catch(prefetchError => this.publish(generation, { loading: false, error: null, prefetchError }));
        }
    }

    clearViewport() {
        this.generation++;
        clearTimeout(this.timer);
        this.cache.unpin(this);
        if (this.ownsCache) this.cache.cancelUnpinned();
        this.current = null;
    }

    dispose() {
        this.disposed = true;
        this.generation++;
        clearTimeout(this.timer);
        this.cache.unpin(this);
        if (this.ownsCache) this.cache.dispose();
    }
}
