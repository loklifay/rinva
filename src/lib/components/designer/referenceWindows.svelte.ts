import type { DesignerPanelPoint } from '#lib/types/settings.js';
import type { ReferenceView } from './referenceView';

/** Reference image over the canvas for viewing and the eyedropper; not part of the document. */
export interface ReferenceWindow {
    id: string;
    image: OffscreenCanvas;
    /** Fraction of the window's travel range, as for floating panels. */
    place: DesignerPanelPoint;
    width: number;
    height: number;
    /** `null` until fitted, because the viewport size is known only after layout. */
    view: ReferenceView | null;
    /** Percent. */
    opacity: number;
    /** A pinned window cannot be moved or resized. */
    pinned: boolean;
    /** A collapsed window is a single title row. */
    collapsed: boolean;
}

export const REFERENCE_SIZE = {
    width: 320,
    height: 240,
    minWidth: 160,
    minHeight: 120
} as const;

export const REFERENCE_OPACITY = { min: 20, max: 100 } as const;

/** Offset of each new window as a travel fraction, so it does not cover the previous one. */
const CASCADE_STEP = 0.04;

function createReferenceWindows() {
    let windows = $state<ReferenceWindow[]>([]);

    return {
        get windows(): ReferenceWindow[] {
            return windows;
        },

        open(image: OffscreenCanvas): void {
            const shift = (windows.length % 6) * CASCADE_STEP;
            windows.push({
                id: crypto.randomUUID(),
                image,
                place: { x: 0.55 + shift, y: 0.2 + shift },
                width: REFERENCE_SIZE.width,
                height: REFERENCE_SIZE.height,
                view: null,
                opacity: 100,
                pinned: false,
                collapsed: false
            });
        },

        update(id: string, patch: Partial<Omit<ReferenceWindow, 'id' | 'image'>>): void {
            const target = windows.find((item) => item.id === id);
            if (target) Object.assign(target, patch);
        },

        close(id: string): void {
            windows = windows.filter((item) => item.id !== id);
        },

        clear(): void {
            windows = [];
        }
    };
}

export const referenceWindows = createReferenceWindows();
