import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { confirm } from '#lib/stores/confirm.svelte.js';
import { designerSession } from '#lib/stores/designerSession.svelte.js';

/**
 * Asks about unsaved edits before leaving a designer document. The designer answers
 * because only it can save. `true` allows leaving, `false` means the user stayed.
 */
type LeaveHandler = () => Promise<boolean>;

let handler: LeaveHandler | null = null;

export function registerDesignerLeave(next: LeaveHandler): () => void {
    handler = next;
    return () => {
        if (handler === next) handler = null;
    };
}

/** `null` when the designer is not mounted, so nobody can answer. */
export function askDesignerLeave(): Promise<boolean> | null {
    return handler ? handler() : null;
}

/**
 * Must run before the image changes: `activate()` resets the canvas and history.
 * Falls back to the generic `confirm` when the designer is not mounted.
 */
export async function mayLeaveDesignerDocument(): Promise<boolean> {
    if (!designerSession.hasUnsavedChanges) return true;
    return (
        (await askDesignerLeave()) ??
        (await confirm({
            title: get(t)('dialogs.unsavedDesignerTitle'),
            message: get(t)('dialogs.unsavedDesignerMessage'),
            confirmLabel: get(t)('designer.discardChanges'),
            variant: 'danger',
            icon: 'save',
            tone: 'contrast'
        }))
    );
}
