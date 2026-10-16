import { buildDepthLowerIndicators } from "./depthLowerIndicators";
import { mapRunnerSides, mapChaserSides } from "../../hooks/runnerSides";
jest.mock("pixi.js", () => ({}), { virtual: true });

test("Runner panel draws offers above zero, bids below zero, and legacy history gray", () => {
    const panel = buildDepthLowerIndicators().find(p => p.accessors === "majahRunnahAskClose");
    expect(panel.centerZero).toBe(true);
    const fresh = { majahRunnah: 12, majahRunnahBid: 5, majahRunnahAsk: 7 };
    const old = { majahRunnah: 9 };
    const gfx = { _geometry: {}, clear: jest.fn(), beginFill: jest.fn(), drawRect: jest.fn(), endFill: jest.fn(), lineStyle: jest.fn(), moveTo: jest.fn(), lineTo: jest.fn() };
    const scale = jest.fn(v => 100 - v);
    panel.drawFn({ gfx, scale, chart: { slicedData: [{ ...fresh, ...mapRunnerSides(fresh) }, { ...old, ...mapRunnerSides(old) }], width: 200, margin: { left: 0, right: 0 }, xScale: i => i * 100 } });
    expect(scale).toHaveBeenCalledWith(7);
    expect(scale).toHaveBeenCalledWith(-5);
    expect(scale).toHaveBeenCalledWith(9);
    expect(gfx.beginFill.mock.calls.map(c => c[0])).toEqual([0x66ff66, 0xef5350, 0x9e9e9e]);
    expect(gfx.drawRect).toHaveBeenCalledTimes(3);
});

test("Chaser panel draws bids above zero, offers below zero, and legacy history gray", () => {
    const panel = buildDepthLowerIndicators().find(p => p.accessors === "majahChasahBidClose");
    expect(panel.centerZero).toBe(true);
    const fresh = { majahChasah: 12, majahChasahBid: 5, majahChasahAsk: 7 };
    const old = { majahChasah: 9 };
    const gfx = { _geometry: {}, clear: jest.fn(), beginFill: jest.fn(), drawRect: jest.fn(), endFill: jest.fn(), lineStyle: jest.fn(), moveTo: jest.fn(), lineTo: jest.fn() };
    const scale = jest.fn(v => 100 - v);
    panel.drawFn({ gfx, scale, chart: { slicedData: [{ ...fresh, ...mapChaserSides(fresh) }, { ...old, ...mapChaserSides(old) }], width: 200, margin: { left: 0, right: 0 }, xScale: i => i * 100 } });
    expect(scale).toHaveBeenCalledWith(5);
    expect(scale).toHaveBeenCalledWith(-7);
    expect(scale).toHaveBeenCalledWith(9);
    expect(gfx.beginFill.mock.calls.map(c => c[0])).toEqual([0x66ff66, 0xef5350, 0x9e9e9e]);
    expect(gfx.drawRect).toHaveBeenCalledTimes(3);
});
