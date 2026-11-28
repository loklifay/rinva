import type { DesignerPanelPoint } from '#lib/types/settings.js';

export interface Size {
    width: number;
    height: number;
}

function fractionOf(offset: number, span: number): number {
    return span > 0 ? Math.min(1, Math.max(0, offset / span)) : 0;
}

/** Panel position from settings; a fraction outside 0…1 gives `null` (default position). */
export function readPanelPoint(
    point: DesignerPanelPoint | null | undefined
): DesignerPanelPoint | null {
    if (!point) return null;
    const valid = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1;
    return valid(point.x) && valid(point.y) ? point : null;
}

/** Converts the panel's top-left corner in window pixels to a fraction of its travel range. */
export function toFraction(
    pixels: DesignerPanelPoint,
    panel: Size,
    viewport: Size
): DesignerPanelPoint {
    return {
        x: fractionOf(pixels.x, viewport.width - panel.width),
        y: fractionOf(pixels.y, viewport.height - panel.height)
    };
}

/** Inverse of [`toFraction`]; the panel stays inside the window. */
export function toPixels(
    fraction: DesignerPanelPoint,
    panel: Size,
    viewport: Size
): DesignerPanelPoint {
    return {
        x: Math.round(Math.max(0, viewport.width - panel.width) * fraction.x),
        y: Math.round(Math.max(0, viewport.height - panel.height) * fraction.y)
    };
}

export function clampToViewport(
    pixels: DesignerPanelPoint,
    panel: Size,
    viewport: Size
): DesignerPanelPoint {
    return toPixels(toFraction(pixels, panel, viewport), panel, viewport);
}
