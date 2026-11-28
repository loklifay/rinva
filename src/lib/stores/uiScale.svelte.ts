import { logError } from '#lib/services/diagnostics.js';
import { setInterfaceZoom } from '#lib/services/tauri/index.js';
import type { ScaleMode } from '#lib/types/index.js';

let mode = $state<ScaleMode>('viewer');
let applied = $state(1);
let applyToken = 0;

/**
 * Interface scale: WebView zoom on top of Windows scaling. It does not scale the image;
 * 1:1 pixels use [`actualPixel`]. Has no store dependencies, so pure fit functions can read it.
 */
export const uiScale = {
    get mode(): ScaleMode {
        return mode;
    },

    setMode(next: ScaleMode) {
        mode = next;
    },

    /** Zoom the interface is currently rendered at. */
    get current(): number {
        return applied;
    },

    /** Replies can arrive out of order; the last requested zoom is the applied one. */
    async apply(zoom: number) {
        const token = ++applyToken;
        try {
            await setInterfaceZoom(zoom);
            if (token === applyToken) applied = zoom;
        } catch (error) {
            logError('set interface zoom', error);
        }
    }
};

/** CSS pixels taken by one image pixel shown at 1:1. */
export function actualPixel(): number {
    return 1 / applied;
}

/** Percent of actual size for `cssScale`, which is CSS pixels per image pixel. */
export function actualPercent(cssScale: number): number {
    return Math.round(cssScale * applied * 100);
}
