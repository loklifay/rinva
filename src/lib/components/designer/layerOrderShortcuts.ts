import type { IconName } from '#lib/icons.js';
import type { DesignerShortcutSettings } from '#lib/types/settings.js';

/** Layer reorder and select commands for menus and shortcuts; dependency-free for settings. */

export type LayerReorder = 'top' | 'up' | 'down' | 'bottom';

/** In menu order. */
export const REORDER_ITEMS = [
    { to: 'top', shortcut: 'moveLayerToTop', icon: 'arrowToTop' },
    { to: 'up', shortcut: 'moveLayerUp', icon: 'arrowUp' },
    { to: 'down', shortcut: 'moveLayerDown', icon: 'arrowDown' },
    { to: 'bottom', shortcut: 'moveLayerToBottom', icon: 'arrowToBottom' }
] as const satisfies readonly {
    to: LayerReorder;
    shortcut: keyof DesignerShortcutSettings;
    icon: IconName;
}[];

/** `icon` is set only on shortcut rows; menu layer-select items have none. */
export const SELECT_LAYER_ITEMS = [
    { direction: 'up', extend: false, shortcut: 'selectLayerAbove', icon: 'arrowUp' },
    { direction: 'down', extend: false, shortcut: 'selectLayerBelow', icon: 'arrowDown' },
    { direction: 'up', extend: true, shortcut: 'addLayerAboveToSelection', icon: 'arrowUp' },
    { direction: 'down', extend: true, shortcut: 'addLayerBelowToSelection', icon: 'arrowDown' }
] as const satisfies readonly {
    direction: 'up' | 'down';
    extend: boolean;
    shortcut: keyof DesignerShortcutSettings;
    icon: IconName;
}[];
