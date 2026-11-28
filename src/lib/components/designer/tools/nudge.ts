import type { Point } from '#lib/types/designer.js';

const NUDGE_STEP = 1;
const NUDGE_STEP_LARGE = 10;

/** Arrows with Ctrl or Alt do not belong to the tool; they carry mode commands. */
export function arrowNudge(event: KeyboardEvent): Point | null {
    if (event.ctrlKey || event.metaKey || event.altKey) return null;
    const step = event.shiftKey ? NUDGE_STEP_LARGE : NUDGE_STEP;
    switch (event.key) {
        case 'ArrowLeft':
            return { x: -step, y: 0 };
        case 'ArrowRight':
            return { x: step, y: 0 };
        case 'ArrowUp':
            return { x: 0, y: -step };
        case 'ArrowDown':
            return { x: 0, y: step };
        default:
            return null;
    }
}
