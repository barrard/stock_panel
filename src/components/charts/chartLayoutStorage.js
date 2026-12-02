import { useDefaultLayout } from "react-resizable-panels";

// Page and chart settings that survive a refresh: timeframe, active tab, symbol,
// and resizable panel layouts. Everything lives under one key prefix so it can be
// cleared in one go (see clearChartSettings).

const PREFIX = "chartSettings:";

const hasStorage = () => typeof window !== "undefined" && !!window.localStorage;

export function loadSetting(key, fallback) {
	if (!hasStorage()) return fallback;
	try {
		const raw = window.localStorage.getItem(PREFIX + key);
		return raw === null ? fallback : JSON.parse(raw);
	} catch (e) {
		console.error(`[chartLayoutStorage] failed to read ${key}`, e);
		return fallback;
	}
}

export function saveSetting(key, value) {
	if (!hasStorage()) return;
	try {
		window.localStorage.setItem(PREFIX + key, JSON.stringify(value));
	} catch (e) {
		console.error(`[chartLayoutStorage] failed to save ${key}`, e);
	}
}

export function clearChartSettings() {
	if (!hasStorage()) return;
	const keys = [];
	for (let i = 0; i < window.localStorage.length; i++) {
		const key = window.localStorage.key(i);
		if (key?.startsWith(PREFIX)) keys.push(key);
	}
	keys.forEach((key) => window.localStorage.removeItem(key));
}

// Storage adapter for react-resizable-panels' useDefaultLayout, namespaced with the
// same prefix so panel layouts are cleared along with everything else.
export const panelLayoutStorage = {
	getItem: (name) => (hasStorage() ? window.localStorage.getItem(PREFIX + "layout:" + name) : null),
	setItem: (name, value) => {
		if (hasStorage()) window.localStorage.setItem(PREFIX + "layout:" + name, value);
	},
};

// Spread onto a PanelGroup: <PanelGroup {...usePanelLayout("my-group")}>. Every Panel
// inside needs a stable `id`, since saved layouts are keyed by panel id.
export function usePanelLayout(id) {
	const { defaultLayout, onLayoutChanged } = useDefaultLayout({ id, storage: panelLayoutStorage });
	return { defaultLayout, onLayoutChanged };
}
