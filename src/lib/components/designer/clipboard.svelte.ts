import type { SelectionBounds } from '#lib/types/designer.js';

/**
 * The designer's internal clipboard. Holds a canvas, since `putImageData` writes transparent
 * pixels verbatim and punches a rectangular hole.
 */
export function createDesignerClipboard() {
    let content: OffscreenCanvas | null = null;
    let origin: SelectionBounds | null = null;

    function copy(canvas: OffscreenCanvas, bounds: SelectionBounds): boolean {
        if (bounds.width <= 0 || bounds.height <= 0) return false;
        content = canvas;
        origin = { ...bounds };
        return true;
    }

    /** Clipboard contents and where they came from. */
    function stored(): { canvas: OffscreenCanvas; bounds: SelectionBounds } | null {
        return content && origin ? { canvas: content, bounds: { ...origin } } : null;
    }

    return { copy, stored };
}
