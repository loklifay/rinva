import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { overlayStore } from '#lib/stores/overlay.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { updateStore } from '#lib/stores/update.svelte.js';

/**
 * Cold start is busy with decoding and listing, but the app is often opened for only a
 * few seconds via a file association, so the delay stays short.
 */
const STARTUP_DELAY_MS = 10_000;

/** A resident process runs for weeks, so the startup check alone would not repeat. */
const REPEAT_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** The background check reports nothing except an available update. */
async function checkQuietly(): Promise<void> {
    if (!settingsStore.state.behavior.checkUpdatesOnStartup) return;

    const status = await updateStore.check();
    if (status.kind !== 'available') {
        return;
    }

    toast.info(get(t)('update.toastAvailable', { values: { version: status.version } }), {
        action: {
            icon: 'download',
            label: get(t)('update.install'),
            run: () => overlayStore.set('update', true)
        }
    });
}

/** "Check now": opens the window on a new check, not on the result of an earlier one. */
export function checkForUpdatesNow(): void {
    void updateStore.check();
    overlayStore.set('update', true);
}

export function scheduleStartupUpdateCheck(): () => void {
    let repeat: ReturnType<typeof setInterval> | null = null;

    const startup = setTimeout(() => {
        void checkQuietly();
        repeat = setInterval(() => void checkQuietly(), REPEAT_INTERVAL_MS);
    }, STARTUP_DELAY_MS);

    return () => {
        clearTimeout(startup);
        if (repeat) clearInterval(repeat);
    };
}
