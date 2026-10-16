import { hasRunnerSides, hasChaserSides } from "../../hooks/runnerSides";
import { Container, Graphics, Text, TextStyle } from "pixi.js";

const MARKER_CONFIGS = {
	runner: { label: "Major Runner (legacy combined)", field: "majahRunnah", color: 0xffb74d, priceField: "high", offset: -14 },
	bid: { label: "Bids retreating", field: "majahRunnahBid", color: 0xef5350, priceField: "low", offset: 28 },
	ask: { label: "Offers retreating", field: "majahRunnahAsk", color: 0x66ff66, priceField: "high", offset: -14 },
	chaser: { label: "Majah Chasah (legacy combined)", field: "majahChasah", color: 0x4fc3f7, priceField: "low", offset: 14 },
	chaserBid: { label: "Bids chasing up", field: "majahChasahBid", color: 0x66ff66, priceField: "low", offset: 14 },
	chaserAsk: { label: "Offers chasing down", field: "majahChasahAsk", color: 0xef5350, priceField: "high", offset: -28 },
};
const TOOLTIP_STYLE = new TextStyle({ fontFamily: "Arial", fontSize: 11, fill: 0xffffff, lineHeight: 16 });

// The previous bar's MA20 contains exactly the 20 bars before this one. Reuse the
// liquidity hook's average so missing data and warmup follow the lower panel.
function getSpike(bar, previousBar, field) {
	const value = bar?.[`${field}Close`];
	const average = previousBar?.[`${field}MA20`];
	if (value == null || average == null) return null;
	const count = Number(value);
	const baseline = Number(average);
	if (!Number.isFinite(count) || !Number.isFinite(baseline) || baseline <= 0 || count < baseline * 10) return null;
	return { count, average: baseline, ratio: count / baseline };
}

export const getMajorRunnerSpike = (bar, previousBar) => getSpike(bar, previousBar, "majahRunnah");
export const getBidRetreatingSpike = (bar, previousBar) => getSpike(bar, previousBar, "majahRunnahBid");
export const getOfferRetreatingSpike = (bar, previousBar) => getSpike(bar, previousBar, "majahRunnahAsk");
export const getMajorChaserSpike = (bar, previousBar) => getSpike(bar, previousBar, "majahChasah");

export default class DrawMajorRunnerMarkers {
	constructor(chart, { kind = "runner" } = {}) {
		this.config = MARKER_CONFIGS[kind];
		this.chart = chart;
		this.graphics = new Graphics();
		this.labels = new Container();
		chart.addToLayer(6, this.graphics);
		chart.addToLayer(6, this.labels);
	}

	clearLabels() {
		if (this.labels.destroyed) return;
		this.labels.removeChildren().forEach((child) => child.destroy());
	}

	draw() {
		// Resizing rebuilds the chart's layers and destroys their old children.
		if (this.graphics.destroyed || this.labels.destroyed) {
			this.graphics = new Graphics();
			this.labels = new Container();
			this.chart.addToLayer(6, this.graphics);
			this.chart.addToLayer(6, this.labels);
		}
		this.graphics.clear();
		this.clearLabels();
		const { ohlcDatas = [], slicedData = [], sliceStart, xScale, priceScale, mainChartContainerHeight: height } = this.chart;
		const markers = [];
		slicedData.forEach((bar, index) => {
			const absoluteIndex = sliceStart + index;
			// Ignore projected/fake bars beyond the loaded history.
			if (absoluteIndex >= ohlcDatas.length) return;
			const configs = this.config === MARKER_CONFIGS.runner && hasRunnerSides(bar)
				? [MARKER_CONFIGS.bid, MARKER_CONFIGS.ask]
				: this.config === MARKER_CONFIGS.chaser && hasChaserSides(bar)
					? [MARKER_CONFIGS.chaserBid, MARKER_CONFIGS.chaserAsk] : [this.config];
			for (const { field, color, priceField, offset, label } of configs) {
				const spike = getSpike(bar, ohlcDatas[absoluteIndex - 1], field);
				if (!spike || bar[priceField] == null) continue;
				const x = xScale(index);
				const priceY = priceScale(Number(bar[priceField]));
				if (!Number.isFinite(x) || !Number.isFinite(priceY) || priceY < 0 || priceY > height) continue;
				const y = Math.max(9, Math.min(height - 9, priceY + offset));
				// Distinct colors and opposite candle edges keep simultaneous spikes visible.
				this.graphics.lineStyle(1, color, 1);
				this.graphics.beginFill(color, 0.85);
				this.graphics.drawRect(x - 4, y - 4, 8, 8);
				this.graphics.endFill();
				markers.push({ x, y, bar, color, label, ...spike });
			}
		});

		const { crosshair, mouseX, mouseY } = this.chart;
		if (!crosshair || !Number.isFinite(mouseX) || !Number.isFinite(mouseY)) return;
		const marker = markers.find(({ x, y }) => Math.abs(x - mouseX) <= 8 && Math.abs(y - mouseY) <= 8);
		if (!marker) return;
		const text = new Text(
			`${marker.label} ${marker.ratio.toFixed(1)}×\nCount: ${marker.count.toLocaleString()}\nPrevious 20-bar average: ${marker.average.toLocaleString(undefined, { maximumFractionDigits: 2 })}\n${new Date(marker.bar.datetime ?? marker.bar.timestamp).toLocaleString()}`,
			TOOLTIP_STYLE,
		);
		const padding = 6;
		const width = text.width + padding * 2;
		const boxHeight = text.height + padding * 2;
		const chartWidth = this.chart.width - this.chart.margin.left - this.chart.margin.right;
		const x = Math.max(0, Math.min(marker.x + 12, chartWidth - width - 8));
		const y = Math.max(0, Math.min(marker.y + 12, height - boxHeight - 8));
		this.graphics.lineStyle(1, marker.color, 0.95);
		this.graphics.beginFill(0x0b1020, 0.95);
		this.graphics.drawRoundedRect(x, y, width, boxHeight, 5);
		this.graphics.endFill();
		text.position.set(x + padding, y + padding);
		this.labels.addChild(text);
	}

	cleanup() {
		this.chart.removeFromLayer(6, this.graphics);
		this.chart.removeFromLayer(6, this.labels);
		this.clearLabels();
		if (!this.graphics.destroyed) this.graphics.destroy();
		if (!this.labels.destroyed) this.labels.destroy();
	}
}
