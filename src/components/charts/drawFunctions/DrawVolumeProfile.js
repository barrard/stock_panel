import createHistoryLoader from '../volumeProfile/createVolumeProfileHistoryLoader';
import VolumeProfileLive from '../volumeProfile/VolumeProfileLive';
import VolumeProfileStore from '../volumeProfile/VolumeProfileStore';
import { createVolumeProfileBinPlan, queryVolumeProfileBins } from '../volumeProfile/volumeProfileBins';
import { normalizeVolumeProfileOptions } from '../volumeProfile/volumeProfileOptions';
import { PROFILE_TICK_SIZES, profileViewport } from '../volumeProfile/profileViewport';
import VolumeProfileRenderer from './VolumeProfileRenderer';

// Per-chart history/index lifetime. The chart draw callback only schedules work;
// history normalization, visible-window updates and bin queries run outside chart.draw().
export default class DrawVolumeProfile {
    constructor(chart, { series, options, socket, contract, createLoader = createHistoryLoader,
        createRenderer = c => new VolumeProfileRenderer(c),
        // Browser methods require Window as their receiver, even when stored on this instance.
        schedule = callback => window.requestAnimationFrame(callback),
        cancel = frame => window.cancelAnimationFrame(frame) } = {}) {
        Object.assign(this, { chart, series, schedule, cancel });
        this.options = normalizeVolumeProfileOptions(options);
        this.historyVersion = 0;
        this.optionsVersion = 0;
        this.renderer = createRenderer(chart);
        this.rows = [];
        this.tickSize = PROFILE_TICK_SIZES[series.symbol];
        if (this.tickSize) {
            this.store = new VolumeProfileStore({ series, tickSize: this.tickSize });
            this.window = this.store.createWindow();
            this.loader = createLoader({ onChange: snapshot => {
                if (this.disposed) return;
                this.snapshot = snapshot;
                this.historyDirty = true;
                this.historyVersion++;
                // setViewport publishes synchronously; the current update consumes that snapshot.
                if (!this.updating) this.drawVolumeProfile();
            } });
        }
        if (this.tickSize && socket && contract) {
            this.live = new VolumeProfileLive({ socket, series, contract, store: this.store, onChange: change => this.onLiveChange(change) });
        }
        this.drawVolumeProfile();
    }

    onLiveChange(change) {
        if (this.disposed) return;
        const viewport = profileViewport(this.chart);
        // Historical viewports retain live contributions without recalculating an unaffected view.
        if (change && (!viewport.range || change.minuteStartMs < viewport.range[0]
            || change.minuteStartMs >= viewport.range[1])) return;
        this.historyVersion++;
        if (this.settleTimer != null) {
            // Data arrival must not postpone the user's pan/zoom settling deadline.
            this.requestKey = this.viewportKey(viewport);
            return;
        }
        // The server already limits live snapshots to 500 ms. A 1000 ms trailing viewport
        // delay would otherwise starve live drawing indefinitely on an active feed.
        this.queueUpdate(true);
    }

    setOptions(options) {
        this.options = normalizeVolumeProfileOptions({ ...this.options, ...options });
        this.optionsVersion++;
        this.queueUpdate(true);
    }

    // Registered under a unique key in the existing chart draw lifecycle.
    drawVolumeProfile() {
        this.queueUpdate();
    }

    queueUpdate(immediate = false) {
        if (this.disposed) return;
        const viewport = profileViewport(this.chart);
        const destroyed = this.renderer.container?.destroyed;
        const key = this.viewportKey(viewport);
        // Crosshair notifications must neither schedule work nor postpone a pending viewport update.
        if (key === this.requestKey && !destroyed) return;
        this.requestKey = key;
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
        if (this.hasUpdated && !immediate && !destroyed && this.options.updateDelayMs > 0) {
            if (this.frame != null) this.cancel(this.frame);
            this.frame = null;
            this.settleTimer = setTimeout(() => {
                this.settleTimer = null;
                this.scheduleUpdate();
            }, this.options.updateDelayMs);
        } else this.scheduleUpdate();
    }

    scheduleUpdate() {
        if (this.disposed || this.frame != null) return;
        this.frame = this.schedule(() => {
            this.frame = null;
            if (!this.disposed) {
                this.hasUpdated = true;
                this.updating = true;
                try { this.update(); }
                finally {
                    this.updating = false;
                    this.requestKey = this.viewportKey(profileViewport(this.chart));
                }
            }
        });
    }

    render(...args) {
        return this.renderer.render(...args);
    }

    viewportKey(viewport) {
        return JSON.stringify([viewport, this.chart.priceScale.range(), this.historyVersion, this.optionsVersion]);
    }

    message() {
        const prefix = `Volume profile · ${this.series.symbol} root${this.live ? ` + live ${this.live.contract}` : ' · saved history'}`;
        const live = this.live;
        if (live && live.state !== 'synced') {
            const state = { connecting: 'Connecting live data…', syncing: 'Synchronizing live data…',
                disconnected: 'Live disconnected; saved data retained.', error: 'Live data incomplete; retrying.',
                unavailable: 'Live feed unavailable for this contract.' }[live.state] || 'Live data unconfirmed.';
            return `${prefix} · ${state}`;
        }
        if (this.snapshot?.error) return `${prefix} · Could not load history; pan or toggle to retry.`;
        if (this.snapshot?.loading) return `${prefix} · Loading…`;
        if (!this.snapshot?.minutes?.length && !this.store.liveMinutes.size) return `${prefix} · No saved volume in view.`;
        if (this.store.issues.length || this.snapshot?.issues?.length) return `${prefix} · Partial data (source issues).`;
        if (this.snapshot?.coverage?.unconfirmedIntervals?.length) return `${prefix} · Partial time coverage.`;
        return `${prefix} · ${live ? 'Live active minute provisional; historical completeness unverified.' : 'Completeness unverified.'}`;
    }

    update() {
        const reattached = this.renderer.ensureAttached();
        if (!this.tickSize) {
            this.render([], null, this.options, 'Volume profile is available for ES, CL and ZN.');
            return;
        }
        const viewport = profileViewport(this.chart);
        if (viewport.message) {
            // Cancel obsolete loads without disposing the reusable store/index.
            if (this.timeKey != null) {
                this.loader.clearViewport();
            }
            this.timeKey = null; this.binKey = null; this.paintKey = null; this.rows = []; this.snapshot = null;
            this.render([], null, this.options, `Volume profile · ${viewport.message}`);
            return;
        }
        const timeKey = viewport.range.join(':');
        const timeChanged = this.timeKey !== timeKey;
        try {
            if (timeChanged) {
                this.timeKey = timeKey;
                // Immediately publishes a cache snapshot; network requests remain debounced.
                this.loader.setViewport(this.series, ...viewport.range);
            }
            if (this.historyDirty) {
                this.historyDirty = false;
                this.dataError = null;
                this.store.syncHistory(this.loader.cache);
            }
            if (this.dataError) throw this.dataError;
            this.store.index.flush();
            const generation = this.store.index.generation;
            const binKey = JSON.stringify([timeKey, generation, viewport.priceBounds, this.options.binMode, this.options.binCount]);
            if (binKey !== this.binKey) {
                this.window.setRange(...viewport.range);
                const plan = createVolumeProfileBinPlan({ priceBounds: viewport.priceBounds, tickSize: this.tickSize, ...this.options });
                this.rows = queryVolumeProfileBins(this.window, plan);
                this.binKey = binKey;
            }
            const message = this.message();
            const paintKey = JSON.stringify([binKey, viewport.width, viewport.height, this.chart.priceScale.range(), this.options, message]);
            if (reattached || paintKey !== this.paintKey) {
                this.render(this.rows, viewport, this.options, message);
                this.paintKey = paintKey;
            }
        } catch (error) {
            this.dataError = error;
            this.rows = []; this.binKey = null; this.paintKey = null;
            this.render([], null, this.options, 'Volume profile · Could not prepare volume data. Try a smaller range.');
        }
    }

    cleanup() {
        if (this.disposed) return;
        this.disposed = true;
        clearTimeout(this.settleTimer);
        if (this.frame != null) this.cancel(this.frame);
        this.frame = null;
        this.live?.dispose();
        this.loader?.dispose();
        this.store?.dispose();
        this.renderer.cleanup();
        this.rows = []; this.snapshot = null; this.chart = null;
    }
}
