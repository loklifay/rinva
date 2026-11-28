import type { ContextMenuItem } from '#lib/stores/contextMenu.svelte.js';

/** Commands shared by the canvas context menu and the "Edit" menu. */
export interface EditCommandActions {
    onUndo: () => void;
    onRedo: () => void;
    onCut: () => void;
    onCopy: () => void;
    onCopyMerged: () => void;
    onPaste: () => void;
    onFill: () => void;
    onStroke: () => void;
    onDelete: () => void;
}

export interface EditCommandState {
    canUndo: boolean;
    canRedo: boolean;
    hasSelection: boolean;
}

/** Shared edit items; each menu sets its own order and separators. */
export function editCommandItems(
    translate: (key: string) => string,
    state: EditCommandState,
    actions: EditCommandActions
) {
    const item = (entry: Omit<ContextMenuItem, 'shortcutScope'>): ContextMenuItem => ({
        ...entry,
        shortcutScope: 'designer'
    });
    const selection = state.hasSelection;
    return {
        undo: item({
            id: 'undo',
            label: translate('actions.undo'),
            icon: 'undo',
            shortcut: 'undo',
            disabled: !state.canUndo,
            action: actions.onUndo
        }),
        redo: item({
            id: 'redo',
            label: translate('actions.redo'),
            icon: 'redo',
            shortcut: 'redo',
            disabled: !state.canRedo,
            action: actions.onRedo
        }),
        cut: item({
            id: 'cut',
            label: translate('designer.contextMenu.cut'),
            icon: 'cut',
            shortcut: 'cut',
            disabled: !selection,
            action: actions.onCut
        }),
        copy: item({
            id: 'copy',
            label: translate('actions.copy'),
            icon: 'copy',
            shortcut: 'copy',
            action: actions.onCopy
        }),
        copyMerged: item({
            id: 'copyMerged',
            label: translate('designer.contextMenu.copyMerged'),
            icon: 'layers',
            shortcut: 'copyMerged',
            action: actions.onCopyMerged
        }),
        paste: item({
            id: 'paste',
            label: translate('actions.paste'),
            icon: 'paste',
            shortcut: 'paste',
            action: actions.onPaste
        }),
        fill: item({
            id: 'fill',
            label: translate('designer.contextMenu.fillSelection'),
            icon: 'fill',
            shortcut: 'fill',
            action: actions.onFill
        }),
        stroke: item({
            id: 'stroke',
            label: translate('designer.contextMenu.strokeSelection'),
            icon: 'stroke',
            disabled: !selection,
            action: actions.onStroke
        }),
        delete: item({
            id: 'delete',
            label: translate('designer.contextMenu.deleteSelection'),
            icon: 'delete',
            shortcut: 'deleteSelection',
            disabled: !selection,
            action: actions.onDelete
        })
    };
}

/** Selection and move-to-layer commands for the canvas, "Select" and "Layer" menus. */
export interface SelectionCommandActions {
    onSelectAll: () => void;
    onDeselect: () => void;
    onInvertSelection: () => void;
    onCopyToLayer: () => void;
    onCutToLayer: () => void;
}

export interface SelectionCommandState {
    hasSelection: boolean;
    /** Without a selection, "Copy to New Layer" duplicates the active layer. */
    hasActiveLayer: boolean;
    /** Cut to New Layer needs a layer with its own pixels. */
    activeLayerHasPixels: boolean;
}

/** Shared selection items; each menu places them itself, like {@link editCommandItems}. */
export function selectionCommandItems(
    translate: (key: string) => string,
    state: SelectionCommandState,
    actions: SelectionCommandActions
) {
    const item = (entry: Omit<ContextMenuItem, 'shortcutScope'>): ContextMenuItem => ({
        ...entry,
        shortcutScope: 'designer'
    });
    const selection = state.hasSelection;
    return {
        selectAll: item({
            id: 'selectAll',
            label: translate('designer.selection.selectAll'),
            icon: 'selectAll',
            shortcut: 'selectAll',
            action: actions.onSelectAll
        }),
        deselect: item({
            id: 'deselect',
            label: translate('designer.selection.deselect'),
            icon: 'deselect',
            shortcut: 'deselect',
            disabled: !selection,
            action: actions.onDeselect
        }),
        invertSelection: item({
            id: 'invertSelection',
            label: translate('designer.selection.inverse'),
            icon: 'invertSelection',
            shortcut: 'invertSelection',
            disabled: !selection,
            action: actions.onInvertSelection
        }),
        copyToLayer: item({
            id: 'copyToLayer',
            label: translate('designer.contextMenu.copyToLayer'),
            icon: 'layerNew',
            shortcut: 'copyToNewLayer',
            disabled: !selection && !state.hasActiveLayer,
            action: actions.onCopyToLayer
        }),
        cutToLayer: item({
            id: 'cutToLayer',
            label: translate('designer.contextMenu.cutToLayer'),
            icon: 'layerNew',
            shortcut: 'cutToNewLayer',
            disabled: !selection || !state.activeLayerHasPixels,
            action: actions.onCutToLayer
        })
    };
}
