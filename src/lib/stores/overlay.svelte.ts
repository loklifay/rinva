/**
 * Layers above the viewer as a stack in opening order; Escape goes to the top one. Tracked
 * by id, not a counter, so a missed open/close cannot desync it.
 */
function createOverlayStore() {
    let stack = $state<string[]>([]);

    return {
        /** Opening an already open layer does not move it in the stack. */
        set(id: string, open: boolean): void {
            const known = stack.includes(id);
            if (open === known) return;
            stack = open ? [...stack, id] : stack.filter((layer) => layer !== id);
        },

        isOpen(id: string): boolean {
            return stack.includes(id);
        },

        /** The top layer, which receives Escape. */
        get top(): string | null {
            return stack.at(-1) ?? null;
        },

        /** Whether any layer is open; viewer hotkeys are inactive while one is. */
        get anyOpen(): boolean {
            return stack.length > 0;
        },

        get layers(): readonly string[] {
            return stack;
        }
    };
}

export const overlayStore = createOverlayStore();

/**
 * A layer as a read/write pair for `bind:open`: a modal closing itself writes straight to
 * `overlayStore`, so the owner needs no flag of its own.
 */
export function overlayLayer(id: string) {
    return {
        get open(): boolean {
            return overlayStore.isOpen(id);
        },
        set open(value: boolean) {
            overlayStore.set(id, value);
        }
    };
}
