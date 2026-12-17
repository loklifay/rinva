import type { Layer, SharedSurface, SmartObjectData } from '#lib/types/designer.js';
import { context2d } from './canvas2d';

/**
 * Shared surfaces are immutable: each gets one replacement, which the layers keep sharing. Throws
 * if a surface cannot be drawn.
 */
export function surfaceRebuilder(
    width: number,
    height: number,
    draw: (target: OffscreenCanvasRenderingContext2D, source: OffscreenCanvas) => void
) {
    const replacements = new Map<string, SharedSurface>();

    function own<T extends OffscreenCanvas | null>(source: T): T | OffscreenCanvas {
        if (!source) return source;
        const canvas = new OffscreenCanvas(width, height);
        draw(context2d(canvas), source);
        return canvas;
    }

    function shared(surface: SharedSurface): SharedSurface {
        const known = replacements.get(surface.id);
        if (known) return known;
        const replacement = { id: crypto.randomUUID(), canvas: own(surface.canvas) };
        replacements.set(surface.id, replacement);
        return replacement;
    }

    return {
        own,
        smart: (smart: SmartObjectData | null): SmartObjectData | null =>
            smart?.filterMask ? { ...smart, filterMask: shared(smart.filterMask) } : smart,
        colorize: (layer: Layer): Pick<Layer, 'colorize'> =>
            layer.colorize?.result
                ? { colorize: { ...layer.colorize, result: shared(layer.colorize.result) } }
                : {}
    };
}
