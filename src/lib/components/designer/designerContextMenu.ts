import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import type { ContextMenuEntry, ContextMenuItem } from '#lib/stores/contextMenu.svelte.js';
import type { ToolType } from '#lib/types/designer.js';
import { TOOL_ICONS, TOOL_LABEL_KEYS } from './toolDefs';
import {
    editCommandItems,
    selectionCommandItems,
    type EditCommandActions,
    type EditCommandState,
    type SelectionCommandActions,
    type SelectionCommandState
} from './editMenuItems';

/** Which designer area was right-clicked. */
export type DesignerMenuTarget = 'canvas' | 'empty';

export interface DesignerMenuActions
    extends EditCommandActions, EditCommandState, SelectionCommandActions, SelectionCommandState {
    onCrop: () => void;
    onTransform: () => void;
}

/** Designer canvas context-menu items, rendered by the shared `UnifiedContextMenu`. */
export function buildDesignerMenu(
    target: DesignerMenuTarget,
    actions: DesignerMenuActions
): ContextMenuEntry[] {
    const translate = get(t);
    const scoped = (item: Omit<ContextMenuItem, 'shortcutScope'>): ContextMenuItem => ({
        ...item,
        shortcutScope: 'designer'
    });

    const edit = editCommandItems(translate, actions, actions);
    const select = selectionCommandItems(translate, actions, actions);

    if (target === 'empty') {
        return [edit.paste, select.selectAll];
    }

    return [
        edit.undo,
        edit.redo,
        { type: 'divider' },
        edit.cut,
        edit.copy,
        edit.copyMerged,
        edit.paste,
        { type: 'divider' },
        select.selectAll,
        select.deselect,
        select.invertSelection,
        { type: 'divider' },
        select.copyToLayer,
        select.cutToLayer,
        { type: 'divider' },
        edit.fill,
        edit.stroke,
        { ...edit.delete, danger: true },
        { type: 'divider' },
        scoped({
            id: 'crop',
            label: translate('designer.tools.crop'),
            icon: 'toolCrop',
            shortcut: 'toolCrop',
            action: actions.onCrop
        }),
        scoped({
            id: 'transform',
            label: translate('designer.tools.transform'),
            icon: 'transformFree',
            shortcut: 'transform',
            action: actions.onTransform
        })
    ];
}

export interface ColorMenuActions {
    onPick: (target: 'foreground' | 'background') => void;
    onSwap: () => void;
    onReset: () => void;
}

/** Swatch menu; the swatch corner buttons are too small a mouse target. */
export function buildColorMenu(actions: ColorMenuActions): ContextMenuEntry[] {
    const translate = get(t);
    return [
        {
            id: 'pickForeground',
            label: `${translate('designer.colors.foreground')}…`,
            icon: 'colorPicker',
            action: () => actions.onPick('foreground')
        },
        {
            id: 'pickBackground',
            label: `${translate('designer.colors.background')}…`,
            icon: 'colorPicker',
            action: () => actions.onPick('background')
        },
        { type: 'divider' },
        {
            id: 'swapColors',
            label: translate('designer.colors.swap'),
            icon: 'swapColors',
            shortcut: 'swapColors',
            shortcutScope: 'designer',
            action: actions.onSwap
        },
        {
            id: 'resetColors',
            label: translate('designer.colors.reset'),
            icon: 'resetColors',
            shortcut: 'resetColors',
            shortcutScope: 'designer',
            action: actions.onReset
        }
    ];
}

/** Items for choosing a tool within its toolbar group. */
export function buildToolGroupMenu(
    tools: readonly ToolType[],
    current: ToolType,
    onSelect: (tool: ToolType) => void,
    shortcutOf: (tool: ToolType) => string | undefined
): ContextMenuEntry[] {
    const translate = get(t);
    return tools.map((tool) => ({
        id: tool,
        label: translate(TOOL_LABEL_KEYS[tool]),
        icon: TOOL_ICONS[tool],
        shortcut: shortcutOf(tool),
        checked: tool === current,
        radio: true,
        action: () => onSelect(tool)
    }));
}
