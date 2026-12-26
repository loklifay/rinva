import { logError } from './diagnostics.js';

export type UnsavedSource = 'designer' | 'library' | 'settings';

/**
 * Tells the backend whether quitting may lose work, so a tray quit waits longer for a busy window.
 * Values are pushed at once, since an effect would run only after a long synchronous operation.
 */
export function createUnsavedWork() {
    const unsaved = new Set<UnsavedSource>();
    let send: ((unsaved: boolean) => Promise<void>) | null = null;
    /** `null` until the backend has been told, and again after a failure. */
    let sent: boolean | null = null;

    function report() {
        const value = unsaved.size > 0;
        if (!send || sent === value) return;
        sent = value;
        send(value).catch((error) => {
            sent = null;
            logError('Failed to report unsaved work', error);
        });
    }

    return {
        set(source: UnsavedSource, value: boolean): void {
            if (value) unsaved.add(source);
            else unsaved.delete(source);
            report();
        },

        /** Sends the current value at once: a reloaded page replaces what the last one reported. */
        connect(next: (unsaved: boolean) => Promise<void>): void {
            send = next;
            sent = null;
            report();
        }
    };
}

export const unsavedWork = createUnsavedWork();
