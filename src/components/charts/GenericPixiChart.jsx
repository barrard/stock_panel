import React, { useRef, useEffect, useState } from "react";
import * as PIXI from "pixi.js";
import GenericDataHandler from "./GenericDataHandler";
import { getLabelMargin } from "./chartLabelSizing";
import { TICKS } from "../../indicators/indicatorHelpers/TICKS";

const RESIZE_SETTLE_DELAY_MS = 150;

function getNextTimeBar(data) {
    const { barType, barTypePeriod } = data;
    let time = barType === 1 ? 1 : barType === 2 ? 60 : barType === 3 ? 60 * 60 * 24 : 60 * 60 * 24 * 7;
    let nextTime = time * barTypePeriod * 1000;
    return nextTime;
}

export default function GenericPixiChart({
    // chartDataRef,
    // onDataUpdate,
    ohlcDatas = [],
    width = 1200,
    height = 600,
    symbol,
    fullSymbol = null,
    exchange = "CME",
    barType,
    barTypePeriod,
    loadData,
    Socket,
    onBarClick,
    // pixiApplicationRef,
    pixiDataRef,
    TouchGesture1Prop,
    TouchGesture2Prop,
    // newSymbolTimerRefProp,
    loadDataRefProp,
    // lastTradesRefProp,
    currentBarRefProp = {},
    tickSize,
    mainChartContainerHeight,
    fitContainerHeight = false,
    options = { chartType: "candlestick" },
    lowerIndicators = [],
    margin: marginProp = { top: 50, right: 100, left: 0, bottom: 40 },
    loadMoreData = () => {},
    onTimeRangeChange = null, // Optional callback for time range changes
    isLoading = false, // Loading state for data fetching
    name = "GenericPixiChart", // Name for logging purposes
    sendOrder = null, // Optional function to send orders - enables trade window when provided
    hideTimeRangeOverlay = false, // When true, suppress built-in time range overlay (parent renders its own)
    // Time-based charts pass their bar length and say which edge the feed labels a bar
    // by, so the chart can place a tick in the right bar on its own. Leave barSizeMs
    // null for tick/volume bars, where bar boundaries are the caller's to decide.
    barSizeMs = null,
    barLabel = "start",
    ...rest
}) {
    if (!fullSymbol) {
        fullSymbol = symbol;
    }

    const tickLookup = TICKS();
    const resolvedTickSize = tickSize ?? tickLookup?.[symbol];
    tickSize = resolvedTickSize && resolvedTickSize > 0 ? resolvedTickSize : 0.01;
    // Widen right/bottom margins so the scaled axis + crosshair labels fit
    const margin = getLabelMargin(marginProp, options);
    // Use provided refs or create them if not provided
    const PixiAppRef = useRef();
    const PixiChartRef = useRef();
    // Create internal ref if pixiDataRef not provided
    const internalPixiDataRef = useRef();
    const effectivePixiDataRef = pixiDataRef || internalPixiDataRef;
    const TouchGesture1 = useRef(TouchGesture1Prop);
    const TouchGesture2 = useRef(TouchGesture2Prop);
    const currentBarRef = useRef(currentBarRefProp);
    // const newSymbolTimerRef = useRef(newSymbolTimerRefProp);
    // const loadDataRef = useRef(loadDataRefProp);
    // const lastTradesRef = useRef(lastTradesRefProp || {});
    const tickSizeRef = useRef(tickSize);

    const [currentTimeBar, setCurrentTimeBar] = useState();

    // Mouse enter state for crosshair
    const [mouseEnter, setMouseEnter] = useState(false);
    const [touchMoveEvent, setTouchMoveEvent] = useState(false);
    const [longPressTimer, setLongPressTimer] = useState(false);
    const [gesture, setIsGesture] = useState(false);
    const [touch1, setTouch1] = useState(false);
    const [touch2, setTouch2] = useState(false);
    const [longPress, setLongPress] = useState(false);
    const [touch, setTouch] = useState(false);
    const [zoomGesture, setZoomGesture] = useState(false);
    const [openTradeWindow, setOpenTradeWindow] = useState(false);
    const [showResetButton, setShowResetButton] = useState(false);

    // Time range inputs - only used when onTimeRangeChange is provided
    const [startTime, setStartTime] = useState("");
    const [endTime, setEndTime] = useState("");
    const [numDays, setNumDays] = useState("");
    const [useNumDays, setUseNumDays] = useState(true); // Toggle between numDays and endTime
    const [showTimeRangePanel, setShowTimeRangePanel] = useState(() => {
        if (typeof window === "undefined") {
            return true;
        }
        return window.innerWidth >= 992;
    });
    const [isCompactRangeUI, setIsCompactRangeUI] = useState(() => {
        if (typeof window === "undefined") {
            return false;
        }
        return window.innerWidth < 992;
    });

    const clearLongPress = () => {
        clearInterval(longPressTimer);
        setLongPressTimer(false);
        setLongPress(false);
        setMouseEnter(false);
    };

    const clearGesture = () => {
        effectivePixiDataRef.current.gesture = false;

        setIsGesture(false);
    };

    const checkGesture = (e) => {
        if (e.touches.length === 2) {
            TouchGesture1.current = e.touches[0];
            TouchGesture2.current = e.touches[1];
            setIsGesture(true);
            clearLongPress();
            effectivePixiDataRef.current.gesture = true;
            return true;
        }
    };

    const error = !symbol;

    const getReservedIndicatorHeight = () => {
        const baseIndicatorHeight = 50;
        const defaultVolumeHeight = options?.withoutVolume ? 0 : baseIndicatorHeight;
        const customIndicatorHeight = (lowerIndicators || []).reduce(
            (total, indicator) => total + (indicator?.height || baseIndicatorHeight),
            0
        );

        return defaultVolumeHeight + customIndicatorHeight;
    };

    const resolveMainChartHeight = (containerHeight) => {
        if (typeof mainChartContainerHeight === "number") {
            return mainChartContainerHeight;
        }

        if (fitContainerHeight) {
            const reservedIndicatorHeight = getReservedIndicatorHeight();
            return Math.max(containerHeight - ((margin.top || 0) + (margin.bottom || 0) + reservedIndicatorHeight), 1);
        }

        return height;
    };

    useEffect(() => {
        console.log("generic pixi?");

        // if (error) return;
        if (!PixiChartRef.current) return console.log("No PixiChartRef.current");

        const container = PixiChartRef.current;
        const rect = container.getBoundingClientRect();

        // Use container dimensions, falling back to height prop if container has no height yet
        const initWidth = rect.width || width;
        const initHeight = rect.height || height;
        const initialMainChartHeight = resolveMainChartHeight(initHeight);

        console.log(`GenericPixiChart init - ${name}, w=${initWidth}, h=${initHeight}`);

        PixiAppRef.current = new PIXI.Application({
            width: initWidth,
            height: initHeight,
            backgroundColor: 0x000,
            antialias: true,
            resolution: window.devicePixelRatio || 1,
            autoDensity: true,
        });

        const canvas = PixiAppRef.current.view;
        canvas.style.display = "block"; // ✅ kills extra 6px gap
        canvas.style.width = "100%"; // follow container
        canvas.style.height = "100%"; // keep CSS box aligned with the container height
        canvas.style.margin = "0";
        canvas.style.padding = "0";
        canvas.style.boxSizing = "border-box";
        canvas.style.imageRendering = "pixelated"; // you already had this

        // PixiAppRef.current.view.style["image-rendering"] = "pixelated";
        PixiAppRef.current.stage.interactive = true;

        PixiChartRef.current.appendChild(PixiAppRef.current.view);

        // this will handle scrolling/zooming events
        PixiChartRef.current?.addEventListener(
            "mousewheel",
            (e) => {
                e.preventDefault();
            },
            { passive: false }
        );

        effectivePixiDataRef.current = new GenericDataHandler({
            ohlcDatas,
            pixiApp: PixiAppRef.current,
            currentBarRef,
            width: initWidth,
            height: initHeight,
            symbol,
            fullSymbol,
            exchange,
            margin,
            options,
            mainChartContainerHeight: initialMainChartHeight,
            tickSize: tickSizeRef.current,
            lowerIndicators,
            loadMoreData,
            name,
            sendOrder,
            barSizeMs,
            barLabel,
        });

        // Set up callback for manual scale changes
        effectivePixiDataRef.current.onManualScaleChange = setShowResetButton;
        // setPixiData(_pixiData);

        let lastRenderedWidth = Math.round(initWidth);
        let lastRenderedHeight = Math.round(initHeight);
        let pendingResize = null;
        let resizeSettleTimer = null;
        let isResizeActive = false;
        let tickerWasStarted = false;

        const beginResize = () => {
            if (isResizeActive) return;

            isResizeActive = true;
            effectivePixiDataRef.current?.setDrawingSuspended?.(true);

            const ticker = PixiAppRef.current?.ticker;
            if (!ticker) return;

            // Keep the current canvas bitmap visible, but stop spending GPU time
            // rendering the unchanged Pixi stage while CSS stretches it with the panel.
            tickerWasStarted = ticker.started;
            ticker.stop();
        };

        const endResize = (resumeDrawing = true) => {
            if (!isResizeActive) return;

            const ticker = PixiAppRef.current?.ticker;
            try {
                if (resumeDrawing) {
                    effectivePixiDataRef.current?.setDrawingSuspended?.(false);
                }
            } finally {
                if (resumeDrawing && ticker && tickerWasStarted) {
                    ticker.start();
                }

                tickerWasStarted = false;
                isResizeActive = false;
            }
        };

        const applyPendingResize = () => {
            if (!pendingResize || !PixiAppRef.current) return;

            const { width: nextWidth, height: nextHeight, mainChartHeight: nextMainChartHeight } = pendingResize;
            pendingResize = null;

            if (nextWidth === lastRenderedWidth && nextHeight === lastRenderedHeight) return;

            // Resize the backing buffer and rebuild the chart at its final size.
            PixiAppRef.current.renderer.resize(nextWidth, nextHeight);

            // autoDensity writes fixed pixel values here, so restore percentage sizing
            // and keep the canvas aligned with the panel after the final redraw.
            const canvas = PixiAppRef.current.view;
            if (canvas) {
                canvas.style.width = "100%";
                canvas.style.height = "100%";
            }

            effectivePixiDataRef.current?.resize(nextWidth, nextHeight, nextMainChartHeight);
            lastRenderedWidth = nextWidth;
            lastRenderedHeight = nextHeight;
        };

        // ResizeObserver to handle dynamic sizing
        const resizeCanvas = () => {
            const container = PixiChartRef.current;
            if (!container || !PixiAppRef.current) return;

            const nextWidth = Math.round(container.clientWidth);
            const nextHeight = Math.round(container.clientHeight);
            if (!nextWidth || !nextHeight) return;
            if (nextWidth === lastRenderedWidth && nextHeight === lastRenderedHeight && !pendingResize) return;

            pendingResize = {
                width: nextWidth,
                height: nextHeight,
                mainChartHeight: resolveMainChartHeight(nextHeight),
            };
            beginResize();

            // CSS keeps the existing canvas fitted to the panel during the drag.
            // Rebuild only once after resize events settle, at the exact final size.
            clearTimeout(resizeSettleTimer);
            resizeSettleTimer = setTimeout(() => {
                try {
                    applyPendingResize();
                } finally {
                    endResize();
                }
            }, RESIZE_SETTLE_DELAY_MS);
        };

        // Call initially and on container resize
        // resizeCanvas();

        const resizeObserver = new ResizeObserver(resizeCanvas);
        resizeObserver.observe(PixiChartRef.current);

        // NOTE: Socket listeners moved to individual chart implementations
        // This prevents conflicts when multiple charts are open with different symbols/timeframes
        // Each chart component (BetterTickChart, PixiChartV2, etc.) should handle their own socket events
        // if (Socket) {
        //     Socket.on("timeBarUpdate", (data) => {
        //         if (data.symbol !== effectivePixiDataRef.current.symbol.value) return;
        //         setCurrentTimeBar(data);
        //     });
        // }

        return () => {
            console.log("DESTROY PIXI CHART");

            resizeObserver.disconnect();
            clearTimeout(resizeSettleTimer);
            endResize(false);

            if (PixiAppRef.current) {
                PixiAppRef.current.destroy(true, true);
                PixiAppRef.current = null;
            }
            if (effectivePixiDataRef.current) {
                effectivePixiDataRef.current.destroy();
                // setPixiData(null);
                effectivePixiDataRef.current = null;
            }
            if (Socket) {
                Socket.off("timeBarUpdate");
            }
        };
    }, [symbol, barType?.value, barTypePeriod]);

    // Trade window effect - call showTradeWindow when openTradeWindow state changes
    useEffect(() => {
        if (!effectivePixiDataRef.current || !sendOrder) return;
        effectivePixiDataRef.current.showTradeWindow(openTradeWindow, fullSymbol);
    }, [openTradeWindow, sendOrder, fullSymbol]);

    useEffect(() => {
        const data = currentTimeBar;
        // if (!data || !ohlcDatas.length || !effectivePixiDataRef.current) return;
        if (!data || !effectivePixiDataRef.current || !ohlcDatas?.length) return;
        data.timestamp = data.datetime = data.datetime * 1000;

        if (data.askVolume.high || data.bidVolume.high) {
            alert("high");
        } else {
            data.volume = data.askVolume.low + data.bidVolume.low;
        }

        if (
            parseInt(data.barType) !== parseInt(barType?.value) ||
            parseInt(data.barTypePeriod) !== parseInt(barTypePeriod) ||
            data.symbol !== symbol
        ) {
            return;
        }

        const lastBar = ohlcDatas.slice(-1)[0];
        const nextTimeBar = getNextTimeBar(data);
        effectivePixiDataRef.current.updateCurrentPriceLabel(data.close);

        const newBar = {
            open: data.close,
            high: data.close,
            low: data.close,
            close: data.close,
            volume: 0,
            timestamp: data.timestamp + nextTimeBar,
        };

        // if (data.timestamp < lastBar.datetime + nextTimeBar) {
        //     //merge data
        //     lastBar.volume += data.volume;
        //     lastBar.high = lastBar.high < data.high ? data.high : lastBar.high;
        //     lastBar.low = lastBar.low < data.low ? data.low : lastBar.low;
        //     lastBar.close = lastBar.close;

        //     effectivePixiDataRef.current.replaceLast(lastBar);

        //     setOhlcDatas((ohlcDatas) => {
        //         ohlcDatas[0] = lastBar;
        //         return [...ohlcDatas];
        //     });
        // } else {
        effectivePixiDataRef.current.replaceLast(data);
        effectivePixiDataRef.current.prependData(newBar);

        // setOhlcDatas((ohlcDatas) => {
        //     ohlcDatas[0] = lastBar;
        //     return [...ohlcDatas, newBar];
        // });
        // }
    }, [currentTimeBar]);

    // CROSSHAIR
    useEffect(() => {
        if (!effectivePixiDataRef.current || !effectivePixiDataRef.current.showCrosshair || !effectivePixiDataRef.current.hideCrosshair) {
            debugger;
            return console.log("no pixidata?");
        }
        if (mouseEnter) {
            effectivePixiDataRef.current.showCrosshair();
        } else {
            effectivePixiDataRef.current.hideCrosshair();
        }
    }, [mouseEnter]);

    // Track previous ohlcDatas reference to detect when parent passes new array
    const prevOhlcDatasRef = useRef(ohlcDatas);

    // Update data handler when parent component provides completely new ohlcDatas array
    // This happens for: initial load, join changes, loadMoreData, etc.
    // This does NOT fire for real-time updates via setNewBar (which mutate the array directly)
    useEffect(() => {
        if (!effectivePixiDataRef.current) return;

        // Check if this is a new array reference (parent set new state)
        const isNewArray = prevOhlcDatasRef.current !== ohlcDatas;

        if (isNewArray) {
            if (ohlcDatas) {
                console.log("[GenericPixiChart] New ohlcDatas array detected, updating chart");
                effectivePixiDataRef.current.updateData(ohlcDatas);
            }
        }

        prevOhlcDatasRef.current = ohlcDatas;
    }, [ohlcDatas]);

    // Handle loading state overlay
    useEffect(() => {
        if (!effectivePixiDataRef.current) return;

        if (isLoading) {
            effectivePixiDataRef.current.drawLoadingOverlay?.();
        } else {
            effectivePixiDataRef.current.clearLoadingOverlay?.();
        }

        // Cleanup on unmount
        return () => {
            if (effectivePixiDataRef.current?.clearLoadingOverlay) {
                effectivePixiDataRef.current.clearLoadingOverlay();
            }
        };
    }, [isLoading]);

    useEffect(() => {
        let touch1MoveDiff;
        const touch1X = TouchGesture1.current?.clientX;
        const touch2X = TouchGesture2.current?.clientX;
        if (touch1 && touch2) {
            const before = Math.abs(touch1 - touch2);
            const after = Math.abs(touch1X - touch2X);
            if (before > after) {
                effectivePixiDataRef.current.zoomOut(before - after);
            } else if (before < after) {
                effectivePixiDataRef.current.zoomIn(after - before);
            }
        }
        setTouch1(touch1X);

        setTouch2(touch2X);
    }, [TouchGesture1.current?.clientX, TouchGesture2.current?.clientX]);

    const handleResetScale = () => {
        if (effectivePixiDataRef.current && effectivePixiDataRef.current.yAxis) {
            effectivePixiDataRef.current.yAxis.resetScale();
            effectivePixiDataRef.current.draw();
        }
    };

    useEffect(() => {
        const handleResize = () => {
            const compact = window.innerWidth < 992;
            setIsCompactRangeUI(compact);
            if (!compact) {
                setShowTimeRangePanel(true);
            }
        };

        window.addEventListener("resize", handleResize);
        return () => window.removeEventListener("resize", handleResize);
    }, []);

    const openNativeDatePicker = (event) => {
        if (typeof event?.target?.showPicker === "function") {
            event.target.showPicker();
        }
    };

    const handleTimeRangeSubmit = () => {
        if (!onTimeRangeChange || !startTime) {
            alert("Please provide a start date");
            return;
        }

        // Convert date string (YYYY-MM-DD) to timestamp at start of day (midnight)
        const startTimestamp = new Date(startTime + "T00:00:00").getTime();

        if (useNumDays) {
            // Using numDays mode
            if (!numDays || numDays <= 0) {
                alert("Please provide a valid number of days");
                return;
            }
            onTimeRangeChange({
                startTime: startTimestamp,
                numDays: parseInt(numDays),
            });
        } else {
            // Using endTime mode
            if (!endTime) {
                alert("Please provide an end date");
                return;
            }
            // Convert date string to timestamp at end of day (23:59:59.999)
            const endTimestamp = new Date(endTime + "T23:59:59.999").getTime();

            if (startTimestamp >= endTimestamp) {
                alert("Start date must be before end date");
                return;
            }

            onTimeRangeChange({
                startTime: startTimestamp,
                endTime: endTimestamp,
            });
        }
    };

    if (error) {
        return (
            <div style={{ border: "2px solid red", color: "#b91c1c", padding: 16, background: "#fef2f2" }}>
                <b>GenericPixiChart Error:</b> <br />
                <span>
                    Missing or invalid <code>symbol</code> prop. Please provide a symbol object with a <code>value</code> property.
                </span>
            </div>
        );
    }

    return (
        <div style={{ position: "relative", width: "100%", height: "100%" }}>
            {onTimeRangeChange && !hideTimeRangeOverlay && (
                <div
                    style={{
                        position: "absolute",
                        top: "10px",
                        left: "10px",
                        zIndex: 1000,
                        display: "flex",
                        flexDirection: "column",
                        gap: "6px",
                        alignItems: "flex-start",
                    }}
                >
                    {isCompactRangeUI && (
                        <button
                            onClick={() => setShowTimeRangePanel((prev) => !prev)}
                            style={{
                                padding: "4px 10px",
                                background: "rgba(0,0,0,0.7)",
                                color: "white",
                                border: "1px solid #666",
                                borderRadius: "4px",
                                fontSize: "12px",
                                cursor: "pointer",
                            }}
                        >
                            {showTimeRangePanel ? "Hide Range Loader" : "Load Historical Range"}
                        </button>
                    )}
                    {showTimeRangePanel && (
                        <div
                            style={{
                                display: "flex",
                                gap: "8px",
                                alignItems: isCompactRangeUI ? "flex-start" : "center",
                                background: "rgba(0, 0, 0, 0.7)",
                                padding: "8px",
                                borderRadius: "4px",
                                border: "1px solid #666",
                                flexWrap: isCompactRangeUI ? "wrap" : "nowrap",
                                maxWidth: isCompactRangeUI ? "360px" : "unset",
                            }}
                        >
                            <label style={{ color: "white", fontSize: "12px" }}>
                        Start Date:
                        <input
                            type="date"
                            value={startTime}
                            onChange={(e) => setStartTime(e.target.value)}
                            onFocus={openNativeDatePicker}
                            style={{
                                marginLeft: "4px",
                                padding: "4px",
                                background: "#222",
                                color: "white",
                                border: "1px solid #666",
                                borderRadius: "4px",
                                fontSize: "12px",
                            }}
                        />
                            </label>

                            <label style={{ color: "white", fontSize: "12px", display: "flex", alignItems: "center", gap: "4px" }}>
                        <input
                            type="checkbox"
                            checked={useNumDays}
                            onChange={(e) => setUseNumDays(e.target.checked)}
                            style={{ cursor: "pointer" }}
                        />
                        Days:
                        <input
                            type="number"
                            min="1"
                            value={numDays}
                            onChange={(e) => setNumDays(e.target.value)}
                            disabled={!useNumDays}
                            placeholder="# days"
                            style={{
                                width: "60px",
                                padding: "4px",
                                background: useNumDays ? "#222" : "#111",
                                color: useNumDays ? "white" : "#666",
                                border: "1px solid #666",
                                borderRadius: "4px",
                                fontSize: "12px",
                            }}
                        />
                            </label>

                            <label style={{ color: "white", fontSize: "12px", display: "flex", alignItems: "center", gap: "4px" }}>
                        <input
                            type="checkbox"
                            checked={!useNumDays}
                            onChange={(e) => setUseNumDays(!e.target.checked)}
                            style={{ cursor: "pointer" }}
                        />
                        End Date:
                        <input
                            type="date"
                            value={endTime}
                            onChange={(e) => setEndTime(e.target.value)}
                            onFocus={openNativeDatePicker}
                            disabled={useNumDays}
                            style={{
                                padding: "4px",
                                background: useNumDays ? "#111" : "#222",
                                color: useNumDays ? "#666" : "white",
                                border: "1px solid #666",
                                borderRadius: "4px",
                                fontSize: "12px",
                            }}
                        />
                            </label>

                            <button
                        onClick={handleTimeRangeSubmit}
                        style={{
                            padding: "4px 12px",
                            background: "#0066cc",
                            color: "white",
                            border: "1px solid #0052a3",
                            borderRadius: "4px",
                            cursor: "pointer",
                            fontSize: "12px",
                        }}
                    >
                        Load
                    </button>
                        </div>
                    )}
                </div>
            )}
            {showResetButton && (
                <button
                    onClick={handleResetScale}
                    style={{
                        position: "absolute",
                        top: "10px",
                        right: "10px",
                        zIndex: 1000,
                        padding: "5px 10px",
                        background: "#333",
                        color: "white",
                        border: "1px solid #666",
                        borderRadius: "4px",
                        cursor: "pointer",
                        fontSize: "12px",
                    }}
                >
                    Reset Scale
                </button>
            )}
            <div
                // className="col-6"
                ref={PixiChartRef}
                // style={{ border: "2px solid red" }}
                onContextMenu={
                    sendOrder
                        ? (e) => {
                              e.preventDefault();
                              setOpenTradeWindow((v) => !v);
                          }
                        : undefined
                }
                onMouseEnter={(e) => {
                    // console.log("onMouseEnter");
                    setMouseEnter(true);
                }}
                onTouchMove={(e) => {
                    // debugger;
                    // console.log("onTouchMove");
                    setTouchMoveEvent(e);
                    checkGesture(e);
                }}
                onTouchStart={(e) => {
                    checkGesture(e);
                    setTouch(true);
                    setMouseEnter(false);
                    effectivePixiDataRef.current.touches++;

                    if (!longPressTimer) {
                        const _longPressTimer = setTimeout(() => {
                            console.log("long press");
                            setLongPress(true);
                            setMouseEnter(true);
                        }, 1000);

                        setLongPressTimer(_longPressTimer);
                    }
                }}
                onTouchEnd={() => {
                    setTouch(false);
                    clearGesture();
                    setTouchMoveEvent(false);
                    setTouch1(false);
                    setTouch2(false);
                    setZoomGesture(false);
                    clearLongPress();
                    effectivePixiDataRef.current.touches--;
                }}
                onMouseLeave={() => {
                    // console.log("onMouseLeave");
                    clearLongPress();
                    setMouseEnter(false);
                    setLongPress(false);
                    setOpenTradeWindow(false);
                }}
                onPointerEnter={() => setMouseEnter(true)}
                onPointerLeave={() => setMouseEnter(false)}
                onWheel={(e) => {
                    if (e.deltaY > 0) {
                        // console.log("The user scrolled up");
                        effectivePixiDataRef.current.zoomOut("scroll");
                    } else {
                        // console.log("The user scrolled down");
                        effectivePixiDataRef.current.zoomIn("scroll");
                    }
                }}
                {...rest}
                style={{ width: "100%", height: "100%", touchAction: "none", padding: 0, margin: 0 }}
            />
        </div>
    );
}
