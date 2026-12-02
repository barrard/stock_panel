import { Container, Graphics, Text } from 'pixi.js';

const colorNumber = color => parseInt(color.slice(1), 16);

// Three persistent Graphics batches (bid, ask, neutral), independent of retained minute count.
export default class VolumeProfileRenderer {
    constructor(chart) { this.chart = chart; this.ensureAttached(); }

    ensureAttached() {
        if (this.container && !this.container.destroyed) return false;
        this.container = new Container();
        this.graphics = [new Graphics(), new Graphics(), new Graphics()];
        this.graphics.forEach(g => this.container.addChild(g));
        this.label = new Text('', { fontFamily: 'Arial', fontSize: 11, fill: 0xd0d0d0 });
        this.label.position.set(6, 22);
        this.container.addChild(this.label);
        // Layer 2 shares the chart's plot mask and is below axes/crosshair/lower panes.
        this.chart.addToLayer(2, this.container);
        return true;
    }

    clear() { this.graphics.forEach(g => g.clear()); }

    // Receives computed rows only. No data fetch, indexing, sorting, or query belongs here.
    render(rows, viewport, options, message) {
        this.ensureAttached();
        this.clear();
        this.label.text = message;
        if (!viewport || !rows.length) return;
        const { width, height } = viewport;
        const colors = [options.bidColor, options.askColor, options.neutralColor].map(colorNumber);
        this.graphics.forEach((g, i) => g.beginFill(colors[i], options.opacity));
        let maximum = 0;
        for (const row of rows) maximum = Math.max(maximum, row.total);
        if (maximum > 0) {
            const scale = width * options.width / maximum;
            for (const row of rows) {
                const y1 = this.chart.priceScale(row.clippedPriceLow), y2 = this.chart.priceScale(row.clippedPriceHigh);
                const top = Math.max(0, Math.min(y1, y2)), bottom = Math.min(height, Math.max(y1, y2));
                if (!Number.isFinite(top) || !Number.isFinite(bottom) || bottom <= top || !row.total) continue;
                if (options.displayMode === 'bidAsk') {
                    let x = width - row.total * scale;
                    [row.bid, row.ask, row.unclassified].forEach((volume, i) => {
                        if (volume > 0) this.graphics[i].drawRect(x, top, volume * scale, bottom - top);
                        x += volume * scale;
                    });
                } else {
                    const delta = options.displayMode === 'delta';
                    const volume = delta ? Math.abs(row.delta) : row.total;
                    const side = delta ? (row.delta < 0 ? 0 : 1) : 2;
                    if (volume > 0) this.graphics[side].drawRect(width - volume * scale, top, volume * scale, bottom - top);
                }
            }
        }
        this.graphics.forEach(g => g.endFill());
    }

    cleanup() {
        if (this.container && !this.container.destroyed) {
            this.container.parent?.removeChild(this.container);
            this.container.destroy({ children: true });
        }
        this.container = null; this.graphics = []; this.label = null;
    }
}
