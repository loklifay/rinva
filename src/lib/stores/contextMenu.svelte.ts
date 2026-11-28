import type { IconName } from '#lib/icons.js';

export interface ContextMenuItem {
    id: string;
    label: string;
    icon?: IconName;
    /** A shortcut-settings action key or a ready-made combo. */
    shortcut?: string;
    /** Which shortcut settings set to look the key up in. */
    shortcutScope?: 'viewer' | 'designer';
    /** Unset only for an item with a submenu, where opening the submenu is the action. */
    action?: () => void;
    submenu?: ContextMenuEntry[];
    danger?: boolean;
    disabled?: boolean;
    /** Line under the label; for a disabled item, what is missing. */
    hint?: string;
    /** When set, a checkbox item (`menuitemcheckbox`) with a check mark. */
    checked?: boolean;
    /** One of mutually exclusive options (`menuitemradio`); the menu opens on the checked one. */
    radio?: boolean;
}

export interface ContextMenuDivider {
    type: 'divider';
}

export type ContextMenuEntry = ContextMenuItem | ContextMenuDivider;

/**
 * Vertical extent of the button that opened the menu; the menu sits below or above it
 * and never covers the button.
 */
export interface MenuOpener {
    top: number;
    bottom: number;
}

/** Rectangle of the item its submenu opens from. */
export interface MenuAnchor {
    left: number;
    right: number;
    top: number;
}

export interface ContextMenuState {
    visible: boolean;
    x: number;
    y: number;
    items: ContextMenuEntry[];
    source: string;
    /** Accessible name of the list; a generic context-menu name when omitted. */
    label?: string;
    opener?: MenuOpener;
}

const CLOSED: ContextMenuState = {
    visible: false,
    x: 0,
    y: 0,
    items: [],
    source: ''
};

function createContextMenuStore() {
    let state = $state<ContextMenuState>({ ...CLOSED });

    /** Opening frame; `close()` before it cancels the open so the menu does not appear after closing. */
    let pendingOpen: number | null = null;

    return {
        get state() {
            return state;
        },

        /** Near a screen edge the menu repositions itself after measuring its real size. */
        open(
            x: number,
            y: number,
            items: ContextMenuEntry[],
            source: string,
            label?: string,
            opener?: MenuOpener
        ) {
            state = { ...CLOSED };
            if (pendingOpen !== null) cancelAnimationFrame(pendingOpen);
            pendingOpen = requestAnimationFrame(() => {
                pendingOpen = null;
                state = { visible: true, x, y, items, source, label, opener };
            });
        },

        close() {
            if (pendingOpen !== null) {
                cancelAnimationFrame(pendingOpen);
                pendingOpen = null;
            }
            state = { ...CLOSED };
        },

        isOpen(source?: string) {
            if (source) {
                return state.visible && state.source === source;
            }
            return state.visible;
        }
    };
}

export const contextMenuStore = createContextMenuStore();
