import type { AppearanceSettings, ScaleMode } from '#lib/types/index.js';

export interface ScaleRange {
    min: number;
    max: number;
    step: number;
}

/** Global interface scale, in percent. */
export const INTERFACE_SCALE_RANGE: ScaleRange = { min: 75, max: 200, step: 5 };

/** Per-mode scale applied on top of the global one, in percent. */
export const MODE_SCALE_RANGE: ScaleRange = { min: 75, max: 150, step: 5 };

/** WebView zoom limits; match the backend's `clamp_zoom`. */
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 3;

export function clampScalePercent(value: number, range: ScaleRange): number {
    if (!Number.isFinite(value)) return 100;
    const stepped = Math.round(value / range.step) * range.step;
    return Math.min(range.max, Math.max(range.min, stepped));
}

/** Global scale times mode scale. The backend's `startup_zoom` uses the same formula before the first frame. */
export function interfaceZoom(
    appearance: Pick<AppearanceSettings, 'interfaceScale' | 'modeScale'>,
    mode: ScaleMode
): number {
    const zoom = ((appearance.interfaceScale / 100) * appearance.modeScale[mode]) / 100;
    return Number.isFinite(zoom) ? Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom)) : 1;
}
