import { mayLeaveDesignerDocument } from './designer-leave.js';

export interface AppCloseDeps {
    window: { hide(): Promise<void>; close(): Promise<void> };
    quit(): Promise<void>;
    flushSettings(): Promise<void>;
    residentTrayActive(): Promise<boolean>;
}

/**
 * Window close and quit. An approved close fires the event again. Resident mode hides the window
 * to keep WebView2 warm, but only while its tray icon exists.
 */
export function createAppClose(deps: AppCloseDeps) {
    let confirmed = false;

    return {
        async onCloseRequested(event: { preventDefault(): void }): Promise<void> {
            if (confirmed) return;
            event.preventDefault();
            if (!(await mayLeaveDesignerDocument())) return;
            await deps.flushSettings();
            if (await deps.residentTrayActive().catch(() => false)) {
                await deps.window.hide();
                return;
            }
            confirmed = true;
            await deps.window.close();
        },

        async onQuit(): Promise<void> {
            if (!(await mayLeaveDesignerDocument())) return;
            await deps.flushSettings();
            confirmed = true;
            await deps.quit();
        }
    };
}
