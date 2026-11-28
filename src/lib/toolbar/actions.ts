import type { IconName } from '#lib/icons.js';
import type { ToolbarItemConfig } from '#lib/types/index.js';

export type ToolbarZone = 'left' | 'center' | 'right';
export type ToolbarCategory = 'file' | 'navigation' | 'view' | 'transform' | 'tools' | 'zoom';

/**
 * A `widget` is custom markup (zoom value, slider), not a button; ImageControls renders
 * it in a separate branch.
 */
export type ToolbarItemKind = 'button' | 'toggle' | 'widget';

export interface ToolbarActionDef {
    id: string;
    category: ToolbarCategory;
    icon: IconName;
    kind: ToolbarItemKind;
    /** The action is meaningless without an open image. */
    requiresImage?: boolean;
    /**
     * 0 to 100; in a narrow window actions move to the "More" menu lowest first. Neighbors
     * with equal priority between separators move together.
     */
    priority: number;
}

export const SEPARATOR_PREFIX = 'separator:';

export function isSeparator(id: string): boolean {
    return id.startsWith(SEPARATOR_PREFIX);
}

export function makeSeparatorId(seq: number): string {
    return `${SEPARATOR_PREFIX}${seq}`;
}

export const TOOLBAR_ZONES: readonly ToolbarZone[] = ['left', 'center', 'right'];

export const TOOLBAR_CATEGORIES: readonly ToolbarCategory[] = [
    'file',
    'navigation',
    'view',
    'transform',
    'tools',
    'zoom'
];

/**
 * Settings, properties and zoom leave the bar last; the zoom slider leaves first, replaced
 * by the zoom in/out buttons.
 */
export const TOOLBAR_ACTIONS: readonly ToolbarActionDef[] = [
    { id: 'openFile', category: 'file', icon: 'openFile', kind: 'button', priority: 87 },
    { id: 'changeFolder', category: 'file', icon: 'folder', kind: 'button', priority: 92 },
    {
        id: 'save',
        category: 'file',
        icon: 'save',
        kind: 'button',
        requiresImage: true,
        priority: 62
    },
    {
        id: 'saveAs',
        category: 'file',
        icon: 'saveAs',
        kind: 'button',
        requiresImage: true,
        priority: 38
    },
    {
        id: 'copy',
        category: 'file',
        icon: 'copy',
        kind: 'button',
        requiresImage: true,
        priority: 36
    },
    {
        id: 'copyPath',
        category: 'file',
        icon: 'copyPath',
        kind: 'button',
        requiresImage: true,
        priority: 34
    },
    {
        id: 'openInExplorer',
        category: 'file',
        icon: 'openInExplorer',
        kind: 'button',
        requiresImage: true,
        priority: 33
    },
    {
        id: 'rename',
        category: 'file',
        icon: 'rename',
        kind: 'button',
        requiresImage: true,
        priority: 37
    },
    {
        id: 'delete',
        category: 'file',
        icon: 'delete',
        kind: 'button',
        requiresImage: true,
        priority: 66
    },
    { id: 'restoreLast', category: 'file', icon: 'restoreLast', kind: 'button', priority: 31 },
    { id: 'trashHistory', category: 'file', icon: 'trashHistory', kind: 'button', priority: 30 },
    {
        id: 'print',
        category: 'file',
        icon: 'print',
        kind: 'button',
        requiresImage: true,
        priority: 48
    },

    {
        id: 'prev',
        category: 'navigation',
        icon: 'prev',
        kind: 'button',
        requiresImage: true,
        priority: 90
    },
    {
        id: 'next',
        category: 'navigation',
        icon: 'next',
        kind: 'button',
        requiresImage: true,
        priority: 90
    },
    {
        id: 'first',
        category: 'navigation',
        icon: 'first',
        kind: 'button',
        requiresImage: true,
        priority: 40
    },
    {
        id: 'last',
        category: 'navigation',
        icon: 'last',
        kind: 'button',
        requiresImage: true,
        priority: 40
    },
    { id: 'gallery', category: 'navigation', icon: 'gallery', kind: 'button', priority: 88 },
    { id: 'search', category: 'navigation', icon: 'search', kind: 'button', priority: 45 },
    { id: 'sort', category: 'navigation', icon: 'sort', kind: 'toggle', priority: 60 },

    { id: 'info', category: 'view', icon: 'info', kind: 'toggle', priority: 100 },
    {
        id: 'toggleThumbnails',
        category: 'view',
        icon: 'thumbnails',
        kind: 'toggle',
        priority: 70
    },
    { id: 'fullscreen', category: 'view', icon: 'fullscreen', kind: 'button', priority: 65 },
    { id: 'miniMap', category: 'view', icon: 'miniMap', kind: 'toggle', priority: 42 },
    {
        id: 'slideshow',
        category: 'view',
        icon: 'slideshow',
        kind: 'button',
        requiresImage: true,
        priority: 44
    },
    {
        id: 'compare',
        category: 'view',
        icon: 'compare',
        kind: 'button',
        requiresImage: true,
        priority: 41
    },
    {
        id: 'magnifier',
        category: 'view',
        icon: 'magnifier',
        kind: 'toggle',
        requiresImage: true,
        priority: 55
    },
    {
        id: 'colorPicker',
        category: 'view',
        icon: 'colorPicker',
        kind: 'toggle',
        requiresImage: true,
        priority: 50
    },
    {
        id: 'histogram',
        category: 'view',
        icon: 'histogram',
        kind: 'toggle',
        requiresImage: true,
        priority: 46
    },

    {
        id: 'rotateLeft',
        category: 'transform',
        icon: 'rotateLeft',
        kind: 'button',
        requiresImage: true,
        priority: 80
    },
    {
        id: 'rotateRight',
        category: 'transform',
        icon: 'rotateRight',
        kind: 'button',
        requiresImage: true,
        priority: 80
    },
    {
        id: 'flipHorizontal',
        category: 'transform',
        icon: 'flipHorizontal',
        kind: 'button',
        requiresImage: true,
        priority: 58
    },
    {
        id: 'flipVertical',
        category: 'transform',
        icon: 'flipVertical',
        kind: 'button',
        requiresImage: true,
        priority: 58
    },
    {
        id: 'invertColors',
        category: 'transform',
        icon: 'invertColors',
        kind: 'button',
        requiresImage: true,
        priority: 29
    },
    {
        id: 'crop',
        category: 'transform',
        icon: 'crop',
        kind: 'toggle',
        requiresImage: true,
        priority: 75
    },
    {
        id: 'resize',
        category: 'transform',
        icon: 'resize',
        kind: 'button',
        requiresImage: true,
        priority: 52
    },

    { id: 'settings', category: 'tools', icon: 'settings', kind: 'button', priority: 100 },
    {
        id: 'convert',
        category: 'tools',
        icon: 'convert',
        kind: 'button',
        requiresImage: true,
        priority: 54
    },
    {
        id: 'designer',
        category: 'tools',
        icon: 'designer',
        kind: 'button',
        requiresImage: true,
        priority: 72
    },
    {
        id: 'removeBackground',
        category: 'tools',
        icon: 'removeBackground',
        kind: 'button',
        requiresImage: true,
        priority: 35
    },
    {
        id: 'findDuplicates',
        category: 'tools',
        icon: 'findDuplicates',
        kind: 'button',
        priority: 32
    },
    { id: 'undo', category: 'tools', icon: 'undo', kind: 'button', priority: 68 },
    { id: 'redo', category: 'tools', icon: 'redo', kind: 'button', priority: 68 },

    {
        id: 'zoomValue',
        category: 'zoom',
        icon: 'zoomActual',
        kind: 'widget',
        requiresImage: true,
        priority: 100
    },
    {
        id: 'zoomOut',
        category: 'zoom',
        icon: 'zoomOut',
        kind: 'button',
        requiresImage: true,
        priority: 95
    },
    {
        id: 'zoomSlider',
        category: 'zoom',
        icon: 'zoomActual',
        kind: 'widget',
        requiresImage: true,
        priority: 10
    },
    {
        id: 'zoomIn',
        category: 'zoom',
        icon: 'zoomIn',
        kind: 'button',
        requiresImage: true,
        priority: 95
    },
    {
        id: 'zoomActual',
        category: 'zoom',
        icon: 'zoomActual',
        kind: 'button',
        requiresImage: true,
        priority: 84
    },
    {
        id: 'fitMode',
        category: 'zoom',
        icon: 'fitMode',
        kind: 'button',
        requiresImage: true,
        priority: 83
    },
    {
        id: 'zoomReset',
        category: 'zoom',
        icon: 'zoomReset',
        kind: 'button',
        requiresImage: true,
        priority: 85
    }
];

const ACTION_BY_ID = new Map(TOOLBAR_ACTIONS.map((a) => [a.id, a]));

export function getAction(id: string): ToolbarActionDef | undefined {
    return ACTION_BY_ID.get(id);
}

export function isValidPriority(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
}

/** Effective priority of a layout item; `null` for a separator or unknown id. */
export function priorityOf(item: ToolbarItemConfig): number | null {
    const action = getAction(item.id);
    if (!action) return null;
    return item.priority ?? action.priority;
}

export function actionLabelKey(id: string): string {
    return `toolbar.action.${id}`;
}

export function categoryLabelKey(category: ToolbarCategory): string {
    return `toolbar.category.${category}`;
}

export function zoneLabelKey(zone: ToolbarZone): string {
    return `toolbar.zone.${zone}`;
}
