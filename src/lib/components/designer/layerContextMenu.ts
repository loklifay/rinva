import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import type { ContextMenuEntry } from '#lib/stores/contextMenu.svelte.js';
import type { Layer } from '#lib/types/designer.js';
import { smartObjectEntries, type SmartObjectMenuActions } from './designerMenus';

export interface LayerMenuActions extends SmartObjectMenuActions {
    canMergeDown: boolean;
    /** Why merging down is unavailable, when not obvious. */
    mergeDownHint?: string;
    canDelete: boolean;
    /** The layer is not the bottom one, so it can be clipped. */
    canClip: boolean;
    /** The layer is vector and can be rasterized. */
    canRasterize: boolean;
    onDuplicate: () => void;
    /** The layer has pixels a clone could show. */
    canClone: boolean;
    onClone: () => void;
    onDelete: () => void;
    onMergeDown: () => void;
    onToggleMask: () => void;
    onToggleMaskView: () => void;
    onInvertMask: () => void;
    onApplyMask: () => void;
    onToggleClipped: () => void;
    onEditStyle: () => void;
    /** A copied style exists to paste. */
    canPasteStyle: boolean;
    onCopyStyle: () => void;
    onPasteStyle: () => void;
    onClearStyle: () => void;
    onEditAdjustment: () => void;
    onRasterize: () => void;
    onToggleLock: () => void;
    onToggleVisibility: () => void;
    onMoveUp: () => void;
    onMoveDown: () => void;
    onGroup: () => void;
    onUngroup: () => void;
}

/** Layer context-menu items. */
export function buildLayerMenu(layer: Layer, actions: LayerMenuActions): ContextMenuEntry[] {
    const translate = get(t);

    return [
        {
            id: 'visibility',
            label: layer.visible ? translate('layers.hide') : translate('layers.show'),
            icon: layer.visible ? 'eyeOff' : 'eye',
            action: actions.onToggleVisibility
        },
        {
            id: 'lock',
            label: layer.locked ? translate('layers.unlock') : translate('layers.lock'),
            icon: 'lock',
            action: actions.onToggleLock
        },
        { type: 'divider' },
        {
            id: 'duplicate',
            label: translate('layers.duplicate'),
            icon: 'copy',
            action: actions.onDuplicate
        },
        {
            id: 'clone',
            label: translate('layers.clone'),
            icon: 'layers',
            disabled: !actions.canClone,
            action: actions.onClone
        },
        {
            id: 'mask',
            label: layer.maskEnabled ? translate('layers.removeMask') : translate('layers.addMask'),
            icon: 'mask',
            action: actions.onToggleMask
        },
        {
            id: 'maskOps',
            label: translate('layers.mask'),
            icon: 'mask',
            disabled: !layer.mask,
            submenu: [
                {
                    id: 'maskView',
                    label: layer.maskVisible
                        ? translate('layers.maskHideAlone')
                        : translate('layers.maskShowAlone'),
                    icon: layer.maskVisible ? 'eyeOff' : 'eye',
                    action: actions.onToggleMaskView
                },
                {
                    id: 'maskInvert',
                    label: translate('layers.maskInvert'),
                    icon: 'invertColors',
                    action: actions.onInvertMask
                },
                {
                    id: 'maskApply',
                    label: translate('layers.maskApply'),
                    icon: 'check',
                    action: actions.onApplyMask
                }
            ]
        },
        {
            id: 'mergeDown',
            label: translate('layers.mergeDown'),
            icon: 'layerMerge',
            disabled: !actions.canMergeDown,
            hint: actions.mergeDownHint,
            action: actions.onMergeDown
        },
        {
            id: 'clip',
            label: layer.clipped
                ? translate('layers.releaseClipping')
                : translate('layers.createClipping'),
            icon: 'clip',
            disabled: !actions.canClip,
            checked: layer.clipped,
            action: actions.onToggleClipped
        },
        {
            id: 'style',
            label: translate('layers.styleTitle'),
            icon: 'fx',
            disabled: layer.kind === 'adjustment',
            action: actions.onEditStyle
        },
        {
            id: 'styleCopy',
            label: translate('layers.styleCopy'),
            icon: 'copy',
            disabled: !layer.style,
            action: actions.onCopyStyle
        },
        {
            id: 'stylePaste',
            label: translate('layers.stylePaste'),
            icon: 'paste',
            disabled: !actions.canPasteStyle || layer.kind === 'adjustment',
            action: actions.onPasteStyle
        },
        {
            id: 'styleClear',
            label: translate('layers.styleClear'),
            icon: 'delete',
            disabled: !layer.style,
            action: actions.onClearStyle
        },
        {
            id: 'adjustment',
            label: translate('layers.editAdjustment'),
            icon: 'adjustmentLayer',
            disabled: layer.kind !== 'adjustment',
            action: actions.onEditAdjustment
        },
        {
            id: 'rasterize',
            label: translate('layers.rasterize'),
            icon: 'image',
            disabled: !actions.canRasterize,
            action: actions.onRasterize
        },
        ...smartObjectEntries(translate, layer, actions),
        { type: 'divider' },
        {
            id: 'moveUp',
            label: translate('layers.moveUp'),
            icon: 'arrowUp',
            action: actions.onMoveUp
        },
        {
            id: 'moveDown',
            label: translate('layers.moveDown'),
            icon: 'arrowDown',
            action: actions.onMoveDown
        },
        {
            id: 'group',
            label: layer.groupId ? translate('layers.ungroup') : translate('layers.groupSelected'),
            icon: 'folder',
            action: layer.groupId ? actions.onUngroup : actions.onGroup
        },
        { type: 'divider' },
        {
            id: 'delete',
            label: translate('layers.deleteLayer'),
            icon: 'delete',
            danger: true,
            disabled: !actions.canDelete,
            action: actions.onDelete
        }
    ];
}
