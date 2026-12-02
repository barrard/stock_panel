import { DAY_MS, MINUTE_MS } from './historyIntervals';

let consumer = 0;
// Whole-minute snapshots replace contributions. History can arrive later without replacing
// this live overlay. Subscription listeners are installed before requesting the room.
export default class VolumeProfileLive {
    constructor({ socket, series, contract, store, onChange, now = Date.now }) {
        Object.assign(this, { socket, series, contract, store, onChange, now });
        this.id = ++consumer;
        this.requestNumber = 0;
        this.revisions = new Map();
        this.retiredEpochs = new Set();
        this.state = 'connecting';
        this.handleMinute = message => this.receive(message);
        this.handleState = message => this.receiveState(message);
        this.handleConnect = () => this.synchronize();
        this.handleDisconnect = () => {
            clearTimeout(this.retry); this.retry = null;
            this.state = 'disconnected';
            this.onChange();
        };
        socket.on('volumeProfileMinute', this.handleMinute);
        socket.on('volumeProfileState', this.handleState);
        socket.on('connect', this.handleConnect);
        socket.on('disconnect', this.handleDisconnect);
        this.release = socket.subscribe('volumeProfile', this.params());
        if (socket.connected && this.state !== 'syncing') this.synchronize();
    }
    params() { return { symbol: this.series.symbol, exchange: this.series.exchange, contract: this.contract }; }
    matches(m) {
        return m?.schemaVersion === 1 && m.symbol === this.series.symbol && m.exchange === this.series.exchange
            && m.contract === this.contract && typeof m.streamEpoch === 'string' && m.streamEpoch.length <= 100
            && (!m.requestId || m.requestId === this.requestId);
    }
    epoch(m) {
        if (m.streamEpoch === this.streamEpoch) return true;
        if (this.retiredEpochs.has(m.streamEpoch)) return false;
        if (this.streamEpoch) {
            this.retiredEpochs.add(this.streamEpoch);
            if (this.retiredEpochs.size > 16) this.retiredEpochs.delete(this.retiredEpochs.values().next().value);
            this.store.clearLiveMinutes();
            this.revisions.clear();
            // Clearing the overlay also discards the unsaved session. Recover it again,
            // rather than resuming from a watermark whose contributions no longer exist.
            this.completedThroughMs = undefined;
        }
        this.streamEpoch = m.streamEpoch;
        return true;
    }
    synchronize() {
        if (this.disposed) return;
        clearTimeout(this.retry);
        this.retry = null;
        const end = Math.floor(this.now() / MINUTE_MS) * MINUTE_MS;
        // MongoDB contains completed session chunks. A fresh chart needs the entire
        // in-progress session, which can be much older than the server's retained tail.
        const startMs = Math.max(0, end - 14 * DAY_MS, this.completedThroughMs === undefined
            ? end - DAY_MS : this.completedThroughMs - 2 * MINUTE_MS);
        this.requestId = `vp-${this.id}-${++this.requestNumber}`;
        this.state = 'syncing';
        this.invalidDuringSync = false;
        this.socket.emit('volumeProfile:sync', { ...this.params(), startMs, requestId: this.requestId });
        this.onChange();
    }
    receiveState(m) {
        const oldEpoch = this.streamEpoch;
        if (this.disposed || !this.matches(m) || !this.epoch(m)) return;
        if (m.state === 'reconciled') {
            if (this.state === 'synced' && Number.isSafeInteger(m.completedThroughMs)) {
                this.completedThroughMs = Math.max(this.completedThroughMs ?? 0, m.completedThroughMs);
            }
            return;
        }
        if (m.state === 'needsSync' && !oldEpoch && this.state === 'syncing') return;
        if (m.state === 'needsSync') { this.synchronize(); return; }
        this.state = m.state === 'synced' && this.invalidDuringSync ? 'error' : m.state;
        if (this.state === 'synced' && Number.isSafeInteger(m.completedThroughMs)) this.completedThroughMs = m.completedThroughMs;
        if (this.state === 'error' && !this.retry) {
            this.retry = setTimeout(() => { this.retry = null; this.synchronize(); }, 30000);
        }
        this.onChange();
    }
    receive(m) {
        if (this.disposed || !this.matches(m) || !this.epoch(m)) return;
        if (!Number.isSafeInteger(m.revision) || m.revision < 1 || !Number.isSafeInteger(m.minuteStartMs)
            || m.minuteStartMs > this.now() + MINUTE_MS || m.minuteStartMs < Math.floor(this.now() / MINUTE_MS) * MINUTE_MS - 14 * DAY_MS) return;
        const previous = this.revisions.get(m.minuteStartMs);
        if (previous && (previous.revision >= m.revision || (previous.authoritative && m.authoritative !== true))) return;
        try {
            if (this.store.setLiveMinute(this.contract, m)) {
                this.revisions.set(m.minuteStartMs, { revision: m.revision, authoritative: m.authoritative === true });
                // Revision bookkeeping follows the store's bounded overlay, including pruned entries.
                if (this.revisions.size > this.store.liveMinutes.size + 256) {
                    for (const t of this.revisions.keys()) if (!this.store.liveMinutes.has(t)) this.revisions.delete(t);
                }
                this.onChange({ minuteStartMs: m.minuteStartMs });
            }
        } catch (error) {
            this.state = 'error';
            this.invalidDuringSync = true;
            this.onChange();
        }
    }
    dispose() {
        if (this.disposed) return;
        this.disposed = true;
        clearTimeout(this.retry);
        this.release?.();
        this.socket.off('volumeProfileMinute', this.handleMinute);
        this.socket.off('volumeProfileState', this.handleState);
        this.socket.off('connect', this.handleConnect);
        this.socket.off('disconnect', this.handleDisconnect);
        this.revisions.clear();
    }
}
