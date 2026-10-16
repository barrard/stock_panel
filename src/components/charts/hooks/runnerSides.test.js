import { hasRunnerSides, mapRunnerSides, hasChaserSides, mapChaserSides } from "./runnerSides";
import { recalculateMovingAveragesForAllBars, updateMovingAveragesForLatestBar, createCountWindowState, accumulateCountWindow } from "./useLiquidityRatios";
jest.mock("../../API", () => ({}), { virtual: true });

const split = (bid, ask) => ({ majahRunnah: bid + ask, majahRunnahBid: bid, majahRunnahAsk: ask });
const mapped = (bid, ask) => { const b = split(bid, ask); return { ...b, ...mapRunnerSides(b) }; };

test("signed display preserves both sides, including genuine zero windows", () => {
    expect(mapRunnerSides(split(5, 7))).toMatchObject({ majahRunnahBidClose: 5, majahRunnahAskClose: 7, majahRunnahBidNegative: -5, majahRunnahLegacy: null });
    expect(hasRunnerSides(split(0, 0))).toBe(true);
    expect(mapRunnerSides(split(0, 0)).majahRunnahAskClose).toBe(0);
});

test("old and partial history stays combined and never supplies side baselines", () => {
    for (const b of [{ majahRunnah: 12 }, { ...split(2, 3), majahRunnah: 12 }]) {
        expect(hasRunnerSides(b)).toBe(false);
        expect(mapRunnerSides(b)).toMatchObject({ majahRunnahBidClose: null, majahRunnahAskClose: null, majahRunnahBidNegative: null, majahRunnahLegacy: 12 });
    }
});

test("history and latest-bar MA updates agree after 20 complete bars and reset at missing data", () => {
    const bars = Array.from({ length: 20 }, () => mapped(2, 3));
    recalculateMovingAveragesForAllBars(bars);
    expect(bars[18].majahRunnahBidMA20).toBeNull();
    expect(bars[19]).toMatchObject({ majahRunnahBidMA20: 2, majahRunnahAskMA20: 3, majahRunnahBidMANegative: -2 });
    bars.push(mapped(20, 30));
    updateMovingAveragesForLatestBar(bars);
    expect(bars[20].majahRunnahBidMA20).toBe(2.9);
    expect(bars[20].majahRunnahAskMA20).toBe(4.35);
    bars.push({ majahRunnah: 5, ...mapRunnerSides({ majahRunnah: 5 }) });
    updateMovingAveragesForLatestBar(bars);
    expect(bars[21].majahRunnahBidMA20).toBeNull();
    bars.push(mapped(2, 3));
    recalculateMovingAveragesForAllBars(bars);
    expect(bars[22].majahRunnahBidMA20).toBeNull();
});

test("live windows accumulate side volumes and signed values on the same bar", () => {
    const bar = {};
    const chart = { ohlcDatas: [bar], currentBar: bar, barBoundsForBar: () => ({ barStart: 0, barEnd: 60000 }) };
    const state = createCountWindowState();
    accumulateCountWindow(chart, { ...split(2, 3), windowStart: 0, timestamp: 2000 }, state);
    accumulateCountWindow(chart, { ...split(5, 7), windowStart: 2000, timestamp: 4000 }, state);
    expect(bar).toMatchObject({ majahRunnah: 17, majahRunnahBid: 7, majahRunnahAsk: 10, majahRunnahBidNegative: -7, majahRunnahAskClose: 10, majahRunnahLegacy: null });
});

test("a live window added onto legacy history cannot manufacture a complete split", () => {
    const bar = { majahRunnah: 10 };
    const chart = { ohlcDatas: [bar], currentBar: bar, barBoundsForBar: () => ({ barStart: 0, barEnd: 60000 }) };
    accumulateCountWindow(chart, { ...split(2, 3), windowStart: 0, timestamp: 2000 }, createCountWindowState());
    expect(bar).toMatchObject({ majahRunnah: 15, majahRunnahBidClose: null, majahRunnahAskClose: null, majahRunnahLegacy: 15 });
});

const chaserSplit = (bid, ask) => ({ majahChasah: bid + ask, majahChasahBid: bid, majahChasahAsk: ask });
const chaserMapped = (bid, ask) => { const b = chaserSplit(bid, ask); return { ...b, ...mapChaserSides(b) }; };

test("signed display preserves both sides, including genuine zero windows", () => {
    expect(mapChaserSides(chaserSplit(5, 7))).toMatchObject({ majahChasahBidClose: 5, majahChasahAskClose: 7, majahChasahAskNegative: -7, majahChasahLegacy: null });
    expect(hasChaserSides(chaserSplit(0, 0))).toBe(true);
    expect(mapChaserSides(chaserSplit(0, 0)).majahChasahAskClose).toBe(0);
});

test("old and partial history stays combined and never supplies side baselines", () => {
    for (const b of [{ majahChasah: 12 }, { ...chaserSplit(2, 3), majahChasah: 12 }]) {
        expect(hasChaserSides(b)).toBe(false);
        expect(mapChaserSides(b)).toMatchObject({ majahChasahBidClose: null, majahChasahAskClose: null, majahChasahAskNegative: null, majahChasahLegacy: 12 });
    }
});

test("history and latest-bar MA updates agree after 20 complete bars and reset at missing data", () => {
    const bars = Array.from({ length: 20 }, () => chaserMapped(2, 3));
    recalculateMovingAveragesForAllBars(bars);
    expect(bars[18].majahChasahBidMA20).toBeNull();
    expect(bars[19]).toMatchObject({ majahChasahBidMA20: 2, majahChasahAskMA20: 3, majahChasahAskMANegative: -3 });
    bars.push(chaserMapped(20, 30));
    updateMovingAveragesForLatestBar(bars);
    expect(bars[20].majahChasahBidMA20).toBe(2.9);
    expect(bars[20].majahChasahAskMA20).toBe(4.35);
    bars.push({ majahChasah: 5, ...mapChaserSides({ majahChasah: 5 }) });
    updateMovingAveragesForLatestBar(bars);
    expect(bars[21].majahChasahBidMA20).toBeNull();
    bars.push(chaserMapped(2, 3));
    recalculateMovingAveragesForAllBars(bars);
    expect(bars[22].majahChasahBidMA20).toBeNull();
});

test("live windows accumulate side volumes and signed values on the same bar", () => {
    const bar = {};
    const chart = { ohlcDatas: [bar], currentBar: bar, barBoundsForBar: () => ({ barStart: 0, barEnd: 60000 }) };
    const state = createCountWindowState();
    accumulateCountWindow(chart, { ...chaserSplit(2, 3), windowStart: 0, timestamp: 2000 }, state);
    accumulateCountWindow(chart, { ...chaserSplit(5, 7), windowStart: 2000, timestamp: 4000 }, state);
    expect(bar).toMatchObject({ majahChasah: 17, majahChasahBid: 7, majahChasahAsk: 10, majahChasahAskNegative: -10, majahChasahAskClose: 10, majahChasahLegacy: null });
});

test("a live window added onto legacy history cannot manufacture a complete chaserSplit", () => {
    const bar = { majahChasah: 10 };
    const chart = { ohlcDatas: [bar], currentBar: bar, barBoundsForBar: () => ({ barStart: 0, barEnd: 60000 }) };
    accumulateCountWindow(chart, { ...chaserSplit(2, 3), windowStart: 0, timestamp: 2000 }, createCountWindowState());
    expect(bar).toMatchObject({ majahChasah: 15, majahChasahBidClose: null, majahChasahAskClose: null, majahChasahLegacy: 15 });
});
