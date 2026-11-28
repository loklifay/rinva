import { listen } from '@tauri-apps/api/event';
import { clipboardHasImage } from '#lib/services/tauri/index.js';
import { logWarning } from '#lib/services/diagnostics.js';

const CHANGED_EVENT = 'clipboard-changed';

/**
 * Whether the clipboard holds an image. Watching never stops; the backend does not poll
 * and emits an event only when the content changes.
 */
function createClipboardStore() {
    let hasImage = $state(false);
    let started = false;

    async function start() {
        let eventSeen = false;
        try {
            // Subscribe before querying so a clipboard change in between is not missed.
            await listen<boolean>(CHANGED_EVENT, (event) => {
                eventSeen = true;
                hasImage = event.payload;
            });
            const available = await clipboardHasImage();
            if (!eventSeen) hasImage = available;
        } catch (e) {
            logWarning('Failed to watch the clipboard', e);
        }
    }

    return {
        get hasImage(): boolean {
            return hasImage;
        },

        ensureWatching(): void {
            if (started) return;
            started = true;
            void start();
        }
    };
}

export const clipboardStore = createClipboardStore();
