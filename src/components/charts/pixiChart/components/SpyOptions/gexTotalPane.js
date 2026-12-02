// Whole-chain 0DTE GEX history as lower panes on the SPY chart, ported from the Robinhood
// app's GEX exposure chart (Net GEX, Call/Put GEX, Call/Put Volume, Call/Put OI, Put/Call
// Vol). Each pane reads its value(s) off the bars; stampGexTotals puts them there.

const GREEN = 0x22c55e;
const RED = 0xef4444;
const PURPLE = 0xc084fc;

// Bar field <- value from a per-minute total. GEX in $M per 1% move so the axis stays readable.
const FIELDS = {
    netGexM: (t) => t.netGex / 1e6,
    callGexM: (t) => t.callGex / 1e6,
    putGexM: (t) => t.putGex / 1e6,
    gexCallVolume: (t) => t.callVolume,
    gexPutVolume: (t) => t.putVolume,
    gexCallOI: (t) => t.callOpenInterest,
    gexPutOI: (t) => t.putOpenInterest,
    gexPutCallVolRatio: (t) => (t.callVolume > 0 ? t.putVolume / t.callVolume : null),
};

/**
 * Copy the per-minute totals onto the chart's bars. Each bar takes the latest total at or
 * before its end, so a 5M/30M bar shows where things stood when it closed and quiet minutes
 * carry the last value forward. Bars from before today's first total are left blank.
 */
export const stampGexTotals = (bars, totals, frameMs) => {
    let j = -1;
    bars.forEach((bar) => {
        const end = bar.datetime + frameMs;
        while (j + 1 < totals.length && totals[j + 1].t < end) j++;
        const total = j >= 0 ? totals[j] : null;
        Object.entries(FIELDS).forEach(([field, read]) => {
            const value = total ? read(total) : null;
            bar[field] = Number.isFinite(value) ? value : undefined;
        });
    });
};

// Net GEX as bars from zero: green above (dealers long gamma, moves get dampened), red
// below (short gamma, moves get amplified)
function drawNetGex(indicator) {
    const { chart, gfx, scale } = indicator;
    if (!gfx || gfx.destroyed || !chart.slicedData.length) return;
    gfx.clear();

    // Lower panes draw before the candles refresh chart.candleWidth, so work it out here
    const width = (chart.width - (chart.margin.left + chart.margin.right)) / chart.slicedData.length;
    const barWidth = Math.max(1, width * 0.8);
    const zero = scale(0);

    chart.slicedData.forEach((bar, i) => {
        const value = bar.netGexM;
        if (value == null) return;
        const y = scale(value);
        gfx.beginFill(value >= 0 ? GREEN : RED, 0.85);
        gfx.drawRect(chart.xScale(i) - barWidth / 2, Math.min(y, zero), barWidth, Math.max(1, Math.abs(zero - y)));
        gfx.endFill();
    });

    gfx.lineStyle(1, 0x888888, 0.6);
    gfx.moveTo(0, zero);
    gfx.lineTo(chart.width - (chart.margin.left + chart.margin.right), zero);
}

// Values land on bars that already exist, which the indicator's cache key can't see
const common = { disableCache: true };

export const netGexPane = {
    ...common,
    name: "Net GEX $M",
    height: 100,
    accessors: "netGexM",
    drawFn: drawNetGex,
    canGoNegative: true,
    centerZero: true, // zero stays mid-pane so the sign reads at a glance
};

const sidesPane = (name, callKey, putKey) => ({
    ...common,
    name,
    height: 70,
    type: "multi-line",
    accessors: callKey,
    lines: [
        { name: "C", lineKey: callKey, lineColor: GREEN, lineWidth: 1.5 },
        { name: "P", lineKey: putKey, lineColor: RED, lineWidth: 1.5 },
    ],
});

export const gexFlowPanes = [
    sidesPane("Call / Put GEX $M", "callGexM", "putGexM"),
    sidesPane("Call / Put Vol", "gexCallVolume", "gexPutVolume"),
    sidesPane("Call / Put OI", "gexCallOI", "gexPutOI"),
    { ...common, name: "Put / Call Vol", height: 70, type: "line", accessors: "gexPutCallVolRatio", lineColor: PURPLE },
];
