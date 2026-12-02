// GenericDataHandler.js
// A generic data handler for Pixi.js-based charts
import { extent, scaleLinear, select, zoom, zoomTransform, mouse, interpolateNumber, interpolateLab } from "d3";
import { Graphics, Container, Rectangle, Text, TextMetrics, TextStyle, utils } from "pixi.js";
import Indicator from "./pixiChart/components/Indicator";
import { drawVolume, drawLine, drawVolumeLines, calculateMovingAverage, drawOHLC } from "./pixiChart/components/drawFns.js";
import PixiAxis from "./pixiChart/components/PixiAxis";
import { getLabelFontSize } from "./chartLabelSizing";
import { timeScaleValues, priceScaleValues, compileOrders, currencyFormatter } from "./pixiChart/components/utils.js";

export default class GenericDataHandler {
    constructor({
        loadMoreData = () => {},
        ohlcDatas = [],
        pixiApp = null,
        width,
        height,
        mainChartContainerHeight,
        symbol = null,
        margin = {},
        tickSize,
        fullSymbol = null,
        exchange = "CME",
        //chartType: "line", lineKey: "last", xKey: "timestamp"
        options = { chartType: "candlestick" },
        lowerIndicators = [],
        name = "unnamed chart",
        sendOrder = null,
        // Length of one bar in ms. Only set it for time-based bars - tick and volume
        // bars have no fixed duration, and leaving it null keeps the legacy behaviour
        // where the caller owns bar boundaries.
        barSizeMs = null,
        // Which edge of the interval the feed puts in `datetime`. Schwab labels a bar
        // by its start, rithmic by its close.
        barLabel = "start",
    }) {
        this.name = name;
        // Indicator overlays added via addToLayer, mapped to their layer number (see detachOverlays)
        this.overlayLayers = new Map();
        this.lowerIndicators = lowerIndicators;
        this.options = options;
        this.usesLabelSizing = true; // PixiAxis: use shared scaled label sizing (chartLabelSizing.js)
        this.loadMoreData = loadMoreData;
        this.ohlcDatas = ohlcDatas;
        this.pixiApp = pixiApp;
        // this.loadData = loadData;
        this.width = width;
        this.height = height;
        this.symbol = symbol;
        this.fullSymbol = fullSymbol;
        this.exchange = exchange;
        this.sendOrder = sendOrder;
        this.margin = margin;
        this.initialized = false;
        this.mainChartContainerHeight = mainChartContainerHeight;
        this.tickSize = tickSize;
        this.indicatorHeight = 50;
        this.currentBar = null;
        this.drawSuspended = false;
        this.drawPending = false;

        this.barSizeMs = Number.isFinite(barSizeMs) && barSizeMs > 0 ? barSizeMs : null;
        this.barLabel = barLabel === "end" ? "end" : "start";
        this.stampAllBarBounds();

        this.customDrawFns = {};

        // Domain caching properties
        this.slicedHighest = null;
        this.slicedLowest = null;
        this.slicedHighestIdx = null;
        this.slicedLowestIdx = null;

        // Manual scale override flags
        this.manualYScale = false;
        this.onManualScaleChange = null; // Callback for React state updates

        // Vertical panning state
        this.verticalPanning = false;
        this.lastPanY = null;
        this.panSensitivity = 0.002;
        this.prevMouseY = null;

        // Horizontal panning state (when manualYScale is active)
        this.horizontalPanOffset = 0; // Number of bars to offset from the right
        this.maxHorizontalPanOffset = 50000000000; // Maximum bars that can be panned
        this.fakeBars = []; // Generated fake bars for padding

        this.loadingOverlay = null;
        this.loadingOverlayBackground = null;
        this.loadingOverlayText = null;

        this.init();
    }

    setIsVerticalZooming(value) {
        this.isVerticalZooming = value;
    }

    isMarketHours(timestamp) {
        // Check if timestamp is during regular market hours (9:30 AM - 4:00 PM EST)
        const date = new Date(timestamp);

        // Convert to EST/EDT (UTC-5 or UTC-4 depending on DST)
        // Using America/New_York timezone
        const estDate = new Date(date.toLocaleString("en-US", { timeZone: "America/New_York" }));

        const hours = estDate.getHours();
        const minutes = estDate.getMinutes();
        const day = estDate.getDay(); // 0 = Sunday, 6 = Saturday

        // Check if weekend
        if (day === 0 || day === 6) return false;

        // Check if between 9:30 AM and 4:00 PM EST
        const timeInMinutes = hours * 60 + minutes;
        const marketOpen = 9 * 60 + 30; // 9:30 AM
        const marketClose = 16 * 60; // 4:00 PM

        return timeInMinutes >= marketOpen && timeInMinutes < marketClose;
    }

    // Pre-calculate market hour sessions from the full dataset
    calculateMarketHourSessions() {
        if (!this.ohlcDatas || this.ohlcDatas.length === 0) {
            this.marketHourSessions = [];
            return;
        }

        const sessions = [];
        let currentSessionType = null;
        let sessionStartIndex = 0;

        this.ohlcDatas.forEach((candle, i) => {
            const timestamp = candle.timestamp || candle.datetime;
            const isMarket = this.isMarketHours(timestamp);
            const sessionType = isMarket ? "market" : "afterhours";

            // Session changed
            if (sessionType !== currentSessionType) {
                // Save previous session
                if (currentSessionType !== null) {
                    sessions.push({
                        type: currentSessionType,
                        startIndex: sessionStartIndex,
                        endIndex: i - 1,
                    });
                }
                // Start new session
                currentSessionType = sessionType;
                sessionStartIndex = i;
            }

            // Last bar - close the session
            if (i === this.ohlcDatas.length - 1) {
                sessions.push({
                    type: currentSessionType,
                    startIndex: sessionStartIndex,
                    endIndex: i,
                });
            }
        });

        this.marketHourSessions = sessions;
    }

    calculateVolumeMovingAverage(period = 20) {
        console.log(
            `[GenericDataHandler] calculateVolumeMovingAverage period=${period} bars=${this.ohlcDatas?.length || 0}`
        );
        // Calculate moving average for the entire dataset and store on each bar
        for (let i = 0; i < this.ohlcDatas.length; i++) {
            if (i < period - 1) {
                this.ohlcDatas[i].volumeAvg20 = null; // Not enough data points
            } else {
                let sum = 0;
                for (let j = 0; j < period; j++) {
                    sum += this.ohlcDatas[i - j].volume || 0;
                }
                this.ohlcDatas[i].volumeAvg20 = sum / period;
            }
        }
    }

    calculateCrosshairFontSize() {
        // Fixed size (options.labelFontSize * options.labelFontScale), independent of margins.
        // GenericPixiChart grows the margins to fit it.
        return getLabelFontSize(this.options);
    }

    calculateLabelPadding() {
        // Scale padding based on margins
        const rightMargin = this.margin.right || 100;
        const bottomMargin = this.margin.bottom || 40;
        const avgMargin = (rightMargin + bottomMargin) / 1.5;

        // Base padding is 5-10, scale it
        const scaledPadding = (avgMargin / 70) * 5; // base (100+40)/2=70 -> 5px

        // Clamp between 2 and 10
        return Math.max(2, Math.min(10, scaledPadding));
    }

    setManualYScale(value) {
        // console.log(`setManualYScale called with value: ${value}`);
        this.manualYScale = value;

        // Reset horizontal pan offset when switching to automatic mode
        if (!value) {
            this.horizontalPanOffset = 0;
            this.fakeBars = [];
        }

        if (this.onManualScaleChange) {
            this.onManualScaleChange(value);
        }
        console.log(`manualYScale is now: ${this.manualYScale}`);
    }

    generateFakeBars(count) {
        if (count <= 0 || !this.ohlcDatas.length) return;

        // Determine the base bar (last real bar or last fake bar)
        const lastRealBar = this.ohlcDatas[this.ohlcDatas.length - 1];
        const lastBar = this.fakeBars.length > 0 ? this.fakeBars[this.fakeBars.length - 1] : lastRealBar;
        const lastPrice = lastBar.close || lastBar.high || lastBar.low || 0;

        // Determine time increment based on existing data
        let timeIncrement = 60000; // Default 1 minute
        if (this.ohlcDatas.length >= 2) {
            const secondLast = this.ohlcDatas[this.ohlcDatas.length - 2];
            timeIncrement = (lastRealBar.timestamp || lastRealBar.datetime) - (secondLast.timestamp || secondLast.datetime);
        }

        // Append new fake bars to existing array
        for (let i = 1; i <= count; i++) {
            const fakeBar = {
                timestamp: (lastBar.timestamp || lastBar.datetime) + timeIncrement * i,
                datetime: (lastBar.timestamp || lastBar.datetime) + timeIncrement * i,
                open: lastPrice,
                high: lastPrice,
                low: lastPrice,
                close: lastPrice,
                volume: 0,
                isFake: true, // Mark as fake for styling/rendering
            };
            this.fakeBars.push(fakeBar);
        }
    }

    /**
     * `datetime` alone does not say what stretch of time a bar covers - Schwab labels
     * a bar by the minute it opens, rithmic by the minute it closes. These helpers
     * translate either convention into an explicit half-open interval [barStart,
     * barEnd), which is what the tick handling below actually reasons about.
     *
     * barStart/barEnd are derived on the client and deliberately never sent anywhere;
     * nothing persists them.
     */
    barBoundsForBar(bar) {
        if (!this.barSizeMs || !bar) return null;
        const datetime = Number(bar.datetime);
        if (!Number.isFinite(datetime)) return null;

        return this.barLabel === "end"
            ? { barStart: datetime - this.barSizeMs, barEnd: datetime }
            : { barStart: datetime, barEnd: datetime + this.barSizeMs };
    }

    /**
     * Bounds of the bar that a tick at `time` belongs to.
     *
     * A close-labeled feed hands us closing edges, so a timestamp landing exactly on a
     * boundary names the interval that just ended and should fall in the bar before it.
     * Snapping with floor puts it in the next bar instead - which is wrong, but it is
     * what OHLC_Compiler._bucketEnd does on the server, and a temporary bar that
     * disagrees with the completed bar coming to replace it is worse than a shared
     * one-second skew.
     */
    barBoundsForTime(time) {
        if (!this.barSizeMs || !Number.isFinite(time)) return null;

        const barStart = Math.floor(time / this.barSizeMs) * this.barSizeMs;
        return { barStart, barEnd: barStart + this.barSizeMs };
    }

    /** The `datetime` this feed would label a bucket starting at `barStart` with. */
    barDatetimeFor(barStart) {
        return this.barLabel === "end" ? barStart + this.barSizeMs : barStart;
    }

    stampBarBounds(bar) {
        const bounds = this.barBoundsForBar(bar);
        if (bounds) {
            bar.barStart = bounds.barStart;
            bar.barEnd = bounds.barEnd;
        }
        return bar;
    }

    stampAllBarBounds() {
        if (!this.barSizeMs || !Array.isArray(this.ohlcDatas)) return;
        for (const bar of this.ohlcDatas) this.stampBarBounds(bar);
    }

    /** Start of the bar's interval, falling back to its label if it was never stamped. */
    barStartOf(bar) {
        if (!bar) return null;
        if (Number.isFinite(bar.barStart)) return bar.barStart;
        return this.barBoundsForBar(bar)?.barStart ?? null;
    }

    // Add a new complete bar (appends to end)
    // Use this for historical data or when you know there's no temporary bar
    setNewBar(bar) {
        this.stampBarBounds(bar);
        const lastBar = this.ohlcDatas.slice(-1)[0];
        const lastSlicedData = this.slicedData.slice(-1)[0];
        let shouldAddToSlicedData = false;
        if (lastSlicedData.datetime === lastBar.datetime) {
            shouldAddToSlicedData = true;
        }
        //i guess this means it came from rithmic? this is not great but oh well
        if (!lastBar?.symbol) {
            bar.symbol = this.symbol;
            // this.ohlcDatas[this.ohlcDatas.length - 1] = bar;
            this.ohlcDatas.push(bar);
            this.currentBar = null;
            if (shouldAddToSlicedData) {
                this.sliceEnd = this.ohlcDatas.length + 1;
                // this.slicedData[this.slicedData.length - 1] = bar;
                this.slicedData.push(bar);
            }
        } else {
            //else it's from Schwab, it's all about datetime start or end of bar
            this.currentBar = null;
            this.ohlcDatas.push(bar);
            const newBarIndex = this.ohlcDatas.length - 1;

            if (shouldAddToSlicedData) {
                this.sliceEnd++;
                // New bar is visible, so do incremental update
                if (this.slicedHighest === null || bar.high > this.slicedHighest) {
                    this.slicedHighest = bar.high;
                    this.slicedHighestIdx = newBarIndex;
                }
                if (this.slicedLowest === null || bar.low < this.slicedLowest) {
                    this.slicedLowest = bar.low;
                    this.slicedLowestIdx = newBarIndex;
                }
            }
        }

        // Recalculate volume moving average for new bar
        this.calculateVolumeMovingAverage();

        // Update market hour sessions incrementally (only check new bar)
        this.updateMarketHourSessionsForNewBar(bar);

        this.draw();
    }

    // Replace temporary bar with complete bar, then start new temporary bar
    // Use this when server sends LiveBarNew event (completed bar for your timeframe)
    setCompleteBar(completeBar) {
        // console.log(`[GenericDataHandler ${this.name}] setCompleteBar called`, {
        //     hasCurrentBar: !!this.currentBar,
        //     completeBar,
        //     lastBarInData: this.ohlcDatas[this.ohlcDatas.length - 1],
        // });

        this.stampBarBounds(completeBar);

        // A completed bar can arrive after the next one has already opened. Replacing
        // blindly would then overwrite the bar now filling with the one before it, so
        // when bar bounds are known, only replace the temporary bar that this bar
        // actually completes.
        const replacesCurrentBar =
            this.currentBar && (!this.barSizeMs || this.barStartOf(this.currentBar) === this.barStartOf(completeBar));

        if (replacesCurrentBar) {
            // Replace the temporary bar with the complete bar
            // console.log(`[GenericDataHandler ${this.name}] Replacing temporary bar with complete bar`);
            this.ohlcDatas[this.ohlcDatas.length - 1] = { ...this.currentBar, ...completeBar };

            // Clear the temporary bar flag
            this.currentBar = null;
        } else if (this.barSizeMs && this.mergeBarInPlace(completeBar)) {
            // It completes a bar further back, which mergeBarInPlace has now filled in.
            this.calculateVolumeMovingAverage();
            this.draw();
            return;
        } else {
            // No temporary bar exists, just append
            console.log(`[GenericDataHandler ${this.name}] No temporary bar, appending complete bar`);
            this.ohlcDatas.push(completeBar);

            // Update sliceEnd if needed
            if (this.slicedData.length > 0) {
                const lastSlicedData = this.slicedData[this.slicedData.length - 1];
                const lastBar = this.ohlcDatas[this.ohlcDatas.length - 2] || {};
                if (lastSlicedData.datetime === lastBar.datetime) {
                    this.sliceEnd++;
                }
            }
        }

        // Update domain cache for the complete bar
        const newBarIndex = this.ohlcDatas.length - 1;
        if (this.slicedHighest === null || completeBar.high > this.slicedHighest) {
            this.slicedHighest = completeBar.high;
            this.slicedHighestIdx = newBarIndex;
        }
        if (this.slicedLowest === null || completeBar.low < this.slicedLowest) {
            this.slicedLowest = completeBar.low;
            this.slicedLowestIdx = newBarIndex;
        }

        // Recalculate volume moving average
        this.calculateVolumeMovingAverage();

        // Update market hour sessions
        this.updateMarketHourSessionsForNewBar(completeBar);

        // console.log(`[GenericDataHandler ${this.name}] Complete bar set, preparing for new temporary bar`);
        this.draw();
    }

    /**
     * Fold `bar` into the bar already holding its slot, if there is one, and report
     * whether it landed. The target is usually the last bar, but a completed bar can
     * arrive a few seconds after the next one has opened, so scan back a little.
     * Anything older than that is stale and is left for the caller to reject.
     */
    mergeBarInPlace(bar, { adoptAsCurrent = false } = {}) {
        const bars = this.ohlcDatas;
        const lastIndex = bars.length - 1;
        if (lastIndex < 0) return false;

        const scanFloor = Math.max(0, lastIndex - 3);

        for (let i = lastIndex; i >= scanFloor; i--) {
            if (bars[i].datetime !== bar.datetime) continue;

            // Mutate in place so anything already holding a reference to this bar
            // (slicedData, indicator caches) sees the update.
            Object.assign(bars[i], bar);
            this.stampBarBounds(bars[i]);
            if (adoptAsCurrent && i === lastIndex) this.currentBar = bars[i];
            else if (this.currentBar === bars[i]) this.currentBar = null;
            return true;
        }

        return false;
    }

    // Upsert a bar by datetime. The target is usually the last bar, but a completed
    // bar can land just after the next one has opened, so scan back a little. Keeps
    // the last bar as `currentBar` so ticks keep accumulating into it. Use this when
    // the caller owns bar boundaries - e.g. folding 1m bars into a 5m chart - and
    // re-sends the same bar as it fills.
    upsertBar(bar) {
        if (!bar || !Number.isFinite(bar.datetime)) return;

        const bars = this.ohlcDatas;
        const lastIndex = bars.length - 1;
        if (lastIndex < 0) return;

        if (this.mergeBarInPlace(bar, { adoptAsCurrent: true })) {
            this.calculateVolumeMovingAverage();
            this.draw();
            return;
        }

        // Not on the chart: append only if it opens a newer slot, never out of order
        if (bar.datetime <= bars[lastIndex].datetime) return;

        // setNewBar treats a symbol-less previous bar as "this came from rithmic" and
        // takes a different slicedData path. Vendor pricehistory candles carry no
        // symbol, so label it before appending to keep the branch consistent.
        if (!bars[lastIndex].symbol) bars[lastIndex].symbol = this.symbol;

        this.setNewBar(bar);
        // setNewBar clears currentBar; the freshly opened bar is still filling.
        this.currentBar = this.ohlcDatas[this.ohlcDatas.length - 1];
    }

    // Escape hatches for charts with no bar grid (tick/volume bars), where only the
    // caller knows where a bar ends. Time-based charts set barSizeMs instead and let
    // newTick work the boundaries out for itself.
    closeCurrentBar() {
        this.currentBar = null;
    }

    adoptLastBar() {
        this.currentBar = this.ohlcDatas[this.ohlcDatas.length - 1] || null;
    }

    // Efficiently update sessions when a single new bar is added
    updateMarketHourSessionsForNewBar(bar) {
        if (!this.marketHourSessions || this.marketHourSessions.length === 0) {
            this.calculateMarketHourSessions();
            return;
        }

        const newBarIndex = this.ohlcDatas.length - 1;
        const timestamp = bar.timestamp || bar.datetime;
        const isMarket = this.isMarketHours(timestamp);
        const newBarType = isMarket ? "market" : "afterhours";

        const lastSession = this.marketHourSessions[this.marketHourSessions.length - 1];

        if (lastSession.type === newBarType) {
            // Extend current session
            lastSession.endIndex = newBarIndex;
        } else {
            // Start new session
            this.marketHourSessions.push({
                type: newBarType,
                startIndex: newBarIndex,
                endIndex: newBarIndex,
            });
        }
    }

    // Update temporary bar with tick data (price/volume updates)
    // Use this for high-frequency updates (1s bars, tick bars) that update the current incomplete bar
    newTick(tick) {
        if (!tick) return;
        if (!this.ohlcDatas.length) {
            //could store this in a queue?
            console.log("storing tick until get data", tick);
        }

        const volume = tick.volume?.low || tick.volume || 0;
        const lastPrice = tick.lastPrice || tick.close || tick.last;

        // Which bar this tick belongs in. Null for tick/volume bars, where only the
        // caller knows where a bar ends - those keep extending whatever bar is open.
        const bounds = this.barBoundsForTime(Number(tick.datetime));
        if (bounds) {
            // The clock has crossed into the next bar: stop filling the old one.
            if (this.currentBar && this.barStartOf(this.currentBar) !== bounds.barStart) {
                this.currentBar = null;
            }
            // Resume filling a bar that is already on the chart and still open - a
            // partial bucket from the initial payload, say - rather than duplicating it.
            if (!this.currentBar) {
                const lastBar = this.ohlcDatas[this.ohlcDatas.length - 1];
                const lastBarStart = this.barStartOf(lastBar);
                if (lastBar && lastBarStart === bounds.barStart) this.currentBar = lastBar;
                // A tick for a bar the chart has already moved past would otherwise open
                // a second bar behind the last one. Drop it rather than corrupt the order.
                else if (Number.isFinite(lastBarStart) && bounds.barStart < lastBarStart) return;
            }
        }

        // Create temporary bar if it doesn't exist
        if (!this.currentBar) {
            const lastCompleteBar = this.ohlcDatas[this.ohlcDatas.length - 1];
            const basePrice = lastCompleteBar?.close || lastPrice;

            // console.log(`[GenericDataHandler ${this.name}] Creating new temporary bar from tick`, {
            //     basePrice,
            //     tickPrice: lastPrice,
            // });

            // A tick timestamp is an instant, not a bar label - snapping it to the grid
            // is what stops a close-labeled feed from opening a bar that collides with
            // the one that just completed.
            const datetime = bounds ? this.barDatetimeFor(bounds.barStart) : tick.datetime || Date.now();

            // Create a new temporary bar
            this.currentBar = {
                datetime,
                timestamp: bounds ? datetime : tick.timestamp || Date.now(),
                open: basePrice,
                high: Math.max(basePrice, lastPrice),
                low: Math.min(basePrice, lastPrice),
                close: lastPrice,
                volume: 0,
                symbol: this.symbol,
                isTemporary: true, // Mark as temporary
                //data from rithmic
                ...(tick.askVolume && { askVolume: 0 }),
                ...(tick.bidVolume && { bidVolume: 0 }),
                ...(tick.numTrades && { numTrades: 0 }),
            };

            this.stampBarBounds(this.currentBar);
            this.ohlcDatas.push(this.currentBar);
            this.sliceEnd++;
        }

        // Update the temporary bar (which is the last bar in the array)
        const lastBar = this.ohlcDatas[this.ohlcDatas.length - 1];
        const lastBarIndex = this.ohlcDatas.length - 1;

        if (!lastBar?.open) {
            lastBar.open = lastPrice;
        }

        lastBar.close = lastPrice;
        lastBar.high = Math.max(lastBar.high, lastPrice);
        lastBar.low = Math.min(lastBar.low, lastPrice);
        lastBar.volume += volume;
        //data from rithmic
        if (tick.askVolume) {
            lastBar.askVolume += tick.askVolume;
        }
        if (tick.bidVolume) {
            lastBar.bidVolume += tick.bidVolume;
        }
        if (tick.numTrades) {
            lastBar.numTrades += tick.numTrades;
        }

        // Without a bar grid the tick timestamp is the only label available, so the bar
        // walks forward with it. With one, the bar keeps the label of the slot it
        // occupies - dragging that label forward is what let a finished bucket get
        // relabeled as the next one and then overwritten by it.
        if (!bounds) {
            lastBar.datetime = tick.datetime || Date.now();
            // lastBar.timestamp = tick.timestamp || Date.now();
        }

        // Incremental domain update
        if (lastBar.high > this.slicedHighest) {
            this.slicedHighest = lastBar.high;
            this.slicedHighestIdx = lastBarIndex;
        } else if (lastBarIndex === this.slicedHighestIdx && lastBar.high < this.slicedHighest) {
            // The highest bar was modified to be lower, so we must rescan.
            this.slicedHighestIdx = null; // Invalidate cache
        }

        if (lastBar.low < this.slicedLowest) {
            this.slicedLowest = lastBar.low;
            this.slicedLowestIdx = lastBarIndex;
        } else if (lastBarIndex === this.slicedLowestIdx && lastBar.low > this.slicedLowest) {
            // The lowest bar was modified to be higher, so we must rescan.
            this.slicedLowestIdx = null; // Invalidate cache
        }

        this.updateCurrentPriceLabel(lastPrice);
        this.draw();
    }

    //Methods
    getTime(dateIndex) {
        // const dateIndex = Math.floor(this.xScale.invert(x));
        if (!this.slicedData[dateIndex]) return null;

        const datetime = this.slicedData[dateIndex].datetime;

        // Determine if we should show year based on timeframe
        // If timeframe spans more than 60 days, show year
        if (this.slicedData.length > 1) {
            const firstTimestamp = this.slicedData[0].datetime;
            const lastTimestamp = this.slicedData[this.slicedData.length - 1].datetime;
            const timeSpan = lastTimestamp - firstTimestamp;
            const daysSpan = timeSpan / (1000 * 60 * 60 * 24);

            // For spans > 60 days (like weekly charts), show year
            if (daysSpan > 60) {
                return new Date(datetime).toLocaleString("en-US", {
                    month: "2-digit",
                    day: "2-digit",
                    year: "numeric",
                });
            }
        }

        // Default: show time for intraday charts
        return new Date(datetime).toLocaleString("en-US", {
            hour: "2-digit",
            minute: "2-digit",
        });
    }

    getIndicatorTopPos(index) {
        let totalHeight = 0;
        for (let x = 0; x < this.chartContainerOrder.length; x++) {
            let containerName = this.chartContainerOrder[x];
            const { name, height } = this.lowerIndicatorsData[containerName];
            if (x === index) break;
            totalHeight += height;
        }
        return totalHeight;
    }

    calcPriceDiff(currentPrice, crossHairPrice) {
        if (!currentPrice || !crossHairPrice) return {};

        const diff = crossHairPrice - currentPrice;
        const percent = (diff / currentPrice) * 100;

        return {
            difference: diff,
            percent: percent, // raw percent
            formatted: `${percent.toFixed(2)}%`, // nice string
        };
    }

    updateY____Label({ yLabel, yPercentLabel, gfx, txt, percentTxt, color }) {
        txt.text = yLabel;

        let { width, height } = TextMetrics.measureText(yLabel, this.darkTextStyle());
        try {
            gfx.clear();
        } catch (e) {
            console.log(e);
        }
        gfx.beginFill(color || 0x00ff00); // green

        gfx.lineStyle(1, 0x333333, 1);
        const padding = this.calculateLabelPadding();
        const x = this.width + padding - (this.margin.left + this.margin.right);
        txt.x = x;
        gfx.position.x = x;

        if (percentTxt) {
            percentTxt.text = yPercentLabel;
            percentTxt.x = x;
        }

        const coords = rightAxisMarkerTagLine({
            x,
            y: 0,
            w: width + padding,
            h: height + padding,
            padding,
        });

        gfx.drawPolygon(coords);

        gfx.endFill();
    }

    initXScale() {
        this.xScale = scaleLinear().range([0, this.width - (this.margin.left + this.margin.right)]);
    }
    initYScale() {
        this.priceScale = scaleLinear().range([this.mainChartContainerHeight, 0]);

        // Initialize volume scale for overlay (if volumeOverlay option is enabled)
        if (this.options.volumeOverlay) {
            this.volumeScale = scaleLinear().range([this.mainChartContainerHeight, 0]);
        }
    }
    initAxis() {
        this.yAxis = new PixiAxis({
            chart: this,
            type: "y",
            scale: this.priceScale,
            valueFinder: priceScaleValues,
            maxTicks: 5,
            tickSize: this.tickSize,
        });
        this.yAxis.container.position.x = this.width - this.margin.right;
        this.yAxis.container.position.y = 0;

        this.xAxis = new PixiAxis({
            chart: this,
            type: "x",
            scale: this.xScale,
            maxTicks: 5,
            valueAccessor: this.getTime.bind(this),
            valueFinder: timeScaleValues,
        });
        this.xAxis.container.position.x = this.margin.left;
        this.xAxis.container.position.y = this.mainChartContainerHeight;
    }

    setupPriceScales() {
        const { ohlcDatas } = this;
        if (!ohlcDatas.length) {
            return;
        }

        // Create combined data array (real + fake bars)
        const combinedData = this.fakeBars.length > 0 ? [...ohlcDatas, ...this.fakeBars] : ohlcDatas;

        this.slicedData = combinedData.slice(this.sliceStart, this.sliceEnd);
        const sd = this.slicedData;
        if (sd.length === 0) return;

        // Only update Y scale domain if not manually overridden
        let lowest = this.slicedLowest;
        let highest = this.slicedHighest;
        this._scanLoops = 0;

        if (!this.manualYScale) {
            // this.hasNewData = this.prevSliceStart !== this.sliceStart || this.prevSliceEnd !== this.sliceEnd;
            // // Check if the cached min/max indices are outside the current visible slice.
            // const isCacheInvalid = this.slicedHighestIdx === null || this.slicedLowestIdx === null || this.hasNewData;
            // if (isCacheInvalid) {
            let lowestIdx = -1,
                highestIdx = -1;

            if (this.options.chartType === "line") {
                const lineKey = this.options.lineKey;
                highest = -Infinity;
                lowest = Infinity;
                for (let i = 0; i < sd.length; i++) {
                    const val = sd[i][lineKey];
                    if (val > highest) {
                        highest = val;
                        highestIdx = i;
                    }
                    if (val < lowest) {
                        lowest = val;
                        lowestIdx = i;
                    }
                    this._scanLoops++;
                }
            } else {
                // Candlestick
                highest = -Infinity;
                lowest = Infinity;
                for (let i = 0; i < sd.length; i++) {
                    if (sd[i].high > highest) {
                        highest = sd[i].high;
                        highestIdx = i;
                    }
                    if (sd[i].low < lowest) {
                        lowest = sd[i].low;
                        lowestIdx = i;
                    }
                    this._scanLoops++;
                }
            }

            // Update cache with new values and their absolute indices
            this.slicedHighest = highest;
            this.slicedLowest = lowest;
            this.slicedHighestIdx = this.sliceStart + highestIdx;
            this.slicedLowestIdx = this.sliceStart + lowestIdx;
            // }
        }

        this.timestamps = sd.map(({ timestamp, datetime }) => timestamp || datetime);

        //DOMAIN
        this.xScale.domain([0, sd.length]);

        // Only update Y scale domain if not manually overridden
        if (!this.manualYScale) {
            let priceScalePadding = 2;

            if (lowest === null || highest === null || lowest === Infinity || highest === -Infinity) {
                lowest = 0;
                highest = 1;
            }

            const paddedLowest = roundTick(lowest - this.tickSize * priceScalePadding, this.tickSize);
            const paddedHighest = roundTick(highest + this.tickSize * priceScalePadding, this.tickSize);
            this.priceScale.domain([paddedLowest, paddedHighest]);

            //find the price ticks
            this.yAxis.render({ highest: paddedHighest, lowest: paddedLowest });
        }

        this.xAxis.render({
            values: this.timestamps,
        });

        // Set up volume scale domain if volumeOverlay is enabled
        if (this.options.volumeOverlay && this.volumeScale) {
            // Find max volume in visible data
            let maxVolume = 0;
            for (let i = 0; i < sd.length; i++) {
                const vol = sd[i].volume || 0;
                if (vol > maxVolume) {
                    maxVolume = vol;
                }
            }
            // Set domain from 0 to max volume (with some padding)
            this.volumeScale.domain([0, maxVolume * 1.1]);
        }
    }

    initScales() {
        this.initXScale();
        this.initYScale();

        this.initAxis();
        this.setupPriceScales();
        this.setYScale = (yScale) => {
            this.crossHairYScale = yScale;
        };
    }

    initDataViewable() {
        // this initializes for zoom and display purposes
        this.slicedData = [];
        this.sliceEnd = this.ohlcDatas.length;
        this.sliceStart = 0;
    }

    initIndicators() {
        this.lowerIndicatorsData = {};
        if (!this.options.withoutVolume) {
            this.lowerIndicatorsData = {
                volume: new Indicator({
                    name: "volume",
                    height: this.indicatorHeight,
                    data: [],
                    drawFn: drawVolume,
                    chart: this,
                    accessors: "volume",
                }),
            };
        }
        if (this.lowerIndicators.length) {
            this.lowerIndicators.forEach((indicator) => {
                this.lowerIndicatorsData[indicator.name] = new Indicator({
                    type: indicator.type,
                    name: indicator.name,
                    height: indicator.height || this.indicatorHeight,
                    lineColor: indicator.lineColor,
                    data: [],
                    drawFn: indicator.drawFn
                        ? indicator.drawFn
                        : indicator.type == "line" || indicator.type == "multi-line"
                        ? drawLine
                        : drawVolume,
                    chart: this,
                    accessors: indicator.accessors || indicator.name,
                    lines: indicator.lines || null, // Pass lines array for multi-line indicators
                    candlestickSets: indicator.candlestickSets || null,
                    extentFields: indicator.extentFields || null,
                    extentValueProvider: indicator.extentValueProvider || null,
                    disableCache: indicator.disableCache || false,
                    canGoNegative: indicator.canGoNegative || false,
                    centerZero: indicator.centerZero || false,
                });
            });
        }
        this.chartContainerOrder = [...Object.keys(this.lowerIndicatorsData)];
    }

    //layer is a number
    addToLayer(layerNumber, gfx) {
        const layerContainer = this.layers[layerNumber];
        if (layerContainer) {
            layerContainer.addChild(gfx);
            // Anything added outside init() belongs to an indicator/overlay, not the chart.
            // Remember it so a resize (which rebuilds every layer) can carry it over.
            if (!this._buildingStage && gfx) this.overlayLayers.set(gfx, layerNumber);
        } else {
            console.error(`Layer ${layerNumber} does not exist.`);
        }
    }

    // resize() destroys the whole stage and builds fresh layers. Lift indicator overlays off
    // first so they aren't destroyed with it; reattachOverlays() puts them back afterwards.
    detachOverlays() {
        this.overlayLayers.forEach((layerNumber, gfx) => {
            if (gfx.destroyed) {
                this.overlayLayers.delete(gfx);
                return;
            }
            gfx.parent?.removeChild(gfx);
        });
    }

    reattachOverlays() {
        this.overlayLayers.forEach((layerNumber, gfx) => {
            const layerContainer = this.layers[layerNumber];
            if (gfx.destroyed || !layerContainer) {
                this.overlayLayers.delete(gfx);
                return;
            }
            if (!gfx.parent) layerContainer.addChild(gfx);
        });
    }

    removeFromLayer(layerNumber, gfx) {
        this.overlayLayers.delete(gfx);
        const layerContainer = this.layers[layerNumber];
        if (gfx?.parent) {
            if (layerContainer && gfx.parent === layerContainer) {
                layerContainer.removeChild(gfx);
            } else {
                // Fallback if layer is wrong or gfx was moved
                gfx.parent.removeChild(gfx);
            }
        }
    }

    changeLayer(gfx, newLayerNumber) {
        if (gfx?.parent) {
            gfx.parent.removeChild(gfx);
        }
        this.addToLayer(newLayerNumber, gfx);
    }

    initContainers() {
        this.mainChartContainer = new Container();
        this.indicatorContainer = new Container();
        this.tradeWindowContainer = new Container();

        // Add market hours background directly to main container FIRST (bottom-most layer)
        this.mainChartContainer.addChild(this.marketHoursGfx);

        this.layer0Container = new Container();
        this.layer1Container = new Container();
        this.layer2Container = new Container();
        this.layer3Container = new Container();
        this.layer4Container = new Container();
        this.layer5Container = new Container(); //for text labels
        this.layer6Container = new Container(); //for text labels
        this.layer7Container = new Container(); //for text labels

        this.mainChartContainer.addChild(this.layer0Container);
        this.mainChartContainer.addChild(this.layer1Container);
        this.mainChartContainer.addChild(this.layer2Container);
        this.mainChartContainer.addChild(this.layer3Container);
        this.mainChartContainer.addChild(this.layer4Container);
        this.mainChartContainer.addChild(this.layer5Container);
        this.mainChartContainer.addChild(this.layer6Container);
        this.mainChartContainer.addChild(this.layer7Container);

        this.layers = {
            0: this.layer0Container,
            1: this.layer1Container,
            2: this.layer2Container,
            3: this.layer3Container,
            4: this.layer4Container,
            5: this.layer5Container,
            6: this.layer6Container,
            1000: this.layer7Container, //for text labels
        };

        this.addToLayer(1, this.candleStickWickGfx);
        this.addToLayer(1, this.candleStickGfx);
        this.addToLayer(1, this.priceGfx);
        this.addToLayer(3, this.borderGfx); // Layer 3 and 4 won't be masked

        this.addToLayer(4, this.currentPriceLabelAppendGfx);
        this.addToLayer(4, this.currentPriceTxtLabel);
        this.addToLayer(1, this.volGfx);

        this.addToLayer(2, this.volProfileGfx);

        // Add volume overlay graphics to layer 2 (above candlesticks but below crosshair)
        this.addToLayer(2, this.volumeLineGfx);
        this.addToLayer(2, this.avgVolumeLineGfx);

        // Add background text and position it in the center
        this.addToLayer(0, this.backgroundText);
        this.backgroundText.position.x = (this.width - (this.margin.left + this.margin.right)) / 2;
        this.backgroundText.position.y = this.mainChartContainerHeight / 2;
        this.pixiApp.stage.addChild(this.indicatorContainer);
        this.pixiApp.stage.addChild(this.mainChartContainer);
        const lastDataPoint = this.ohlcDatas.slice(-1)[0];
        if (lastDataPoint) {
            const price = this.options.chartType === "line" ? lastDataPoint[this.options.lineKey] : lastDataPoint.close;
            this.updateCurrentPriceLabel(price);
        }
    }
    initGraphics() {
        this.candleStickGfx = new Graphics();
        this.candleStickWickGfx = new Graphics();
        this.priceGfx = new Graphics();
        this.volGfx = new Graphics();
        this.volProfileGfx = new Graphics();
        this.crossHairYGfx = new Graphics();
        this.crossHairXGfx = new Graphics();
        this.borderGfx = new Graphics();

        // Market hours background graphics
        this.marketHoursGfx = new Graphics();

        // Volume overlay graphics (for drawing volume as lines on main chart)
        this.volumeLineGfx = new Graphics();
        this.avgVolumeLineGfx = new Graphics();

        // Background watermark text
        const watermarkText = this.fullSymbol || "hello world";
        this.backgroundText = new Text(
            watermarkText,
            new TextStyle({
                fontFamily: "Arial",
                fontSize: this.mainChartContainerHeight / 2,
                fontWeight: "bold",
                fill: 0xfff5ff,
                align: "center",
            })
        );
        this.backgroundText.alpha = 0.2;

        this.backgroundText.anchor.set(0.5, 0.5);
    }
    initTradeWindow() {
        //TRADE WINDOW
        this.tradeWindowGfx = new Graphics();
        this.TW_BuyButtonGfx = new Graphics();
        this.TW_BuyButtonGfx.interactive = true;
        this.TW_BuyButtonGfx.buttonMode = true;
        this.BuyButtonClick = (e) => {
            // Add your click handler code here
            console.log(this.TW_BUY.text);
            console.log(e);

            const priceType = this.TW_BUY.text === "LIMIT" ? 1 : 4;

            this.sendOrder({ transactionType: 1, limitPrice: this.TW_Price, priceType, symbolData: { fullSymbol: this.fullSymbol, exchange: this.exchange } });
            // console.log(`Buy ${this.TW_BUY.text} Button clicked!`);
        };
        this.TW_BuyButtonGfx.on("click", this.BuyButtonClick);
        this.TW_SellButtonGfx = new Graphics();
        this.TW_SellButtonGfx.interactive = true;
        this.TW_SellButtonGfx.buttonMode = true;
        this.SellButtonClick = (e) => {
            // Add your click handler code here
            console.log(this);
            console.log(e);

            console.log(this.TW_SELL.text);
            const priceType = this.TW_SELL.text === "LIMIT" ? 1 : 4;

            // console.log(`Sell ${this.TW_SELL.text} Button clicked!`);
            this.sendOrder({ transactionType: 2, limitPrice: this.TW_Price, priceType, symbolData: { fullSymbol: this.fullSymbol, exchange: this.exchange } });
        };
        this.TW_SellButtonGfx.on("click", this.SellButtonClick);
        this.tradeWindowContainer.addChild(this.tradeWindowGfx);
        this.tradeWindowContainer.addChild(this.TW_BuyButtonGfx);
        this.tradeWindowContainer.addChild(this.TW_SellButtonGfx);

        this.TW_symbol = new Text(this.fullSymbol, this.darkTextStyle());
        this.TW_exchange = new Text(this.exchange, this.darkTextStyle());
        this.TW_exchange.resolution = 10;
        this.TW_value = new Text("", this.darkTextStyle());
        this.TW_BUY = new Text("BUY", this.darkTextStyle());
        this.TW_BUY.interactive = true;
        this.TW_BUY.on("click", this.BuyButtonClick);
        this.TW_SELL = new Text("SELL", this.darkTextStyle());
        this.TW_SELL.interactive = true;
        this.TW_SELL.on("click", this.SellButtonClick);
        this.tradeWindowContainer.addChild(this.TW_symbol);
        this.tradeWindowContainer.addChild(this.TW_exchange);
        this.tradeWindowContainer.addChild(this.TW_value);
        this.tradeWindowContainer.addChild(this.TW_BUY);
        this.tradeWindowContainer.addChild(this.TW_SELL);
    }

    showTradeWindow(openTradeWindow, tradeData) {
        // Only show trade window if sendOrder function is available
        if (!this.sendOrder) return;

        this.tradeData = tradeData;
        this.openTradeWindow = openTradeWindow;

        // If position is locked, don't update
        if (this.setTradeWindowPosition) return;

        try {
            this.tradeWindowGfx?.clear();
            if (!openTradeWindow) {
                this.tradeWindowContainer.position.set(-1000, -1000);
                return;
            }
        } catch (e) {
            console.log(e);
            return;
        }

        // Update symbol text
        this.TW_symbol.text = this.fullSymbol?.fullSymbol || this.symbol?.symbol || "";
        this.TW_exchange.text = this.fullSymbol?.exchange || this.symbol?.exchange || "";

        // Position the trade window at mouse location
        this.tradeWindowContainer.position.set(this.mouseX, this.mouseY);

        // Draw background
        this.tradeWindowGfx.beginFill(0xcccccc);
        this.tradeWindowGfx.drawRect(0, 0, 200, 200);
        this.tradeWindowGfx.endFill();

        // Calculate price at cursor position
        this.TW_Price = roundTick(this.priceScale.invert(this.mouseY), this.tickSize);
        this.TW_value.text = priceFormatter.format(this.TW_Price);
        this.TW_value.position.set(25, 25);
        this.TW_symbol.position.set(25, 0);
        this.TW_exchange.position.set(125, 0);

        // Button positions
        const buttonsY = 50;
        const leftBtnX = 25;
        const rightBtnX = 125;
        const buttonWidth = 50;
        const buttonHeight = 20;

        // Draw sell button (red, left side)
        this.TW_SellButtonGfx.clear();
        this.TW_SellButtonGfx.beginFill(0xff0000);
        this.TW_SellButtonGfx.drawRect(leftBtnX, buttonsY, buttonWidth, buttonHeight);
        this.TW_SellButtonGfx.endFill();

        // Draw buy button (green, right side)
        this.TW_BuyButtonGfx.clear();
        this.TW_BuyButtonGfx.beginFill(0x00ff00);
        this.TW_BuyButtonGfx.drawRect(rightBtnX, buttonsY, buttonWidth, buttonHeight);
        this.TW_BuyButtonGfx.endFill();

        // Update button text based on price relative to last price
        // If trade price > last price: BUY=STOP, SELL=LIMIT
        // If trade price < last price: BUY=LIMIT, SELL=STOP
        this.TW_BUY.position.set(rightBtnX, buttonsY);
        const BUY_TXT = !this.lastPrice ? "" : this.TW_Price > this.lastPrice ? "STOP" : "LIMIT";
        this.TW_BUY.text = BUY_TXT;

        this.TW_SELL.position.set(leftBtnX, buttonsY);
        const SELL_TXT = !this.lastPrice ? "" : this.TW_Price < this.lastPrice ? "STOP" : "LIMIT";
        this.TW_SELL.text = SELL_TXT;
    }

    initCrossHair() {
        //LABELS
        this.dateLabelAppendGfx = new Graphics();
        this.dateLabelTopGfx = new Graphics();
        this.priceLabelAppendGfx = new Graphics();
        this.currentPriceLabelAppendGfx = new Graphics();
        this.darkTextStyle = (opts = {}) => {
            const { fontFamily = "Arial", fontSize, fontWeight = "bold", fill = 0x333333, align = "center", userEvents = "none" } = opts;

            // Calculate default font size based on margins if not provided
            const defaultFontSize = fontSize || this.calculateCrosshairFontSize();

            return new TextStyle({
                fontFamily,
                fontSize: defaultFontSize,
                fontWeight,
                fill,
                align,
                userEvents,
            });
        };

        this.dateTxtLabel = new Text("", this.darkTextStyle());
        this.dateTxtLabel.anchor.x = 0.5;
        this.dateTxtTopLabel = new Text("", this.darkTextStyle());
        this.dateTxtTopLabel.anchor.x = 0.5;
        this.priceTxtLabel = new Text("", this.darkTextStyle());
        this.priceTxtLabel.anchor.y = 0.5;
        this.percentTxtLabel = new Text("", this.darkTextStyle());
        this.percentTxtLabel.anchor.y = 0.5;
        this.currentPriceTxtLabel = new Text("", this.darkTextStyle());
        this.currentPriceTxtLabel.anchor.y = 0.5;

        this.onMouseMove = (e) => {
            this.setMouse(e);
            if (!this.crosshair && !this.drag) return;

            // const price = this.priceScale.invert(this.mouseY);

            this.updateDateCrossHairLabel();
            this.updatePriceCrossHairLabel();
            if (this.openTradeWindow) {
                this.showTradeWindow(this.openTradeWindow);
            }
            if (this.drag && !this.gesture && !this.isVerticalZooming) {
                // console.log(`Drag detected in crosshair onMouseMove: drag=${this.drag}, manualYScale=${this.manualYScale}`);

                // Handle both horizontal and vertical dragging
                let horizontalDrag = false;

                // Handle horizontal (timeline) dragging
                if (!this.prevMouseX) {
                    this.prevMouseX = this.mouseX;
                } else {
                    this.deltaDrag = this.mouseX - this.prevMouseX;
                    if (Math.abs(this.deltaDrag) >= 5 && Math.abs(this.deltaDrag) >= this.candleWidth) {
                        horizontalDrag = true;
                    }
                }

                // Handle vertical (price) dragging when Y scale is manual
                if (this.manualYScale && this.prevMouseY !== null) {
                    const deltaY = this.mouseY - this.prevMouseY;
                    if (Math.abs(deltaY) >= 2) {
                        this.handleVerticalPan(deltaY);
                        this.prevMouseY = this.mouseY;
                    }
                }

                // Execute horizontal drag if detected
                if (horizontalDrag) {
                    // Manage fake bars BEFORE panning when in manual Y scale mode
                    if (this.manualYScale) {
                        this.manageFakeBars(this.deltaDrag);
                    }

                    // Always do normal panning
                    if (this.deltaDrag > 0) {
                        this.dragRight();
                    } else if (this.deltaDrag < 0) {
                        this.dragLeft();
                    }

                    this.prevMouseX = this.mouseX;
                }
            }
        };
        this.getDate = (x) => {
            const dateIndex = Math.floor(this.xScale.invert(x));
            if (!this.slicedData[dateIndex]) return null;

            const timestamp = this.slicedData[dateIndex].timestamp || this.slicedData[dateIndex].datetime;

            // Determine if we should show year based on timeframe
            // If timeframe spans more than 60 days, show year without time
            if (this.slicedData.length > 1) {
                const firstTimestamp = this.slicedData[0].timestamp || this.slicedData[0].datetime;
                const lastTimestamp =
                    this.slicedData[this.slicedData.length - 1].timestamp || this.slicedData[this.slicedData.length - 1].datetime;
                const timeSpan = lastTimestamp - firstTimestamp;
                const daysSpan = timeSpan / (1000 * 60 * 60 * 24);

                // For spans > 60 days (like weekly/monthly charts), show year without time
                if (daysSpan > 60) {
                    return new Date(timestamp).toLocaleString("en-US", {
                        month: "2-digit",
                        day: "2-digit",
                        year: "numeric",
                    });
                }
            }

            // Default: show date and time for intraday/daily charts
            return new Date(timestamp).toLocaleString("en-US", {
                month: "2-digit",
                day: "2-digit",
                hour: "2-digit",
                minute: "2-digit",
            });
        };
        this.updatePriceCrossHairLabel = () => {
            if (!this.crosshair) return;
            let yLabel, yScale, yPercentLabel;
            if (this.crossHairYScale) {
                yScale = this.crossHairYScale;
                const rawValue = yScale.invert(this.mouseY - this.yMouseOffset + this.margin.top);

                // Determine appropriate decimal places based on scale range
                const [domainMin, domainMax] = yScale.domain();
                const range = Math.abs(domainMax - domainMin);

                let decimalPlaces;
                if (range < 1) {
                    decimalPlaces = 3; // Small values like 0.3-0.6
                } else if (range < 10) {
                    decimalPlaces = 2; // Medium small values
                } else if (range < 100) {
                    decimalPlaces = 1; // Medium values
                } else {
                    decimalPlaces = 0; // Large values like volume or prices
                }

                const value = Number(rawValue.toFixed(decimalPlaces));
                yLabel = value.toLocaleString(undefined, {
                    minimumFractionDigits: decimalPlaces,
                    maximumFractionDigits: decimalPlaces,
                });

                // Check if this is the volume indicator and has a current average
                const volumeIndicator = this.lowerIndicatorsData?.volume;
                if (volumeIndicator && volumeIndicator.currentAverage && volumeIndicator.currentAverage > 0) {
                    const percentFromAvg = ((value - volumeIndicator.currentAverage) / volumeIndicator.currentAverage) * 100;
                    yPercentLabel = `${percentFromAvg.toFixed(1)}%`;
                }
            } else if (this.options.volumeOverlay && this.volumeScale) {
                // Check if mouse is in upper half (volume overlay) or lower half (price)
                const chartMidpoint = this.mainChartContainerHeight / 2;

                if (this.mouseY < chartMidpoint) {
                    // Upper half - show volume with percentage from 20-period average
                    yScale = this.volumeScale;
                    const volumeValue = Math.floor(yScale.invert(this.mouseY));
                    yLabel = volumeValue.toLocaleString(); // Format with commas

                    // Calculate 20-period average for last visible bar
                    const avgPeriod = this.options.volumeAvgPeriod || 20;
                    const avgVolumes = calculateMovingAverage(this.slicedData, avgPeriod, "volume");
                    const lastAvgVolume = avgVolumes[avgVolumes.length - 1];

                    if (lastAvgVolume && lastAvgVolume > 0) {
                        const percentFromAvg = ((volumeValue - lastAvgVolume) / lastAvgVolume) * 100;
                        yPercentLabel = `${percentFromAvg.toFixed(1)}%`;
                    }
                } else {
                    // Lower half - show price with percentage from current price
                    yScale = this.priceScale;
                    const value = roundTick(yScale.invert(this.mouseY), this.tickSize);
                    yLabel = currencyFormatter.format(value);
                    const { difference, percent, formatted } = this.calcPriceDiff(this.lastPrice, value);
                    yPercentLabel = formatted;
                }
            } else {
                yScale = this.priceScale;
                const value = roundTick(yScale.invert(this.mouseY), this.tickSize);
                yLabel = currencyFormatter.format(value);
                const { difference, percent, formatted } = this.calcPriceDiff(this.lastPrice, value);
                yPercentLabel = formatted;
            }

            if (!yLabel) return;
            if (yLabel === this.yLabel) {
                return;
            } else {
                this.yLabel = yLabel;

                this.updateY____Label({
                    yLabel: this.yLabel,
                    gfx: this.priceLabelAppendGfx,
                    txt: this.priceTxtLabel,
                    percentTxt: this.percentTxtLabel,
                    yPercentLabel,
                });
            }
        };
        this.updateDateCrossHairLabel = () => {
            if (!this.crosshair) return;
            const candleMargin = this.candleWidth * 0.1;
            const halfWidth = this.candleWidth / 2;

            const candleOffset = candleMargin - halfWidth;
            let date = this.getDate(this.mouseX - candleOffset);

            if (!date) return;
            if (date === this.dateLabel) {
                return;
            } else {
                this.dateLabel = date;
                this.dateTxtLabel.text = this.dateLabel;
                let { width, height } = TextMetrics.measureText(this.dateLabel, this.darkTextStyle());
                //X Date Label
                this.dateLabelAppendGfx.clear();
                this.dateLabelAppendGfx.beginFill(0x00ff00); // green

                this.dateLabelAppendGfx.lineStyle(1, 0x333333, 1);

                const padding = this.calculateLabelPadding();
                const y = this.height - (this.margin.bottom + this.margin.top - padding);
                this.dateTxtLabel.position.y = y + padding;
                const coords = bottomAxisMarkerTagLine({
                    x: 0,
                    y: y,
                    w: width,
                    h: height,
                    padding,
                });

                this.dateLabelAppendGfx.drawPolygon(coords);

                this.dateLabelAppendGfx.endFill();

                // Top Date Label
                this.dateLabelTopGfx.clear();
                this.dateLabelTopGfx.beginFill(0x00ff00); // green
                this.dateLabelTopGfx.lineStyle(1, 0x333333, 1);

                const topY = 0;
                this.dateTxtTopLabel.text = this.dateLabel;
                this.dateTxtTopLabel.position.y = -(height + padding);

                const topCoords = topAxisMarkerTagLine({
                    x: 0,
                    y: topY,
                    w: width,
                    h: height,
                    padding,
                });

                this.dateLabelTopGfx.drawPolygon(topCoords);
                this.dateLabelTopGfx.endFill();
            }
        };
    }

    initLowerIndicators() {
        //add lower indicator containers
        this.chartContainerOrder.forEach((lowerIndicatorName, index) => {
            const indicator = this.lowerIndicatorsData[lowerIndicatorName];
            if (!indicator.initialized) {
                indicator.init();
                let { container, name, scale, gfx, initialized, height } = indicator;

                const yPos = this.mainChartContainerHeight + this.margin.top + this.getIndicatorTopPos(index);
                //place the container at some place
                container.position.x = this.margin.left;
                container.position.y = yPos;

                //new canvas height
                this.height = yPos + height + this.margin.bottom;
                //resize the canvas
                this.pixiApp.renderer.resize(this.width, this.height);
                //add indicator container to the chart
                this.indicatorContainer.addChild(container);
            } else {
                //setup the scales
                indicator.setupScales();

                //add axis
            }
        });

        // If there are no lower indicators, set the height to just the main chart + margins
        if (this.chartContainerOrder.length === 0) {
            this.height = this.mainChartContainerHeight + this.margin.top + this.margin.bottom;
            this.pixiApp.renderer.resize(this.width, this.height);
        }
    }

    setHitArea() {
        const { left, right, top, bottom } = this.margin;

        //add hit area for pointer events
        this.mainChartContainer.interactive = true;

        this.hitArea = new Rectangle(0, 0, this.width, this.mainChartContainerHeight);

        this.mainChartContainer.hitArea = this.hitArea;
        // console.log("setting hit area");

        // Add mask to clip graphics within the main chart area (excluding margins and volume indicator)
        // Apply mask only to layers 0, 1, 2 (chart graphics), not to layer 1 (which has axes)
        const maskGfx = new Graphics();
        maskGfx.beginFill(0xffffff);
        maskGfx.drawRect(0, 0, this.width - (left + right), this.mainChartContainerHeight);
        maskGfx.endFill();

        // Add mask to a dedicated layer so it can be shared
        this.layer0Container.addChild(maskGfx);

        // Apply the same mask to layers that need clipping (not axes/crosshair layers)
        this.layer0Container.mask = maskGfx;
        this.layer1Container.mask = maskGfx;
        this.layer2Container.mask = maskGfx;
    }

    resize(width, height, mainChartContainerHeight) {
        this.width = width;
        this.height = height;
        if (mainChartContainerHeight) {
            this.mainChartContainerHeight = mainChartContainerHeight;
        }

        this.detachOverlays();
        this.clearStage();

        this.init();
    }

    clearStage() {
        if (this.pixiApp && this.pixiApp.stage) {
            this.pixiApp.stage.removeChildren().forEach((child) => {
                if (child.destroy) {
                    child.destroy({ children: true, texture: true, baseTexture: true });
                }
            });

            // Make sure we don't keep stale references to destroyed overlay instances
            this.resetLoadingOverlay();
        }
    }

    init() {
        // Layer adds during init() are the chart's own graphics, rebuilt on every init
        this._buildingStage = true;
        this.slicedHighest = null;
        this.slicedLowest = null;
        this.slicedHighestIdx = null;
        this.slicedLowestIdx = null;

        // Calculate volume moving average on initialization
        this.calculateVolumeMovingAverage();

        // Pre-calculate market hour sessions
        this.calculateMarketHourSessions();

        this.initDataViewable();
        this.initScales();
        // this.initCandlesticks();
        this.initIndicators();
        this.initCrossHair();
        this.initGraphics();
        this.initContainers();
        if (this.sendOrder) {
            this.initTradeWindow();
        }
        this.initLowerIndicators();
        this.setHitArea();
        this.drawCrossHair();
        this._buildingStage = false;
        this.reattachOverlays();

        // Initialize chart state, graphics, etc.
        this.initialized = true;
        // Example: this.graphics = new PIXI.Graphics();
        // if (this.pixiApp) this.pixiApp.stage.addChild(this.graphics);
        console.log("INITIALIZED " + this.name);
        this.draw();
    }

    updateCurrentPriceLabel(price) {
        if (!price) return;

        if (
            !this.currentPriceLabelAppendGfx ||
            !this.currentPriceLabelAppendGfx?.transform ||
            !this.currentPriceLabelAppendGfx?.position ||
            !this.currentPriceTxtLabel
        )
            return;
        if (!this.lastPrice) {
            this.lastPrice = price;
        }
        const yScale = this.priceScale;
        const y = yScale(price);
        const currentPriceTxt = currencyFormatter.format(price, this.tickSize);

        const color = price > this.lastPrice ? 0x00ff00 : price < this.lastPrice ? 0xff0000 : 0xaaaaaa;

        this.currentPriceTxtLabel.y = y;
        this.currentPriceLabelAppendGfx.position.y = y;

        this.updateY____Label({
            yLabel: currentPriceTxt,
            gfx: this.currentPriceLabelAppendGfx,
            txt: this.currentPriceTxtLabel,
            color,
        });
        this.lastPrice = price;
    }

    drawCrossHair() {
        const { left, right, top, bottom } = this.margin;
        //Y Crosshair - spans full height including lower indicators
        this.crossHairYGfx.clear();
        this.crossHairYGfx.lineStyle(1, 0xffffff, 1);
        this.crossHairYGfx.moveTo(0, 0);
        this.crossHairYGfx.lineTo(0, this.innerHeight());

        //X Crosshair
        this.crossHairXGfx.clear();
        this.crossHairXGfx.lineStyle(1, 0xffff00, 1);
        this.crossHairXGfx.moveTo(0, 0);
        this.crossHairXGfx.lineTo(this.width - (right + left), 0);

        this.mainChartContainer.position.x = this.margin.left;
        this.mainChartContainer.position.y = this.margin.top;

        //Add chart borders
        this.borderGfx.clear();
        this.borderGfx.lineStyle(3, 0xaaaaaa, 1);

        const rightSide = this.width - (right + left);
        const bottomSide = this.mainChartContainerHeight;
        this.borderGfx.moveTo(0, 0);
        this.borderGfx.lineTo(rightSide, 0);
        this.borderGfx.lineTo(rightSide, bottomSide);
        this.borderGfx.lineTo(0, bottomSide);
        this.borderGfx.lineTo(0, 0);

        this.mainChartContainer
            // .on("mousewheel", (e) => {
            //     console.log(e);
            // })
            .on("pointerdown", (e) => {
                if (this.pointerdown) return;
                this.pointerdown = true;
                console.log("pointerdown event fired");
                this.onMouseMove(e);
                this.onDragStart();
            })
            .on("pointerup", (e) => {
                this.pointerdown = false;

                this.onDragEnd();
                // console.log(e.button);
                if (this.openTradeWindow && e.button !== 2) {
                    this.setTradeWindowPosition = true;
                } else {
                    this.setTradeWindowPosition = false;
                }
            })
            .on("pointerupoutside", () => this.onDragEnd())

            .on("pointermove", (e) => {
                // console.log("pointermove event fired, calling onMouseMove");
                try {
                    this.onMouseMove(e);
                } catch (error) {
                    console.error("Error in onMouseMove:", error);
                }
            });

        //yAxis
        // this.yAxis.container.position.x = this.width - this.margin.right;
        // this.yAxis.container.position.y = 0;
        this.addToLayer(3, this.yAxis.container); // Layer 3 won't be masked
        //xAxis - reposition after initLowerIndicators has expanded this.height
        this.xAxis.container.position.x = this.margin.left;
        this.xAxis.container.position.y = this.innerHeight();
        this.addToLayer(3, this.xAxis.container); // Layer 3 won't be masked
    }

    //Drag and zoom mouse events
    onDragStart() {
        // console.log("onDragStart");
        // console.log(this.mouseX);
        this.hideCrosshair();

        this.drag = this.mouseX;
        console.log(`onDragStart: Set drag to ${this.drag}`);

        // Always enable vertical panning when Y scale is manual
        if (this.manualYScale) {
            this.prevMouseY = this.mouseY;
            console.log(`Drag start: Set prevMouseY to ${this.prevMouseY} (manualYScale=${this.manualYScale})`);
        } else {
            console.log(`Drag start: manualYScale is false, not setting prevMouseY`);
        }
    }

    onDragEnd() {
        // console.log("onDragEnd");
        // console.log(this.mouseX);
        this.showCrosshair();
        this.drag = false;
        this.prevMouseX = false;

        // Reset vertical panning state
        this.prevMouseY = null;
    }

    setMouse(e) {
        const { left, right, top, bottom } = this.margin;
        if (e?.data?.global?.x) {
            this.mouseX = e.data.global.x;
            this.mouseY = e.data.global.y;
        } else if (e?.touches?.[0]?.screenX) {
            this.mouseX = e.touches[0].screenX;
            this.mouseY = e.touches[0].screenY;
        }
        this.mouseX = this.mouseX - left;
        this.mouseY = this.mouseY - top;
        if (
            (this.crosshair && (this.mouseX < 0 || this.mouseX > this.width - (right + left))) ||
            this.mouseY < 0 ||
            this.mouseY > this.height - (top + bottom)
        ) {
            this.hideCrosshair();
        } else if (!this.crosshair && this.mouseX > 0 && this.mouseX < this.width - (right + left)) {
            this.showCrosshair();
        }
        const spread = this.calculateLabelPadding();
        this.crossHairYGfx.position.x = this.mouseX;
        this.crossHairXGfx.position.y = this.mouseY;
        this.priceLabelAppendGfx.position.y = this.mouseY;
        this.dateLabelAppendGfx.position.x = this.mouseX;
        this.dateLabelTopGfx.position.x = this.mouseX;
        this.dateTxtLabel.x = this.mouseX;
        this.dateTxtTopLabel.x = this.mouseX;
        this.priceTxtLabel.y = this.mouseY - spread;
        this.percentTxtLabel.y = this.mouseY + spread;
    }

    onMouseMove(e) {
        console.log("onMouseMove: ENTRY");
        try {
            this.setMouse(e);
            console.log("onMouseMove: setMouse completed");
        } catch (error) {
            console.error("Error in setMouse:", error);
            return;
        }
        console.log(
            `onMouseMove: crosshair=${this.crosshair}, drag=${this.drag}, gesture=${this.gesture}, mouseX=${this.mouseX}, mouseY=${this.mouseY}`
        );
        if (!this.crosshair && !this.drag) {
            console.log("onMouseMove: returning early - no crosshair and no drag");
            return;
        }

        // const price = this.priceScale.invert(this.mouseY);

        this.updateDateCrossHairLabel();
        this.updatePriceCrossHairLabel();
        if (this.openTradeWindow) {
            this.showTradeWindow(this.openTradeWindow);
        }
        if (this.drag && !this.gesture) {
            console.log(`Drag detected: drag=${this.drag}, gesture=${this.gesture}, mouseX=${this.mouseX}, mouseY=${this.mouseY}`);
            // Handle both horizontal and vertical dragging
            let horizontalDrag = false;

            // Handle horizontal (timeline) dragging
            if (!this.prevMouseX) {
                this.prevMouseX = this.mouseX;
            } else {
                this.deltaDrag = this.mouseX - this.prevMouseX;
                if (Math.abs(this.deltaDrag) >= 5 && Math.abs(this.deltaDrag) >= this.candleWidth) {
                    horizontalDrag = true;
                }
            }

            // Handle vertical (price) dragging when Y scale is manual
            if (this.manualYScale && this.prevMouseY !== null) {
                const deltaY = this.mouseY - this.prevMouseY;
                if (Math.abs(deltaY) >= 2) {
                    this.handleVerticalPan(deltaY);
                    this.prevMouseY = this.mouseY;
                }
            }

            // Execute horizontal drag if detected
            if (horizontalDrag) {
                // Manage fake bars BEFORE panning when in manual Y scale mode
                if (this.manualYScale) {
                    this.manageFakeBars(this.deltaDrag);
                }

                // Always do normal panning
                if (this.deltaDrag > 0) {
                    this.dragRight();
                } else if (this.deltaDrag < 0) {
                    this.dragLeft();
                }

                this.prevMouseX = this.mouseX;
            }
        }
    }

    dragLeft() {
        if (this.longPress) return;
        //try to sub from left, and add to right
        const panAdjuster = this.slicedData.length / 1000 > 1 ? this.slicedData.length / 1000 : 1;
        const candleCount = Math.ceil((this.deltaDrag * (-1 * panAdjuster)) / this.candleWidth);
        const combinedLength = this.ohlcDatas.length + this.fakeBars.length;

        this.sliceStart = this.sliceStart + candleCount;
        // Always try to extend sliceEnd (it will be capped by draw/setupPriceScales if needed)
        this.sliceEnd = this.sliceEnd + candleCount;

        // Cap at combined length
        if (this.sliceEnd > combinedLength) {
            this.sliceEnd = combinedLength;
        }

        this.draw();
    }

    dragRight() {
        if (this.longPress) return;

        //try to sub from left, and add to left
        const candleCount = Math.ceil(this.deltaDrag / this.candleWidth);

        // console.log(`Move ${candleCount} candles`);
        this.sliceEnd = this.sliceEnd - candleCount;
        if (this.sliceStart == 0) {
            if (this.sliceStart === 0) {
                //load more data starting from 0 index of ohlc
                this.loadMoreData();
            }
        } else {
            this.sliceStart = this.sliceStart - candleCount;
        }
        this.draw();
    }

    zoomIn(delta) {
        const { takeFromLeft, takeFromRight, amountToZoom } = this.calcZoom(delta);

        this.sliceStart = this.sliceStart + Math.ceil(takeFromLeft * amountToZoom);
        this.sliceEnd = this.sliceEnd - Math.ceil(takeFromRight * amountToZoom);

        this.draw();
    }
    zoomOut(delta) {
        const { takeFromLeft, takeFromRight, amountToZoom } = this.calcZoom(delta);
        const combinedLength = this.ohlcDatas.length + this.fakeBars.length;

        this.sliceStart = this.sliceStart - Math.ceil(takeFromLeft * amountToZoom);
        this.sliceEnd = this.sliceEnd + Math.ceil(takeFromRight * amountToZoom);

        if (this.sliceStart < 0) this.sliceStart = 0;
        if (this.sliceEnd > combinedLength) this.sliceEnd = combinedLength;

        this.draw();
    }

    handleVerticalPan(deltaY) {
        // Get current domain
        const currentDomain = this.priceScale.domain();
        const [lowest, highest] = currentDomain;
        const range = highest - lowest;

        // console.log(`handleVerticalPan: deltaY=${deltaY}, current domain=[${lowest}, ${highest}], range=${range}`);

        // Calculate adjustment based on deltaY and sensitivity
        const adjustment = deltaY * this.panSensitivity * range;

        // Adjust the domain by moving both bounds (panning the view)
        const newLowest = lowest + adjustment;
        const newHighest = highest + adjustment;

        // console.log(`handleVerticalPan: adjustment=${adjustment}, new domain=[${newLowest}, ${newHighest}]`);

        // Update the price scale domain directly
        this.priceScale.domain([newLowest, newHighest]);

        // Re-render the axis with new domain
        this.yAxis.render({ highest: newHighest, lowest: newLowest });

        // Update current price label if it exists
        if (this.lastPrice) {
            this.updateCurrentPriceLabel(this.lastPrice);
        }
        this.draw();
    }

    manageFakeBars(deltaDrag) {
        const candleCount = Math.ceil(Math.abs(deltaDrag) / this.candleWidth);
        const combinedLength = this.ohlcDatas.length + this.fakeBars.length;

        if (deltaDrag < 0) {
            // Dragging left: check if at edge and add fake bars
            if (this.sliceEnd >= combinedLength) {
                this.generateFakeBars(candleCount);
            }
        } else {
            // Dragging right: remove fake bars if they exist
            if (this.fakeBars.length > 0) {
                const barsToRemove = Math.min(candleCount, this.fakeBars.length);
                this.fakeBars.splice(-barsToRemove, barsToRemove);
            }
        }

        // Note: No draw() call here - dragLeft/dragRight already call draw()
    }

    calcZoom(zoomType) {
        // zoomType = "scroll";
        this.fixSliceValues();

        const combinedLength = this.ohlcDatas.length + this.fakeBars.length;
        const zoomedLeft = this.sliceStart;
        const zoomedRight = combinedLength - this.sliceEnd;
        const totalZoomedAmount = zoomedLeft + zoomedRight;

        // Calculate visible window size
        const visibleWindowSize = this.sliceEnd - this.sliceStart;

        let amountToZoom, centered;

        if (zoomType === "scroll") {
            const zoomPerc = 0.1;
            // Use visible window size for zoom amount calculation
            amountToZoom = visibleWindowSize * zoomPerc;
            //determine how "centered" we are
            centered = this.mouseX / this.width;

            if (isNaN(centered)) {
                centered = 0.5;
            }
        } else {
            amountToZoom = Math.ceil(zoomType / this.candleWidth);
            //how many bars are in this many pixels?

            //determine how "centered" we are
            centered = 0.5;
        }

        const takeFromRight = 1 - centered;
        const takeFromLeft = 1 - takeFromRight;

        return { takeFromLeft, takeFromRight, amountToZoom };
    }

    drawMarketHoursBackground() {
        if (!this.slicedData.length || !this.marketHoursGfx || !this.marketHourSessions) {
            return;
        }

        // Cache key to avoid redrawing when nothing changed
        const cacheKey = `${this.sliceStart}-${this.sliceEnd}-${this.width}-${this.mainChartContainerHeight}`;
        if (this._lastMarketHoursCacheKey === cacheKey) {
            return; // Nothing changed, skip redraw
        }
        this._lastMarketHoursCacheKey = cacheKey;

        this.marketHoursGfx.clear();

        // Default colors - light grey for market hours, darker for after hours
        const marketHoursColor = this.options.marketHoursColor || 0x2a2a2a; // Light grey
        const afterHoursColor = this.options.afterHoursColor || 0x0a0a0a; // Darker grey/black
        const marketHoursAlpha = this.options.marketHoursAlpha || 0.4;
        const afterHoursAlpha = this.options.afterHoursAlpha || 0.6;

        const chartHeight = this.mainChartContainerHeight;
        this.candleWidth = (this.width - (this.margin.left + this.margin.right)) / this.slicedData.length;

        // Only draw sessions that overlap with the visible range
        this.marketHourSessions.forEach((session) => {
            // Skip sessions completely outside visible range
            if (session.endIndex < this.sliceStart || session.startIndex >= this.sliceEnd) {
                return;
            }

            // Calculate visible portion of this session
            const visibleStart = Math.max(session.startIndex, this.sliceStart);
            const visibleEnd = Math.min(session.endIndex, this.sliceEnd - 1);

            // Convert to sliced data coordinates (0-indexed relative to slicedData)
            const slicedStartIdx = visibleStart - this.sliceStart;
            const slicedEndIdx = visibleEnd - this.sliceStart;

            const startX = this.xScale(slicedStartIdx);
            const endX = this.xScale(slicedEndIdx);
            const width = endX - startX + this.candleWidth;

            const color = session.type === "market" ? marketHoursColor : afterHoursColor;
            const alpha = session.type === "market" ? marketHoursAlpha : afterHoursAlpha;

            this.marketHoursGfx.beginFill(color, alpha);
            this.marketHoursGfx.drawRect(startX - this.candleWidth / 2, 0, width, chartHeight);
            this.marketHoursGfx.endFill();
        });
    }

    drawAllCandles() {
        if (!this.slicedData.length) {
            return;
        }
        if (!this.candleStickGfx || !this.candleStickWickGfx) {
            return;
        }
        try {
            this.candleStickGfx.clear();
            this.candleStickWickGfx.clear();
        } catch (err) {
            // console.log("CLEAR() Error?");
            // console.log(err);
            return err;
        }

        this.candleWidth = (this.width - (this.margin.left + this.margin.right)) / this.slicedData.length;
        const halfWidth = this.candleWidth / 2;
        this.candleStickWickGfx.lineStyle(this.candleWidth * 0.1, 0xffffff, 0.9);
        const candleMargin = this.candleWidth * 0.1;
        const doubleMargin = candleMargin * 2;
        const strokeWidth = this.candleWidth * 0.1 > 2 ? 2 : this.candleWidth * 0.1;
        const halfStrokeWidth = strokeWidth / 2;
        const doubleStrokeWidth = strokeWidth * 2;
        this.candleStickGfx.lineStyle(strokeWidth, 0x111111, 0.9);

        this.slicedData.forEach((candle, i) => {
            // const x = this.xScale(candle.timestamp);
            const x = this.xScale(i);

            let open = this.priceScale(candle.open);
            let close = this.priceScale(candle.close);

            const high = this.priceScale(candle.high);
            const low = this.priceScale(candle.low);

            const isUp = open >= close;

            // Use different styling for fake bars
            if (candle.isFake) {
                this.candleStickGfx.beginFill(0x333333, 0.3); // Dark gray with transparency
            } else {
                this.candleStickGfx.beginFill(isUp ? 0x00ff00 : 0xff0000);
            }

            const height = Math.abs(open - close) || doubleStrokeWidth;
            const start = isUp ? close : open;
            // const end = isUp ? open : close;
            this.candleStickGfx.drawRect(
                x + candleMargin - halfWidth,
                start + halfStrokeWidth,
                this.candleWidth - doubleMargin,
                height - strokeWidth
            );

            this.candleStickWickGfx.moveTo(x, high);
            this.candleStickWickGfx.lineTo(x, low);
        });
    }

    registerDrawFn(name, drawFn) {
        this.customDrawFns[name] = drawFn;
    }

    unregisterDrawFn(name) {
        delete this.customDrawFns[name];
    }

    resetLoadingOverlay(destroyObjects = false) {
        if (destroyObjects) {
            if (this.loadingOverlay && !this.loadingOverlay.destroyed) {
                this.loadingOverlay.destroy({ children: true });
            }
            if (this.loadingOverlayBackground && !this.loadingOverlayBackground.destroyed) {
                this.loadingOverlayBackground.destroy();
            }
            if (this.loadingOverlayText && !this.loadingOverlayText.destroyed) {
                this.loadingOverlayText.destroy();
            }
        }

        this.loadingOverlay = null;
        this.loadingOverlayBackground = null;
        this.loadingOverlayText = null;
    }

    drawLoadingOverlay(message = "Loading...") {
        if (!this.layer7Container) {
            console.warn("[drawLoadingOverlay] layer7Container not available");
            return;
        }

        // Recreate if overlay doesn't exist or if background was destroyed
        const overlayInvalid =
            !this.loadingOverlay ||
            !this.loadingOverlayBackground ||
            !this.loadingOverlayText ||
            this.loadingOverlay?.destroyed ||
            this.loadingOverlayBackground?.destroyed ||
            this.loadingOverlayText?.destroyed;

        if (overlayInvalid) {
            this.resetLoadingOverlay(true);
            try {
                this.loadingOverlay = new Container();
                this.loadingOverlayBackground = new Graphics();
                this.loadingOverlayText = new Text(
                    message,
                    new TextStyle({
                        fontFamily: "Arial",
                        fontSize: 24,
                        fontWeight: "bold",
                        fill: 0xffffff,
                        align: "center",
                    })
                );

                this.loadingOverlay.addChild(this.loadingOverlayBackground);
                this.loadingOverlay.addChild(this.loadingOverlayText);
            } catch (error) {
                console.error("[drawLoadingOverlay] Failed to create loading overlay:", error);
                // Clean up any partially created objects
                this.resetLoadingOverlay();
                return;
            }
        }

        if (message && this.loadingOverlayText) {
            this.loadingOverlayText.text = message;
        }

        const width = this.width || 0;
        const height = this.height || 0;

        if (this.loadingOverlayBackground) {
            try {
                this.loadingOverlayBackground.clear();
                this.loadingOverlayBackground.beginFill(0x000000, 0.45);
                this.loadingOverlayBackground.drawRect(0, 0, width, height);
                this.loadingOverlayBackground.endFill();
            } catch (error) {
                console.warn("Failed to draw loading overlay background:", error);
                // Reset to null to trigger recreation on next call
                this.loadingOverlayBackground = null;
            }
        }

        if (this.loadingOverlayText) {
            try {
                this.loadingOverlayText.x = width / 2 - this.loadingOverlayText.width / 2;
                this.loadingOverlayText.y = height / 2 - this.loadingOverlayText.height / 2;
            } catch (error) {
                console.warn("Failed to position loading overlay text:", error);
                // Reset to null to trigger recreation on next call
                this.loadingOverlayText = null;
            }
        }

        // Only add to container if overlay was successfully created
        if (this.loadingOverlay && !this.layer7Container.children.includes(this.loadingOverlay)) {
            this.layer7Container.addChild(this.loadingOverlay);
        }
    }

    clearLoadingOverlay() {
        if (this.loadingOverlay && this.loadingOverlay.parent) {
            this.loadingOverlay.parent.removeChild(this.loadingOverlay);
        }
    }

    setDrawingSuspended(suspended) {
        const shouldSuspend = Boolean(suspended);
        if (shouldSuspend === this.drawSuspended) return;

        this.drawSuspended = shouldSuspend;
        if (!shouldSuspend && this.drawPending) {
            this.drawPending = false;
            this.draw();
        }
    }

    draw() {
        if (this.drawSuspended) {
            this.drawPending = true;
            return;
        }

        const drawStart = performance.now();
        let totalLoops = 0;

        this.fixSliceValues();

        const setupStart = performance.now();
        this.setupPriceScales();
        const setupEnd = performance.now();

        this.initLowerIndicators();

        // Draw market hours background (this should be drawn first, before candles)
        this.drawMarketHoursBackground();

        // this.setupTickVolumeScales();
        // this.drawPriceLine();
        // this.drawTickVolumeLine();
        if (this.options.chartType === "candlestick") {
            this.drawAllCandles();
        } else if (this.options.chartType === "line") {
            //this candleWidth needs to exist for the drag/pan to work
            this.candleWidth = (this.width - (this.margin.left + this.margin.right)) / this.slicedData.length;

            drawLine({
                lineColor: this.options.lineColor || 0x3b82f6,
                lineWidth: 2,
                yField: this.options.lineKey || "last",
                xScale: this.xScale,
                yScale: this.priceScale,
                data: this.slicedData,
                chartData: this,
                gfx: this.candleStickGfx,
            });
        } else if (this.options.chartType === "OHLC") {
            drawOHLC({
                chart: this,
                gfx: this.candleStickGfx,
                wickGfx: this.candleStickWickGfx,
            });
        }

        // Draw volume overlay if enabled
        if (this.options.volumeOverlay && this.volumeScale) {
            drawVolumeLines({
                volumeColor: this.options.volumeColor || 0x00ffff,
                avgVolumeColor: this.options.avgVolumeColor || 0xff6600,
                lineWidth: this.options.volumeLineWidth || 1.5,
                avgPeriod: this.options.volumeAvgPeriod || 20,
                xScale: this.xScale,
                yScale: this.volumeScale,
                data: this.slicedData,
                chartData: this,
                volumeGfx: this.volumeLineGfx,
                avgVolumeGfx: this.avgVolumeLineGfx,
            });
        }

        Object.keys(this.customDrawFns).forEach((name) => {
            const drawFn = this.customDrawFns[name];
            try {
                drawFn();
            } catch (error) {
                console.warn(`[GenericDataHandler] custom draw function failed: ${name}`, error);
            }
        });

        // if (this.isDrawOrders) {
        //     this.drawOrders.draw(this.orders);
        // }
        // if (this.isDrawProfile) {
        //     this.marketProfile.draw();
        // }
        // if (this.isDrawZigZag) {
        //     this.zigZag.draw();
        // }
        // if (this.isDrawSupplyDemandZones) {
        //     this.supplyDemandZones.draw();
        // }
        // if (this.isDrawPivotPoints) {
        //     this.drawPivotPoints?.draw();
        // }

        // Performance logging
        const drawEnd = performance.now();
        const drawTime = (drawEnd - drawStart).toFixed(2);
        const setupTime = (setupEnd - setupStart).toFixed(2);

        if (this._perfLogCount === undefined) this._perfLogCount = 0;
        this._perfLogCount++;

        // Log every 30 frames (~0.5s at 60fps)
        if (this._perfLogCount % 30 === 0) {
            const scanInfo = this._scanLoops > 0 ? `| Scanned: ${this._scanLoops} loops` : "";
            console.log(
                `[PERF] Chart ${this.name} Draw: ${drawTime}ms | Setup: ${setupTime}ms | Manual Y: ${this.manualYScale} | Slice: ${
                    this.sliceEnd - this.sliceStart
                } bars ${scanInfo}`
            );
        }
    }

    fixSliceValues() {
        const combinedLength = this.ohlcDatas.length + this.fakeBars.length;

        if (isNaN(this.sliceStart)) {
            this.sliceStart = 0;
        }
        if (isNaN(this.sliceEnd)) {
            this.sliceEnd = this.ohlcDatas.length;
        }
        if (this.sliceStart < 0) {
            this.sliceStart = 0;
        }
        if (this.sliceEnd > combinedLength) {
            this.sliceEnd = combinedLength;
        }
        if (this.sliceStart === 0) {
            while (this.sliceEnd <= this.sliceStart) {
                this.sliceEnd++;
            }
        } else {
            while (this.sliceEnd <= this.sliceStart) {
                this.sliceStart--;
            }
        }
    }

    updateData(newData) {
        const previousLength = Array.isArray(this.ohlcDatas) ? this.ohlcDatas.length : 0;
        const hadData = previousLength > 0;

        this.ohlcDatas = newData || [];
        this.stampAllBarBounds();
        const newLength = this.ohlcDatas.length;

        this.slicedHighestIdx = null; // Invalidate cache

        if (!hadData || previousLength === 0) {
            // First time we have data – show entire dataset
            this.initDataViewable();
        } else {
            const addedBars = Math.max(0, newLength - previousLength);

            if (addedBars > 0) {
                // Preserve the current viewport by shifting the slice window forward
                this.sliceStart += addedBars;
                this.sliceEnd += addedBars;
            }

            this.fixSliceValues();
        }

        this.calculateVolumeMovingAverage();
        this.calculateMarketHourSessions(); // Recalculate sessions when data changes
        this.draw();
    }

    showCrosshair() {
        if (!this.pixiApp?.stage) return console.log("no stage");
        this.crosshair = true;

        // The crosshair is the chart's own (rebuilt by init), not an overlay to carry across resizes
        const wasBuildingStage = this._buildingStage;
        this._buildingStage = true;
        this.addToLayer(3, this.crossHairXGfx);
        this.addToLayer(3, this.crossHairYGfx);
        if (this.sendOrder) {
            this.addToLayer(3, this.tradeWindowContainer);
        }
        //LABELS
        this.addToLayer(3, this.dateLabelAppendGfx);
        this.addToLayer(3, this.dateLabelTopGfx);
        this.addToLayer(4, this.priceLabelAppendGfx);
        //TEXT
        this.addToLayer(3, this.dateTxtLabel);
        this.addToLayer(3, this.dateTxtTopLabel);
        this.addToLayer(4, this.priceTxtLabel);
        this.addToLayer(4, this.percentTxtLabel);
        this._buildingStage = wasBuildingStage;
    }

    hideCrosshair() {
        if (!this.pixiApp?.stage) return console.log("no stage");
        this.crosshair = false;
        this.crossHairXGfx.parent?.removeChild(this.crossHairXGfx);
        this.crossHairYGfx.parent?.removeChild(this.crossHairYGfx);
        //LABELS
        this.dateLabelAppendGfx.parent?.removeChild(this.dateLabelAppendGfx);
        this.dateLabelTopGfx.parent?.removeChild(this.dateLabelTopGfx);
        this.priceLabelAppendGfx.parent?.removeChild(this.priceLabelAppendGfx);
        //TEXT
        this.dateTxtLabel.parent?.removeChild(this.dateTxtLabel);
        this.dateTxtTopLabel.parent?.removeChild(this.dateTxtTopLabel);
        this.priceTxtLabel.parent?.removeChild(this.priceTxtLabel);
        this.percentTxtLabel.parent?.removeChild(this.percentTxtLabel);
    }

    destroy() {
        console.log("destroy");
        // this.ohlcDatas.length = 0;
        this.clearLoadingOverlay();
        this.resetLoadingOverlay(true);
        this.overlayLayers.clear();
        this.initialized = false;
    }

    innerWidth() {
        return this.width - (this.margin.right + this.margin.left);
    }

    innerHeight() {
        return this.height - (this.margin.top + this.margin.bottom);
    }
}

const bottomAxisMarkerTagLine = ({ x, y, w, h, padding }) => [
    { x: x + 0, y: 0 + y - padding },
    { x: x - (w / 2 + padding), y: y },
    { x: x - (w / 2 + padding), y: padding + h + y + padding },

    { x: x + (w / 2 + padding), y: padding + h + y + padding },
    { x: x + (w / 2 + padding), y: y },
    { x: x + 0, y: 0 + y - padding },
];

const topAxisMarkerTagLine = ({ x, y, w, h, padding }) => [
    { x: x + 0, y: 0 + y + padding },
    { x: x - (w / 2 + padding), y: y },
    { x: x - (w / 2 + padding), y: y - (h + padding * 2) },

    { x: x + (w / 2 + padding), y: y - (h + padding * 2) },
    { x: x + (w / 2 + padding), y: y },
    { x: x + 0, y: 0 + y + padding },
];

const rightAxisMarkerTagLine = ({ x, y, w, h, padding }) => [
    { x: 0 - padding, y: 0 + y },
    { x: 0, y: -h / 2 + y },
    { x: w, y: -h / 2 + y },
    { x: w, y: h / 2 + y },
    { x: 0, y: h / 2 + y },
    { x: 0 - padding, y: 0 + y },
];

function roundTick(number, tick) {
    const ticks = 1 / tick;
    return (Math.round(number * ticks) / ticks).toFixed(2);
}

const priceFormatter = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
});
