import { Graphics, Container, Text, TextStyle } from "pixi.js";

export const GEX_METRICS = [
    { value: "gex", label: "GEX" },
    { value: "volume", label: "Vol" },
    { value: "oi", label: "OI" },
];

export const GEX_SIDES = [
    { value: "net", label: "Net" },
    { value: "calls", label: "Calls" },
    { value: "puts", label: "Puts" },
];

const FIELD = { gex: "gex", volume: "totalVolume", oi: "openInterest" };

const GREEN = 0x22c55e;
const RED = 0xef4444;
const NEUTRAL = 0xa78bfa;
const FLIP = 0xf59e0b;

const MAX_LINE_WIDTH = 8;
const LABEL_COUNT = 3; // largest visible strikes get a value label

const compact = (n) => {
    const abs = Math.abs(n);
    if (abs >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
    return `${Math.round(n)}`;
};

/**
 * Latest-snapshot strike lines for the SPY chart, one horizontal line per strike.
 *
 * Line thickness/opacity = selected metric's size relative to the largest visible strike.
 * GEX is colored by sign (green positive, red negative); volume/OI by side. With GEX + Net,
 * also labels the call wall (largest positive net GEX), put wall (most negative) and draws
 * the zero-gamma flip interpolated between the two strikes nearest spot where net GEX
 * changes sign.
 */
export default class DrawGexStrikes {
    constructor(pixiDataRef, layer = 0) {
        this.pixiDataRef = pixiDataRef;
        this.layer = layer;
        this.gex = null;
        this.metric = "gex";
        this.side = "net";
        this.labels = []; // reused Text pool
        this.initContainer();
    }

    initContainer() {
        this.container = new Container();
        this.gfx = new Graphics();
        this.container.addChild(this.gfx);
        this.statusText = new Text("", new TextStyle({ fontFamily: "Arial", fontSize: 11, fill: 0xaaaaaa }));
        this.statusText.x = 4;
        this.statusText.y = 4;
        this.container.addChild(this.statusText);
        this.pixiDataRef.current.addToLayer(this.layer, this.container);
    }

    cleanup() {
        if (this.container) {
            this.pixiDataRef?.current?.removeFromLayer?.(this.layer, this.container);
            if (!this.container.destroyed) this.container.destroy({ children: true });
            this.container = null;
            this.labels = [];
        }
    }

    setData(gex, { metric = "gex", side = "net" } = {}) {
        this.gex = gex;
        this.metric = metric;
        this.side = side;
    }

    valueFor(row) {
        const field = FIELD[this.metric];
        const call = row.call?.[field];
        const put = row.put?.[field];
        if (this.side === "calls") return call ?? null;
        if (this.side === "puts") return put ?? null;
        if (call == null && put == null) return null;
        return (call || 0) + (put || 0);
    }

    colorFor(value) {
        if (this.metric === "gex") return value >= 0 ? GREEN : RED;
        if (this.side === "calls") return GREEN;
        if (this.side === "puts") return RED;
        return NEUTRAL;
    }

    label(i, text, x, y, color) {
        let t = this.labels[i];
        if (!t) {
            t = new Text("", new TextStyle({ fontFamily: "Arial", fontSize: 11, stroke: 0x000000, strokeThickness: 2 }));
            this.labels[i] = t;
            this.container.addChild(t);
        }
        t.text = text;
        t.style.fill = color;
        t.x = x;
        t.y = y;
        t.visible = true;
        return t;
    }

    // Zero-gamma flip: where per-strike net GEX changes sign, nearest spot
    gammaFlip(strikes, spot) {
        let best = null;
        for (let i = 1; i < strikes.length; i++) {
            const a = strikes[i - 1];
            const b = strikes[i];
            if (a.value === 0 || Math.sign(a.value) === Math.sign(b.value)) continue;
            const level = a.strike + ((b.strike - a.strike) * -a.value) / (b.value - a.value);
            if (best === null || Math.abs(level - spot) < Math.abs(best - spot)) best = level;
        }
        return best;
    }

    drawAll() {
        if (!this.container) return; // cleaned up
        const chart = this.pixiDataRef.current;
        if (!chart?.priceScale) return;
        // A chart resize runs clearStage(), which destroys every layer along with our
        // container, then re-inits fresh layers - rebuild onto those.
        if (this.container.destroyed) {
            this.labels = [];
            this.initContainer();
        }

        this.gfx.clear();
        this.labels.forEach((t) => (t.visible = false));

        const gex = this.gex;
        const metricLabel = GEX_METRICS.find((m) => m.value === this.metric)?.label;
        const sideLabel = GEX_SIDES.find((s) => s.value === this.side)?.label;
        if (!gex || gex.status === "loading") {
            this.statusText.text = "GEX: loading 0DTE chain…";
            return;
        }
        if (gex.status !== "live") {
            this.statusText.text = `GEX: no chain data for ${gex.expiration || "today"}`;
            return;
        }
        const asOf = gex.asOf ? new Date(gex.asOf).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour12: false }) : "-";
        this.statusText.text = `GEX 0DTE ${gex.expiration} · ${metricLabel} ${sideLabel} · ${asOf}`;

        const priceScale = chart.priceScale;
        const [lo, hi] = priceScale.domain();
        const chartWidth = chart.width - (chart.margin.left + chart.margin.right);

        const strikes = gex.strikes.map((row) => ({ strike: row.strike, value: this.valueFor(row) })).filter((s) => s.value != null);
        const visible = strikes.filter((s) => s.strike >= lo && s.strike <= hi && s.value !== 0);
        const maxAbs = visible.reduce((max, s) => Math.max(max, Math.abs(s.value)), 0);
        if (!maxAbs) return;

        visible.forEach((s) => {
            const ratio = Math.abs(s.value) / maxAbs;
            const y = priceScale(s.strike);
            this.gfx.lineStyle(1 + (MAX_LINE_WIDTH - 1) * ratio, this.colorFor(s.value), 0.15 + 0.65 * ratio);
            this.gfx.moveTo(0, y);
            this.gfx.lineTo(chartWidth, y);
        });

        // Value labels on the biggest strikes, plus walls for the net GEX view
        const isNetGex = this.metric === "gex" && this.side === "net";
        const tags = new Map();
        [...visible]
            .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
            .slice(0, LABEL_COUNT)
            .forEach((s) => tags.set(s.strike, s));
        let callWall = null;
        let putWall = null;
        if (isNetGex) {
            strikes.forEach((s) => {
                if (s.value > 0 && (!callWall || s.value > callWall.value)) callWall = s;
                if (s.value < 0 && (!putWall || s.value < putWall.value)) putWall = s;
            });
            [callWall, putWall].forEach((s) => s && s.strike >= lo && s.strike <= hi && tags.set(s.strike, s));
        }

        let i = 0;
        tags.forEach((s) => {
            const prefix = s === callWall ? "▲ Call wall " : s === putWall ? "▼ Put wall " : "";
            const value = this.metric === "gex" ? `${s.value >= 0 ? "+" : "-"}$${compact(Math.abs(s.value))}` : compact(s.value);
            this.label(i++, `${prefix}${s.strike} · ${value}`, 4, priceScale(s.strike) - 15, this.colorFor(s.value));
        });

        if (isNetGex && gex.underlyingPrice) {
            const flip = this.gammaFlip(strikes, gex.underlyingPrice);
            if (flip !== null && flip >= lo && flip <= hi) {
                const y = priceScale(flip);
                this.gfx.lineStyle(1.5, FLIP, 0.9);
                for (let x = 0; x < chartWidth; x += 10) {
                    this.gfx.moveTo(x, y);
                    this.gfx.lineTo(Math.min(x + 6, chartWidth), y);
                }
                this.label(i++, `γ flip ${flip.toFixed(2)}`, chartWidth - 90, y - 15, FLIP);
            }
        }
    }
}
