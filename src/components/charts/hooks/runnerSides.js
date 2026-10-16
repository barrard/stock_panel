// Both sides must cover the entire count. Legacy and rollout-spanning bars stay
// combined rather than inventing a direction for the unrecorded portion.
export function hasRunnerSides(bar) {
    return Number.isFinite(bar?.majahRunnahBid) && Number.isFinite(bar?.majahRunnahAsk) &&
        bar.majahRunnahBid >= 0 && bar.majahRunnahAsk >= 0 &&
        bar.majahRunnahBid + bar.majahRunnahAsk === bar.majahRunnah;
}

export function mapRunnerSides(bar) {
    const split = hasRunnerSides(bar);
    return {
        majahRunnahBid: bar.majahRunnahBid,
        majahRunnahAsk: bar.majahRunnahAsk,
        majahRunnahBidClose: split ? bar.majahRunnahBid : null,
        majahRunnahAskClose: split ? bar.majahRunnahAsk : null,
        majahRunnahBidNegative: split ? -bar.majahRunnahBid : null,
        majahRunnahLegacy: split ? null : (bar.majahRunnah ?? null),
    };
}

export function hasChaserSides(bar) {
    return Number.isFinite(bar?.majahChasahBid) && Number.isFinite(bar?.majahChasahAsk) &&
        bar.majahChasahBid >= 0 && bar.majahChasahAsk >= 0 &&
        bar.majahChasahBid + bar.majahChasahAsk === bar.majahChasah;
}

export function mapChaserSides(bar) {
    const split = hasChaserSides(bar);
    return {
        majahChasahBid: bar.majahChasahBid,
        majahChasahAsk: bar.majahChasahAsk,
        majahChasahBidClose: split ? bar.majahChasahBid : null,
        majahChasahAskClose: split ? bar.majahChasahAsk : null,
        majahChasahAskNegative: split ? -bar.majahChasahAsk : null,
        majahChasahLegacy: split ? null : (bar.majahChasah ?? null),
    };
}
