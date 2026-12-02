import { loadSavedIndicatorOptions } from '../drawFunctions/indicatorOptionsStorage';

export const DEFAULT_VOLUME_PROFILE_OPTIONS = Object.freeze({
    binMode: 'auto', binCount: 10, displayMode: 'total', width: 0.25, opacity: 0.65,
    bidColor: '#ef5350', askColor: '#26a69a', neutralColor: '#90a4ae', timeScope: 'visible', updateDelayMs: 150,
});

// Whitelist values: generated field metadata and unknown saved properties never enter settings.
export function normalizeVolumeProfileOptions(input = {}) {
    const result = { ...DEFAULT_VOLUME_PROFILE_OPTIONS };
    if (!input || typeof input !== 'object') return result;
    if (['auto', 'custom'].includes(input.binMode)) result.binMode = input.binMode;
    if (Number.isSafeInteger(input.binCount) && input.binCount > 0) result.binCount = input.binCount;
    if (['total', 'bidAsk', 'delta'].includes(input.displayMode)) result.displayMode = input.displayMode;
    for (const [key, min, max] of [['width', 0.05, 0.75], ['opacity', 0, 1], ['updateDelayMs', 0, 1000]]) {
        if (typeof input[key] === 'number' && Number.isFinite(input[key])) result[key] = Math.min(max, Math.max(min, input[key]));
    }
    for (const key of ['bidColor', 'askColor', 'neutralColor']) {
        if (typeof input[key] === 'string' && /^#[\da-f]{6}$/i.test(input[key])) result[key] = input[key];
    }
    return result;
}

export const VOLUME_PROFILE_OPTION_FIELDS = [
    { key: 'binMode', label: 'Bins', type: 'select', choices: [['auto', 'Auto — one per tick'], ['custom', 'Custom count']] },
    { key: 'binCount', label: 'Bin count', type: 'number', min: 1, max: Number.MAX_SAFE_INTEGER, step: 1, disabledUnless: { key: 'binMode', value: 'custom' } },
    { key: 'displayMode', label: 'Volume display', type: 'select', choices: [['total', 'Total'], ['bidAsk', 'Bid / ask / neutral'], ['delta', 'Delta (ask − bid)']] },
    { key: 'width', label: 'Fraction of plot width', type: 'number', min: 0.05, max: 0.75, step: 0.05 },
    { key: 'opacity', label: 'Opacity', type: 'number', min: 0, max: 1, step: 0.05 },
    { key: 'updateDelayMs', label: 'Pan / zoom settle delay (ms; 0 = every frame)', type: 'number', min: 0, max: 1000, step: 1 },
    { key: 'bidColor', label: 'Executed bid volume', type: 'color' },
    { key: 'askColor', label: 'Executed ask volume', type: 'color' },
    { key: 'neutralColor', label: 'Neutral / unclassified volume', type: 'color' },
    { key: 'timeScope', label: 'Time scope', type: 'select', choices: [['visible', 'Visible time range']] },
];

export function createVolumeProfileIndicator(saved = loadSavedIndicatorOptions('volumeProfile')) {
    return {
        id: 'volumeProfile', name: 'Volume Profile', enabled: false, instanceRef: null,
        drawFunctionKey: 'drawVolumeProfile',
        options: { ...normalizeVolumeProfileOptions(saved), fields: VOLUME_PROFILE_OPTION_FIELDS },
    };
}
