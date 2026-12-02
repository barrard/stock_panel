import { useEffect, useState } from "react";

const OFF = { status: "off", expiration: null, asOf: null, underlyingPrice: null, strikes: [], totals: [] };

// 0DTE expiration = today's date in New York, as YYYY-MM-DD
const todayNY = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

// Re-check the date once a minute so a chart left open overnight rolls to the next 0DTE chain
const useNyDate = (active) => {
    const [date, setDate] = useState(todayNY);
    useEffect(() => {
        if (!active) return;
        setDate(todayNY());
        const id = setInterval(() => setDate(todayNY()), 60 * 1000);
        return () => clearInterval(id);
    }, [active]);
    return date;
};

/**
 * Live latest-snapshot GEX chain for one symbol's 0DTE expiration, from TD_service_lite's
 * SpyGexFeedService (`gex` channel → room gex:SYMBOL:YYYY-MM-DD).
 *
 * Only subscribes while `enabled`, so the chain isn't streamed when no GEX view is on.
 * The server sends one `gex:snapshot` on subscribe (and again after every reconnect, since the
 * Socket helper replays subscriptions), then `gex:update` patches carrying only changed strikes.
 *
 * Returns { status: "off" | "loading" | "live" | "unavailable", expiration, asOf, underlyingPrice,
 *           strikes: [{ strike, call, put }] } where call/put = { gex, openInterest, totalVolume, ... }
 *           and put.gex is already negative,
 *           totals: [{ t, netGex, callGex, putGex, underlyingPrice }] } - whole-chain GEX per
 *           minute (t = minute start, ms) for today's session.
 */
export default function useSpyGex(Socket, enabled, symbol = "SPY") {
    const [gex, setGex] = useState(OFF);
    const expiration = useNyDate(enabled);

    useEffect(() => {
        if (!enabled || !Socket) {
            setGex(OFF);
            return;
        }

        const params = { symbol, expiration };
        const rows = new Map();
        const totals = new Map();
        let seq = null;
        let asOf = null;
        let underlyingPrice = null;

        const isOurs = (d) => d?.symbol === symbol && d?.expiration === expiration;
        const publish = () =>
            setGex({
                status: "live",
                expiration,
                asOf,
                underlyingPrice,
                strikes: Array.from(rows.values()).sort((a, b) => a.strike - b.strike),
                totals: Array.from(totals.values()).sort((a, b) => a.t - b.t),
            });

        const onSnapshot = (d) => {
            if (!isOurs(d)) return;
            rows.clear();
            (d.strikes || []).forEach(({ strike, call, put }) => rows.set(strike, { strike, call, put }));
            totals.clear();
            (d.totals || []).forEach((total) => totals.set(total.t, total));
            seq = d.seq;
            asOf = d.asOf;
            underlyingPrice = d.underlyingPrice;
            publish();
        };

        const onUpdate = (d) => {
            if (!isOurs(d) || seq === null || d.seq <= seq) return;
            if (d.seq !== seq + 1) {
                // Missed a patch - ask for a fresh snapshot instead of drawing a drifted chain
                seq = null;
                Socket.emit("gex:subscribe", params);
                return;
            }
            seq = d.seq;
            asOf = d.asOf;
            if (d.underlyingPrice != null) underlyingPrice = d.underlyingPrice;
            if (d.total) totals.set(d.total.t, d.total);

            // A side patch is null when the side vanished, otherwise only the fields that changed
            (d.changedStrikes || []).forEach(({ strike, call, put }) => {
                const row = rows.get(strike) || { strike, call: null, put: null };
                const next = { ...row };
                if (call !== undefined) next.call = call === null ? null : { ...row.call, ...call };
                if (put !== undefined) next.put = put === null ? null : { ...row.put, ...put };
                rows.set(strike, next);
            });
            publish();
        };

        const onError = (d) => {
            if (d?.symbol && !isOurs(d)) return;
            setGex({ ...OFF, status: "unavailable", expiration });
        };

        setGex({ ...OFF, status: "loading", expiration });
        Socket.on("gex:snapshot", onSnapshot);
        Socket.on("gex:update", onUpdate);
        Socket.on("gex:error", onError);
        const release = Socket.subscribe("gex", params);

        return () => {
            release();
            Socket.off("gex:snapshot", onSnapshot);
            Socket.off("gex:update", onUpdate);
            Socket.off("gex:error", onError);
        };
    }, [Socket, enabled, symbol, expiration]);

    return gex;
}
