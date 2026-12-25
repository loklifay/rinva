import { logError } from '#lib/services/diagnostics.js';
import { matchesShortcut, matchShortcut } from './keymap';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import type { ShortcutSettings } from '#lib/types/settings.js';
import { designerSession } from '#lib/stores/designerSession.svelte.js';
import { overlayStore } from '#lib/stores/overlay.svelte.js';
import { contextMenuStore } from '#lib/stores/contextMenu.svelte.js';
import { toast } from '#lib/stores/toast.svelte.js';
import { errorText } from '#lib/errors.js';

export type ShortcutAction = keyof ShortcutSettings;
export type ShortcutHandler = () => void | boolean | Promise<void | boolean>;
export type ShortcutHandlers = Partial<Record<ShortcutAction, ShortcutHandler>>;

/**
 * Secondary, non-configurable shortcuts. They resolve to the action's own handler so
 * the handler cannot be forgotten.
 */
const ALTERNATE_SHORTCUTS: Record<string, ShortcutAction> = {
    Backspace: 'delete',
    'Alt+Enter': 'fullscreen',
    'Ctrl+Y': 'redo',
    'Shift+Slash': 'help'
};

export function resolveShortcutAction(event: KeyboardEvent): ShortcutAction | null {
    const configured = matchShortcut(event, settingsStore.state.shortcuts);
    if (configured) return configured;

    for (const [shortcut, action] of Object.entries(ALTERNATE_SHORTCUTS)) {
        if (matchesShortcut(event, shortcut)) return action;
    }
    return null;
}

/** The key is not meant for the viewer. Every window-level keyboard listener must check it. */
export function isKeyboardBusy(event: KeyboardEvent): boolean {
    if (designerSession.active) return true;
    if (overlayStore.anyOpen) return true;
    if (contextMenuStore.state.visible) return true;

    return (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
    );
}

export function initKeyboardShortcuts(handlers: ShortcutHandlers): () => void {
    const handleKeyDown = async (event: KeyboardEvent) => {
        if (isKeyboardBusy(event)) return;

        const action = resolveShortcutAction(event);
        const handler = action && handlers[action];

        if (handler) {
            event.preventDefault();
            event.stopPropagation();
            // A held key would delete one file after another.
            if (event.repeat && action === 'delete') return;
            try {
                const result = await handler();
                if (result === false) {
                    return;
                }
            } catch (e) {
                logError(`Shortcut handler "${action}" failed`, e);
                toast.error(errorText(e));
            }
        }
    };

    window.addEventListener('keydown', handleKeyDown);

    return () => {
        window.removeEventListener('keydown', handleKeyDown);
    };
}
