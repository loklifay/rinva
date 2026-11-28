/** Shared part of [`ToggleGroup`] and [`ToggleOption`]: context key, types and arrow navigation. */

/** Context key an option uses to find its group. */
export const TOGGLE_GROUP = Symbol('toggle-group');

/**
 * Group shape. `segmented` puts options on a shared backing (settings window, designer panels),
 * `plain` shows standalone labels (sort menu), `bare` leaves all styling to the owner and uses
 * only the group behaviour (theme cards, background tiles).
 */
export type ToggleVariant = 'segmented' | 'plain' | 'bare';

export interface ToggleOptionEntry<T> {
    el: HTMLButtonElement;
    value: T;
}

export interface ToggleGroupContext<T> {
    readonly variant: ToggleVariant;
    /** May match no option, since a setting can hold a value outside the offered ones. */
    readonly value: T | null | undefined;
    select(value: T): void;
    /** Returns the unregister function, called on unmount. */
    register(entry: ToggleOptionEntry<T>): () => void;
    /** Option Tab enters the group on: the selected one, else the first. */
    isTabStop(value: T): boolean;
    /** Moves focus and selection by arrow key; `from` is the focused option. */
    navigate(event: KeyboardEvent, from: HTMLButtonElement): void;
}

/**
 * Inserts an option in document order, not mount order: an option inside `{#if}` mounts later
 * than its siblings, and arrows and the fallback Tab stop follow this order.
 */
export function insertByDomOrder<T extends { el: Element }>(list: readonly T[], entry: T): T[] {
    const before = list.findIndex(
        (existing) =>
            (existing.el.compareDocumentPosition(entry.el) & Node.DOCUMENT_POSITION_PRECEDING) !== 0
    );
    const next = [...list];
    next.splice(before === -1 ? next.length : before, 0, entry);
    return next;
}

/**
 * Index of the option the key leads to, or `null` for a non-navigation key. Disabled options are
 * skipped and edges wrap, as in a native radio group. From a disabled `current`, counting starts
 * at the first enabled option.
 *
 * @param enabled availability of options in markup order
 */
export function nextEnabledIndex(
    key: string,
    current: number,
    enabled: readonly boolean[]
): number | null {
    const available = enabled.flatMap((ok, index) => (ok ? [index] : []));
    if (available.length === 0) return null;

    const position = available.indexOf(current);
    const from = position === -1 ? 0 : position;
    const at = (index: number) =>
        available[((index % available.length) + available.length) % available.length];

    switch (key) {
        case 'ArrowRight':
        case 'ArrowDown':
            return at(from + 1);
        case 'ArrowLeft':
        case 'ArrowUp':
            return at(from - 1);
        case 'Home':
            return available[0];
        case 'End':
            return available[available.length - 1];
        default:
            return null;
    }
}
