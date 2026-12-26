import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import type { IconName } from '#lib/icons.js';
import { confirm } from '#lib/stores/confirm.svelte.js';
import { designerSession } from '#lib/stores/designerSession.svelte.js';
import { marksStore } from '#lib/stores/marks.svelte.js';
import { mayLeaveDesignerDocument } from './designer-leave.js';

export interface AppCloseDeps {
    window: { hide(): Promise<void>; close(): Promise<void>; show(): Promise<void> };
    quit(): Promise<void>;
    /** `false` when the settings file still lacks some edits after a retry. */
    flushSettings(): Promise<boolean>;
    residentTrayActive(): Promise<boolean>;
    /** Stops the backend's fallback exit for a tray quit request. */
    acknowledgeQuit(request: number): Promise<void>;
}

/**
 * Settles what ending the process would lose: unsaved designer edits, queued draft writes and
 * pending writes of the stores. `false` means the user chose to stay.
 */
export async function prepareAppExit(
    flushSettings: () => Promise<boolean>,
    showWindow: () => Promise<void> = async () => {}
): Promise<boolean> {
    if (!(await mayLeaveDesignerDocument())) return false;
    await designerSession.draftSettled();
    await marksStore.settled();

    const labels = get(t);
    const leaveWithout = async (title: string, message: string, icon: IconName) => {
        await showWindow();
        return confirm({
            title,
            message,
            confirmLabel: labels('dialogs.exitWithoutSettings'),
            variant: 'danger',
            icon,
            tone: 'contrast'
        });
    };
    if (
        !(await designerSession.librarySettled()) &&
        !(await leaveWithout(
            labels('dialogs.libraryNotSavedTitle'),
            labels('dialogs.libraryNotSavedMessage'),
            'pattern'
        ))
    ) {
        return false;
    }
    return (
        (await flushSettings()) ||
        leaveWithout(
            labels('dialogs.settingsNotSavedTitle'),
            labels('dialogs.settingsNotSavedMessage'),
            'settings'
        )
    );
}

/**
 * Window close and quit. An approved close fires the event again. Resident mode hides the window
 * to keep WebView2 warm, but only while its tray icon exists. Hiding asks nothing.
 */
export function createAppClose(deps: AppCloseDeps) {
    /** Permits the one close event that follows an approved exit. */
    let confirmed = false;

    const exit = async (leave: () => Promise<void>) => {
        confirmed = true;
        try {
            await leave();
        } catch (e) {
            confirmed = false;
            throw e;
        }
    };

    return {
        async onCloseRequested(event: { preventDefault(): void }): Promise<void> {
            if (confirmed) {
                confirmed = false;
                return;
            }
            event.preventDefault();
            if (await deps.residentTrayActive().catch(() => false)) {
                await deps.window.hide();
                return;
            }
            if (!(await prepareAppExit(deps.flushSettings))) return;
            await exit(() => deps.window.close());
        },

        /** `request` comes from the tray. Its acknowledgment leaves the decision to the user. */
        async onQuit(request: number): Promise<void> {
            const acknowledge = async () => {
                try {
                    await deps.acknowledgeQuit(request);
                    return true;
                } catch (e) {
                    console.error('Failed to acknowledge the quit request:', e);
                    return false;
                }
            };
            const acknowledged = await acknowledge();
            // In resident mode the window may be hidden, and the question must be visible.
            if (designerSession.hasUnsavedChanges) await deps.window.show();
            if (!(await prepareAppExit(deps.flushSettings, () => deps.window.show()))) {
                // The fallback exit still runs and would override the refusal.
                if (!acknowledged) await acknowledge();
                return;
            }
            await exit(() => deps.quit());
        }
    };
}
