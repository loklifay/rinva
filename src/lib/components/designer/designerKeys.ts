import { on } from 'svelte/events';

/**
 * Keys a focused panel element handles itself: arrows for toggles, value changes for sliders.
 * Letters and shortcuts stay with the designer, so a focused tool button keeps tool keys working.
 */
const CONTROL_KEYS = new Set([
    'ArrowUp',
    'ArrowDown',
    'ArrowLeft',
    'ArrowRight',
    'Home',
    'End',
    'PageUp',
    'PageDown',
    'Enter',
    ' ',
    'Tab'
]);

/** Key name in `data-designer-keys`. Shift+F10 is named in full; plain F10 opens the main menu. */
function ownedKeyName(event: KeyboardEvent): string {
    return event.key === 'F10' && event.shiftKey ? 'Shift+F10' : event.key;
}

/** A text-entry field, where letters and space are text, not commands. */
export function isTextField(element: Element | null): boolean {
    return element?.tagName === 'INPUT' || element?.tagName === 'TEXTAREA';
}

/**
 * Space held over a tool is the hand. With Ctrl or Alt it stays a shortcut, except Alt held for
 * a tool gesture ([`BaseTool.holdsAlt`]).
 */
export function startsHandHold(event: KeyboardEvent, toolHoldsAlt: boolean): boolean {
    if (event.code !== 'Space' || event.ctrlKey || event.metaKey) return false;
    return !event.altKey || toolHoldsAlt;
}

/**
 * Enter and Escape of an inline rename field. No key reaches the shortcuts of the mode, and keys of
 * unfinished IME input belong to it.
 */
export function handleRenameKey(
    event: KeyboardEvent,
    actions: { commit: () => void; cancel: () => void }
): void {
    event.stopPropagation();
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
    event.preventDefault();
    if (event.key === 'Enter') actions.commit();
    else actions.cancel();
}

/** The focused panel element. An unclaimed Escape first blurs it; the next one leaves the mode. */
export function focusedPanelElement(root: HTMLElement | undefined): HTMLElement | null {
    const active = document.activeElement;
    if (!root || !(active instanceof HTMLElement) || active === root) return null;
    if (!root.contains(active) || active.closest('.designer-canvas-container')) return null;
    return active;
}

/**
 * Keeps keypresses inside the mode from reaching viewer handlers. Uses `on` from `svelte/events`:
 * Svelte dispatches `onkeydown` at the app root, and `addEventListener` would silence them all.
 */
export function containKeydown(root: HTMLElement): () => void {
    return on(root, 'keydown', (event) => event.stopPropagation());
}

/**
 * Whether the focused element handles the keypress instead of the mode. A modal dialog takes the
 * whole keyboard; a panel element may claim extra keys in `data-designer-keys` (`ownedKeyName`).
 */
export function controlOwnsKey(event: KeyboardEvent, root: HTMLElement | undefined): boolean {
    const target = event.target as HTMLElement | null;
    if (!target || target === document.body) return false;
    if (target.closest('[aria-modal="true"]')) return true;
    if (event.ctrlKey || event.metaKey || event.altKey || !root?.contains(target)) return false;
    if (target.closest('.designer-canvas-container')) return false;
    const declared = target.closest<HTMLElement>('[data-designer-keys]')?.dataset.designerKeys;
    if (declared?.split(' ').includes(ownedKeyName(event))) return true;
    if (event.key === 'Escape') {
        return isTextField(target) || root.querySelector('.designer-popover') !== null;
    }
    return CONTROL_KEYS.has(event.key);
}
