import type { Rgb } from './colorRange';

/**
 * A document sample for panel eyedroppers and on-image editing. While armed, a left click on the
 * canvas goes to it instead of the tool; it clears on tool change or by its owner. The sample is
 * taken lazily because compositing below an adjustment layer is expensive.
 */
export interface DocumentPickRequest {
    cursor: string;
    press(sample: () => Rgb | null, event: PointerEvent | MouseEvent): void;
    drag?(sample: () => Rgb | null, event: PointerEvent): void;
    release?(): void;
}

let request = $state.raw<DocumentPickRequest | null>(null);
let dragging = $state(false);

export const documentPick = {
    get request(): DocumentPickRequest | null {
        return request;
    },

    /** Whether the request is being dragged; the live correction preview stays until it ends. */
    get dragging(): boolean {
        return dragging;
    },

    arm(next: DocumentPickRequest): void {
        request = next;
    },

    /** Clears the request only if `owner` still holds it, so a later foreign request stays. */
    disarm(owner: DocumentPickRequest): void {
        if (request === owner) request = null;
    },

    clear(): void {
        request = null;
    },

    press(sample: () => Rgb | null, event: PointerEvent | MouseEvent): DocumentPickRequest | null {
        const current = request;
        if (!current) return null;
        dragging = true;
        current.press(sample, event);
        return current;
    },

    release(owner: DocumentPickRequest): void {
        dragging = false;
        owner.release?.();
    }
};
