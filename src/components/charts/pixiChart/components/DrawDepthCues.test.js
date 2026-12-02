import DrawDepthCues from "./DrawDepthCues";

jest.mock("pixi.js", () => {
    class Container {
        removeChildren() { return []; }
    }
    class Graphics {
        clear = jest.fn();
        lineStyle = jest.fn();
        beginFill = jest.fn();
        endFill = jest.fn();
        drawPolygon = jest.fn();
    }
    return { Container, Graphics, TextStyle: class {} };
});

const cue = (timestamp, pct, strength = 3) => ({ timestamp, pct, strength, type: "depth_bid_support", price: 100 });
const chart = () => ({
    slicedData: [1000, 2000, 3000, 4000, 5000].map(timestamp => ({ timestamp })),
    addToLayer: jest.fn(), xScale: i => i * 20, priceScale: p => p, mainChartContainerHeight: 200,
});

test("changing percentile filters existing history inclusively and All restores unranked cues", () => {
    const cues = new DrawDepthCues(chart());
    cues.setCues([cue(1000, 98.9), cue(2000, 99), cue(3000, 99.9), cue(4000, undefined), cue(5000, null)]);
    expect(cues.graphics.drawPolygon).toHaveBeenCalledTimes(5);
    cues.graphics.drawPolygon.mockClear();
    cues.setOptions({ minPercentile: 99 });
    expect(cues.graphics.drawPolygon).toHaveBeenCalledTimes(2);
    cues.graphics.drawPolygon.mockClear();
    cues.setOptions({ minPercentile: 0 });
    expect(cues.graphics.drawPolygon).toHaveBeenCalledTimes(5);
});

test("filters before grouping so a lower-strength high-percentile cue survives in the same candle", () => {
    const cues = new DrawDepthCues(chart(), { minPercentile: 99 });
    cues.setCues([cue(1100, 99.5, 2), cue(1200, 95, 3)]);
    expect(cues.graphics.drawPolygon).toHaveBeenCalledTimes(1);
    // Existing strength filtering still applies alongside percentile filtering.
    cues.graphics.drawPolygon.mockClear();
    cues.setMinStrength(3);
    expect(cues.graphics.drawPolygon).not.toHaveBeenCalled();
});

test("incoming cues respect the active filter and remain available when it is lowered", () => {
    const cues = new DrawDepthCues(chart(), { minPercentile: 99 });
    cues.pushCue(cue(1000, 97));
    expect(cues.graphics.drawPolygon).not.toHaveBeenCalled();
    cues.pushCue(cue(2000, 99.5));
    expect(cues.graphics.drawPolygon).toHaveBeenCalledTimes(1);
    cues.graphics.drawPolygon.mockClear();
    cues.setOptions({ minPercentile: 95 });
    expect(cues.graphics.drawPolygon).toHaveBeenCalledTimes(2);
});
