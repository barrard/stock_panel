// Shared sizing for GenericPixiChart axis + crosshair labels.
// options.labelFontScale multiplies every label (default 2x).
// options.labelFontSize sets the base size before scaling (default 12).

export const DEFAULT_LABEL_FONT_SCALE = 2;
export const DEFAULT_LABEL_FONT_SIZE = 12;

export const getLabelFontScale = (options = {}) => options?.labelFontScale ?? DEFAULT_LABEL_FONT_SCALE;

export const getLabelFontSize = (options = {}, baseOverride) =>
    (baseOverride ?? options?.labelFontSize ?? DEFAULT_LABEL_FONT_SIZE) * getLabelFontScale(options);

// Grow right/bottom margins so the scaled labels fit. Never shrinks a margin.
export const getLabelMargin = (margin = {}, options = {}) => {
    const axisFontSizes = options?.axisFontSizes || {};
    const yFont = getLabelFontSize(options, axisFontSizes.y);
    const xFont = getLabelFontSize(options, axisFontSizes.x);
    const crosshairFont = getLabelFontSize(options);

    return {
        ...margin,
        // ~8 chars of bold Arial (e.g. "24512.25") plus a small gap
        right: Math.max(margin.right || 0, Math.ceil(Math.max(yFont, crosshairFont) * 5.2)),
        bottom: Math.max(margin.bottom || 0, Math.ceil(Math.max(xFont, crosshairFont) * 2.3)),
    };
};
