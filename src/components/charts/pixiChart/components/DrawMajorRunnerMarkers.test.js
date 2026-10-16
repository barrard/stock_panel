import DrawMajorRunnerMarkers, { getMajorRunnerSpike, getMajorChaserSpike, getBidRetreatingSpike, getOfferRetreatingSpike } from "./DrawMajorRunnerMarkers";

jest.mock("pixi.js", () => {
	class Container {
		constructor() { this.children = []; }
		addChild(child) { this.children.push(child); }
		removeChildren() { const children = this.children; this.children = []; return children; }
		destroy() { this.destroyed = true; }
	}
	class Graphics extends Container {
		clear = jest.fn();
		lineStyle = jest.fn();
		beginFill = jest.fn();
		endFill = jest.fn();
		drawRect = jest.fn();
		drawRoundedRect = jest.fn();
	}
	return { Container, Graphics, TextStyle: class {}, Text: class extends Container {
		constructor(text) { super(); this.text = text; this.width = 200; this.height = 60; this.position = { set: jest.fn() }; }
	} };
}, { virtual: true });

const bar = (count, average = 2) => ({ majahRunnahClose: count, majahRunnahMA20: average, high: 50, datetime: 1700000000000 });

test("10× is inclusive and uses the preceding average, even when the current average rises", () => {
	expect(getMajorRunnerSpike(bar(20, 2.9), bar(2))).toEqual({ count: 20, average: 2, ratio: 10 });
	expect(getMajorRunnerSpike(bar(19.9), bar(2))).toBeNull();
});

test.each([null, undefined, 0, -1, NaN, Infinity])("no marker without a positive, warmed-up baseline (%s)", average => {
	expect(getMajorRunnerSpike(bar(20), { majahRunnahMA20: average })).toBeNull();
});

test.each([null, undefined, NaN, Infinity, -1])("invalid or negative count does not trigger (%s)", count => {
	expect(getMajorRunnerSpike(bar(count), bar(2))).toBeNull();
});

function chartFixture() {
	const bars = [bar(2), bar(20, 2.9), bar(1)];
	return { ohlcDatas: bars, slicedData: bars.slice(1), sliceStart: 1, xScale: i => 100 + i * 10,
		priceScale: p => p, mainChartContainerHeight: 200, width: 500, margin: { left: 0, right: 0 },
		addToLayer: jest.fn(), removeFromLayer: jest.fn(), crosshair: true, mouseX: 100, mouseY: 36 };
}

test("panning retains the preceding baseline and hover explains the marker", () => {
	const chart = chartFixture();
	const markers = new DrawMajorRunnerMarkers(chart);
	markers.draw();
	expect(markers.graphics.drawRect).toHaveBeenCalledTimes(1);
	expect(markers.graphics.drawRect).toHaveBeenCalledWith(96, 32, 8, 8);
	expect(markers.labels.children[0].text).toContain("Major Runner (legacy combined) 10.0×");
});

test("live changes redraw the marker and empty data clears it", () => {
	const chart = chartFixture();
	const markers = new DrawMajorRunnerMarkers(chart);
	chart.ohlcDatas[1].majahRunnahClose = 19;
	markers.draw();
	expect(markers.graphics.drawRect).not.toHaveBeenCalled();
	chart.ohlcDatas[1].majahRunnahClose = 21;
	markers.draw();
	expect(markers.graphics.drawRect).toHaveBeenCalledTimes(1);
	chart.slicedData = [];
	markers.draw();
	expect(markers.labels.children).toHaveLength(0);
});

test("resize recreates destroyed graphics and cleanup detaches both objects", () => {
	const chart = chartFixture();
	const markers = new DrawMajorRunnerMarkers(chart);
	markers.graphics.destroy();
	markers.labels.destroy();
	markers.draw();
	expect(markers.graphics.destroyed).toBeFalsy();
	expect(chart.addToLayer).toHaveBeenCalledTimes(4);
	markers.cleanup();
	expect(chart.removeFromLayer).toHaveBeenCalledTimes(2);
	expect(markers.graphics.destroyed).toBe(true);
});

const chaserBar = (count, average = 2) => ({ majahChasahClose: count, majahChasahMA20: average, low: 30 });

test("Chasah uses its own preceding baseline with an inclusive 10× threshold", () => {
	expect(getMajorChaserSpike(chaserBar(20, 2.9), chaserBar(2))).toEqual({ count: 20, average: 2, ratio: 10 });
	expect(getMajorChaserSpike(chaserBar(19.9), chaserBar(2))).toBeNull();
	expect(getMajorChaserSpike(bar(200), bar(2))).toBeNull();
});

test.each([null, undefined, 0, -1, NaN, Infinity])("Chasah skips an unavailable or invalid baseline (%s)", average => {
	expect(getMajorChaserSpike(chaserBar(20), { majahChasahMA20: average })).toBeNull();
});

test("simultaneous Runner and Chasah spikes stay distinct and have independent tooltips", () => {
	const chart = chartFixture();
	chart.ohlcDatas.forEach((b, i) => Object.assign(b, chaserBar(i === 1 ? 20 : 2)));
	const runner = new DrawMajorRunnerMarkers(chart);
	const chaser = new DrawMajorRunnerMarkers(chart, { kind: "chaser" });
	runner.draw();
	chart.mouseY = 44;
	chaser.draw();
	expect(runner.graphics.drawRect).toHaveBeenCalledWith(96, 32, 8, 8);
	expect(chaser.graphics.drawRect).toHaveBeenCalledWith(96, 40, 8, 8);
	expect(chaser.graphics.beginFill).toHaveBeenCalledWith(0x4fc3f7, 0.85);
	expect(chaser.labels.children[0].text).toContain("Majah Chasah (legacy combined) 10.0×");
	chart.ohlcDatas[1].majahChasahClose = 19;
	chaser.graphics.drawRect.mockClear();
	chaser.draw();
	expect(chaser.graphics.drawRect).not.toHaveBeenCalled();
	expect(chaser.labels.children).toHaveLength(0);
	runner.cleanup();
	chaser.draw();
	expect(chaser.graphics.destroyed).toBeFalsy();
});

test("each retreating side uses its own baseline, with simultaneous independent spikes", () => {
    const chart = chartFixture();
    Object.assign(chart.ohlcDatas[0], { majahRunnahBidMA20: 2, majahRunnahAskMA20: 3 });
    const current = chart.ohlcDatas[1];
    Object.assign(current, { majahRunnah: 50, majahRunnahBid: 20, majahRunnahAsk: 30,
        majahRunnahBidClose: 20, majahRunnahAskClose: 30, low: 60 });
    expect(getBidRetreatingSpike(current, chart.ohlcDatas[0]).ratio).toBe(10);
    expect(getOfferRetreatingSpike(current, chart.ohlcDatas[0]).ratio).toBe(10);
    const markers = new DrawMajorRunnerMarkers(chart);
    markers.draw();
    expect(markers.graphics.drawRect).toHaveBeenCalledTimes(2);
    expect(markers.graphics.drawRect).toHaveBeenCalledWith(96, 32, 8, 8);
    expect(markers.graphics.drawRect).toHaveBeenCalledWith(96, 84, 8, 8);
    expect(markers.labels.children[0].text).toContain("Offers retreating 10.0×");
    chart.mouseY = 88;
    markers.draw();
    expect(markers.labels.children[0].text).toContain("Bids retreating 10.0×");
});

test("new split bars never fall back to a combined spike while side averages warm up", () => {
    const chart = chartFixture();
    Object.assign(chart.ohlcDatas[1], { majahRunnah: 20, majahRunnahBid: 10, majahRunnahAsk: 10,
        majahRunnahBidClose: 10, majahRunnahAskClose: 10 });
    const markers = new DrawMajorRunnerMarkers(chart);
    markers.draw();
    expect(markers.graphics.drawRect).not.toHaveBeenCalled();
});


test("split Chasah markers use independent side baselines and separate candle edges", () => {
    const chart = chartFixture();
    Object.assign(chart.ohlcDatas[0], { majahChasahBidMA20: 2, majahChasahAskMA20: 5 });
    Object.assign(chart.ohlcDatas[1], { majahChasah: 70, majahChasahBid: 20, majahChasahAsk: 50, majahChasahBidClose: 20, majahChasahAskClose: 50, low: 30 });
    const markers = new DrawMajorRunnerMarkers(chart, { kind: "chaser" });
    chart.mouseY = 44;
    markers.draw();
    expect(markers.graphics.drawRect.mock.calls).toEqual([[96, 40, 8, 8], [96, 18, 8, 8]]);
    expect(markers.labels.children[0].text).toContain("Bids chasing up 10.0×");
    chart.mouseY = 22;
    markers.draw();
    expect(markers.labels.children[0].text).toContain("Offers chasing down 10.0×");
    delete chart.ohlcDatas[0].majahChasahBidMA20;
    delete chart.ohlcDatas[0].majahChasahAskMA20;
    Object.assign(chart.ohlcDatas[0], { majahChasahMA20: 1 });
    Object.assign(chart.ohlcDatas[1], { majahChasahClose: 70 });
    markers.graphics.drawRect.mockClear();
    markers.draw();
    expect(markers.graphics.drawRect).not.toHaveBeenCalled();
});
