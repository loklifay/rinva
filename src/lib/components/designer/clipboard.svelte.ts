import type { PngBytes, SelectionBounds } from '#lib/types/designer.js';
import { clipboardSequence, copyPngToClipboard } from '#lib/services/tauri/index.js';

/** The system clipboard as the designer uses it; sequence numbers are `null` where unknown. */
export interface SystemClipboard {
    write(png: PngBytes): Promise<number | null>;
    sequence(): Promise<number | null>;
}

const tauriClipboard: SystemClipboard = {
    write: copyPngToClipboard,
    sequence: clipboardSequence
};

/**
 * Internal clipboard as a canvas, since `putImageData` would punch transparent holes. Copies
 * also go to the system clipboard, whose sequence number shows a copy made outside.
 */
export function createDesignerClipboard(system: SystemClipboard = tauriClipboard) {
    let content: OffscreenCanvas | null = null;
    let origin: SelectionBounds | null = null;
    /** Sequence number after the last copy reached the system clipboard; `null` if unknown. */
    let written: number | null = null;
    let generation = 0;
    let writes: Promise<void> = Promise.resolve();

    /** `png`, when given, is written to the system clipboard after earlier copies. */
    function copy(
        canvas: OffscreenCanvas,
        bounds: SelectionBounds,
        png?: Promise<PngBytes>
    ): boolean {
        if (bounds.width <= 0 || bounds.height <= 0) return false;
        content = canvas;
        origin = { ...bounds };
        written = null;
        const own = ++generation;
        if (png) {
            writes = writes.then(async () => {
                if (own !== generation) return;
                let sequence: number | null;
                try {
                    sequence = await system.write(await png);
                } catch (error) {
                    // The system clipboard may be held by another app; the internal copy stays.
                    console.warn('Clipboard copy failed:', error);
                    sequence = await system.sequence().catch(() => null);
                }
                if (own === generation) written = sequence;
            });
        }
        return true;
    }

    /** Clipboard contents and where they came from. */
    function stored(): { canvas: OffscreenCanvas; bounds: SelectionBounds } | null {
        return content && origin ? { canvas: content, bounds: { ...origin } } : null;
    }

    /** The internal copy, unless the system clipboard changed after it; then paste reads that. */
    async function current(): Promise<{ canvas: OffscreenCanvas; bounds: SelectionBounds } | null> {
        await writes;
        const own = stored();
        if (!own || written === null) return own;
        const now = await system.sequence().catch(() => null);
        return now === null || now === written ? own : null;
    }

    return { copy, stored, current };
}
