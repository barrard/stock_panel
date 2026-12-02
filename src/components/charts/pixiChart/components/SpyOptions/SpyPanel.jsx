import React, { useState, useEffect } from "react";
import styled from "styled-components";
import { GiPerspectiveDiceSixFacesRandom, GiScales, GiAmplitude } from "react-icons/gi";
import { MdShowChart, MdFormatAlignJustify, MdEqualizer, MdMultilineChart } from "react-icons/md";
import SpyChart, { defaultSpyIndicators } from "./SpyChart";
import { GEX_METRICS, GEX_SIDES } from "./DrawGexStrikes";

// Only the timeframes the server actually ships in the "spyCandles" payload
// (see TD_service_lite services/TD_Socket.js -> getSpyCandles handler).
const TIMEFRAMES = [
    { value: "spy1MinData", label: "1M" },
    { value: "spy5MinData", label: "5M" },
    { value: "spy30MinData", label: "30M" },
];

// Icon-only indicator toggles; the full name shows on hover
const INDICATOR_ICONS = {
    monteCarlo: <GiPerspectiveDiceSixFacesRandom />,
    strikes: <MdFormatAlignJustify />,
    gexTotal: <MdEqualizer />,
    gexFlow: <MdMultilineChart />,
    movingAverages: <MdShowChart />,
    vwap: <GiScales />,
    fibonacci: <GiAmplitude />,
};

// Joined segmented box for the timeframe buttons
const SegmentGroup = styled.div`
    display: flex;
    border: 1px solid #444;
    border-radius: 3px;
    overflow: hidden;

    & > button {
        border: none;
        border-radius: 0;
    }
    & > button + button {
        border-left: 1px solid #444;
    }
`;

const ToolbarButton = styled.button`
    display: inline-flex;
    align-items: center;
    padding: ${(props) => (props.$icon ? "3px 5px" : "3px 7px")};
    font-size: ${(props) => (props.$icon ? "14px" : "11px")};
    font-weight: 500;
    line-height: 1.1;
    white-space: nowrap;
    border-radius: 3px;
    border: 1px solid ${(props) => (props.active ? props.activeColor || "#0088ff" : "#444")};
    background: ${(props) => (props.active ? props.activeColor || "#0088ff" : "transparent")};
    color: ${(props) => (props.active ? "#fff" : "#aaa")};
    cursor: pointer;
    transition:
        background 0.15s,
        color 0.15s,
        border-color 0.15s;

    &:hover {
        color: #fff;
        border-color: ${(props) => props.activeColor || "#0088ff"};
    }
`;

/**
 * Self-contained SPY chart panel for the main (futures) page.
 *
 * Owns the toolbar state (timeframe, indicators, GEX strike-line metric/side) so the
 * controls can live above the chart instead of inside it.
 */
export default function SpyPanel({ Socket, height = 300 }) {
    const [spyLevelOne, setSpyLevelOne] = useState(null);

    const [timeframe, setTimeframe] = useState("spy1MinData");
    const [indicators, setIndicators] = useState(defaultSpyIndicators);
    const [gexMetric, setGexMetric] = useState("gex");
    const [gexSide, setGexSide] = useState("net");
    const strikesEnabled = indicators.find((ind) => ind.id === "strikes")?.enabled;

    const toggleIndicator = (id) => {
        setIndicators((prev) => prev.map((ind) => (ind.id === id ? { ...ind, enabled: !ind.enabled } : ind)));
    };

    useEffect(() => {
        Socket.on("spyLevelOne", (d) => {
            setSpyLevelOne(d);
        });
        const releaseLevelOne = Socket.subscribe("levelOne", { symbol: "SPY" });

        return () => {
            releaseLevelOne();
            Socket.off("spyLevelOne");
        };
    }, [Socket]);

    return (
        <>
            {/* Not a div: App.css turns every div directly inside .chart-panel (and the divs inside
                that) into a full-height column, which stacked each toolbar group on its own row.
                No bootstrap "row" either - its children go 100% wide. Overflow scrolls sideways. */}
            <header className="platform-toolbar">
                <SegmentGroup>
                    {TIMEFRAMES.map((tf) => (
                        <ToolbarButton key={tf.value} active={timeframe === tf.value} onClick={() => setTimeframe(tf.value)}>
                            {tf.label}
                        </ToolbarButton>
                    ))}
                </SegmentGroup>

                <div className="toolbar-divider" />

                <div className="toolbar-group">
                    {indicators.map((indicator) => (
                        <ToolbarButton
                            key={indicator.id}
                            active={indicator.enabled}
                            activeColor="#16a34a"
                            $icon={Boolean(INDICATOR_ICONS[indicator.id])}
                            title={indicator.name}
                            onClick={() => toggleIndicator(indicator.id)}
                        >
                            {INDICATOR_ICONS[indicator.id] || indicator.name}
                        </ToolbarButton>
                    ))}
                </div>

                {strikesEnabled && (
                    <>
                        <div className="toolbar-divider" />
                        <SegmentGroup title="Strike line metric">
                            {GEX_METRICS.map((m) => (
                                <ToolbarButton key={m.value} active={gexMetric === m.value} onClick={() => setGexMetric(m.value)}>
                                    {m.label}
                                </ToolbarButton>
                            ))}
                        </SegmentGroup>
                        <SegmentGroup title="Strike line side">
                            {GEX_SIDES.map((sd) => (
                                <ToolbarButton key={sd.value} active={gexSide === sd.value} onClick={() => setGexSide(sd.value)}>
                                    {sd.label}
                                </ToolbarButton>
                            ))}
                        </SegmentGroup>
                    </>
                )}
            </header>

            <SpyChart
                height={height}
                Socket={Socket}
                spyLevelOne={spyLevelOne}
                timeframe={timeframe}
                setTimeframe={setTimeframe}
                indicators={indicators}
                setIndicators={setIndicators}
                gexMetric={gexMetric}
                setGexMetric={setGexMetric}
                gexSide={gexSide}
                setGexSide={setGexSide}
                hideControls={true}
            />
        </>
    );
}
