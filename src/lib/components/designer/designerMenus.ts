import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import type { ContextMenuEntry, ContextMenuItem } from '#lib/stores/contextMenu.svelte.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';
import {
    ADJUSTMENT_KINDS,
    ADJUSTMENT_SECTION_STARTS,
    isInstantAdjustment,
    type AdjustmentKind
} from './adjustments/types';
import { FILTER_KINDS, FILTER_SECTION_STARTS, type FilterKind } from './filters/types';
import { FILL_KINDS, type FillKind } from './fills';
import { isFill, isFilter, type Correction } from './corrections';
import type { SelectionModifyKind } from './selection/modify';
import type { ObjectSelectionStatus } from './objectSelection';
import type { Layer, TransformMode } from '#lib/types/designer.js';
import { canConvertToSmartObject } from './smartObjectOps';
import { editCommandItems, selectionCommandItems } from './editMenuItems';
import { canCloneLayer } from './cloneLayers';
import type { IconName } from '#lib/icons.js';
import type { DesignerShortcutSettings } from '#lib/types/settings.js';
import { hasLayerPixels, isVectorLayer } from './vectorLayers';
import {
    ALIGN_ICONS,
    ALIGN_KINDS,
    DISTRIBUTE_ICONS,
    DISTRIBUTE_KINDS,
    MIN_DISTRIBUTE_UNITS,
    arrangeUnitCount,
    type ArrangeRequest
} from './layerAlign';
import { mergeDownHint, mergeSelectedBlocker, mergeVisibleBlocker } from './layerOps.svelte';
import { REORDER_ITEMS, SELECT_LAYER_ITEMS, type LayerReorder } from './layerOrderShortcuts';

/** Order of the "Transform" submenu. */
const TRANSFORM_MODES: readonly TransformMode[] = [
    'free',
    'skew',
    'distort',
    'perspective',
    'warp',
    'puppet'
];

/** Mode chosen by the `transform` shortcut; the menu label and the key action share it. */
export const TRANSFORM_SHORTCUT_MODE: TransformMode = 'free';

/** Modes with their own shortcut except free transform, shared by menu and keys. */
export const TRANSFORM_MODE_SHORTCUTS = {
    warp: 'transformWarp',
    puppet: 'transformPuppet',
    contentAware: 'contentAwareScale'
} as const satisfies Partial<Record<TransformMode, keyof DesignerShortcutSettings>>;

function transformShortcut(mode: TransformMode): keyof DesignerShortcutSettings | undefined {
    if (mode === TRANSFORM_SHORTCUT_MODE) return 'transform';
    return mode === 'warp' || mode === 'puppet' ? TRANSFORM_MODE_SHORTCUTS[mode] : undefined;
}

/** Order of the "Modify" submenu. */
const MODIFY_KINDS: readonly SelectionModifyKind[] = ['expand', 'contract', 'border', 'smooth'];

/** Main-menu sections, in submenu order. */
export const DESIGNER_MENU_IDS = [
    'file',
    'edit',
    'image',
    'filter',
    'layer',
    'select',
    'view'
] as const;

export type DesignerMenuId = (typeof DESIGNER_MENU_IDS)[number];

const MENU_ICONS: Record<DesignerMenuId, IconName> = {
    file: 'file',
    edit: 'edit',
    image: 'image',
    filter: 'toolBlur',
    layer: 'layers',
    select: 'selection',
    view: 'eye'
};

/** Hint for an unavailable layer merge, or `undefined`. */
function mergeHint(
    translate: (key: string) => string,
    blocker: 'none' | 'locked' | 'group' | 'clip' | null
): string | undefined {
    if (blocker === 'locked') return translate('layers.mergeLocked');
    if (blocker === 'group') return translate('layers.mergeAcrossGroups');
    if (blocker === 'clip') return translate('layers.mergeClipWithoutBase');
    return undefined;
}

/** Image sources of the sample dialog, in submenu order. */
export const REFERENCE_SOURCES = ['file', 'clipboard', 'document'] as const;

export type ReferenceSource = (typeof REFERENCE_SOURCES)[number];

const REFERENCE_SOURCE_ICONS: Record<ReferenceSource, IconName> = {
    file: 'openFile',
    clipboard: 'paste',
    document: 'layers'
};

/** Workspace transparency steps offered in the menu; settings allow an exact value. */
const WORKSPACE_OPACITY_STEPS = [100, 85, 70, 50, 30] as const;

/** One menu command per entry. Document state comes from the store; only mode state is passed. */
export interface DesignerMenuActions {
    onSave: () => void;
    onSaveAs: () => void;
    onExport: () => void;
    onExportTimelapse: () => void;
    onOpenProject: () => void;
    onSaveProject: () => void;
    onSaveProjectAs: () => void;
    onCompare: () => void;
    onExit: () => void;

    onUndo: () => void;
    onRedo: () => void;
    onCut: () => void;
    onCopy: () => void;
    onCopyMerged: () => void;
    onPaste: () => void;
    onPasteInPlace: () => void;
    onPasteInto: () => void;
    onFill: () => void;
    onDefinePattern: () => void;
    onDefineBrush: () => void;
    onStroke: () => void;
    onDelete: () => void;
    onTransform: (mode: TransformMode) => void;
    onTransformAgain: () => void;

    onImageSize: () => void;
    onCanvasSize: () => void;
    onRotate: (quarterTurns: number) => void;
    onRotateArbitrary: () => void;
    onFlip: (axis: 'horizontal' | 'vertical') => void;
    onCropToSelection: () => void;
    onAdjustment: (kind: AdjustmentKind) => void;
    onEffects: () => void;

    /** A filter layer above the active layer; its dialog opens at once. */
    onNewFilterLayer: (kind: FilterKind) => void;
    /** A filter baked into the active raster layer's pixels. */
    onFilterPixels: (kind: FilterKind) => void;

    onNewLayer: () => void;
    onPlaceFile: () => void;
    /** "Place Linked…": a smart object that tracks its file. */
    onPlaceLinked: () => void;
    onNewAdjustmentLayer: (kind: AdjustmentKind) => void;
    onNewFillLayer: (kind: FillKind) => void;
    /** A new colorize-mask layer above the active one. */
    onNewColorizeMask: () => void;
    onToggleClipped: () => void;
    onEditStyle: () => void;
    onGroupLayers: () => void;
    onUngroupLayers: () => void;
    onToggleMaskView: () => void;
    onInvertMask: () => void;
    onApplyMask: () => void;
    onDuplicateLayer: () => void;
    onCloneLayer: () => void;
    onDeleteLayer: () => void;
    /** Merges the selected layers, or the active layer down when only one is selected. */
    onMergeDown: () => void;
    onMergeVisible: () => void;
    onStampVisible: () => void;
    /** Flattens the whole document into one raster layer. */
    onFlatten: () => void;
    onReorderLayer: (to: LayerReorder) => void;
    onSelectLayer: (direction: 'up' | 'down', extend: boolean) => void;
    onRasterizeLayer: () => void;
    onAddMask: () => void;
    onRemoveMask: () => void;
    onCopyToLayer: () => void;
    onCutToLayer: () => void;
    /** Aligns or distributes the selected layers. */
    onArrange: (request: ArrangeRequest) => void;
    onConvertToSmartObject: () => void;
    onReplaceContents: () => void;
    onToggleSmartFilterMask: () => void;
    onInvertSmartFilterMask: () => void;
    onToggleSmartFilterMaskEnabled: () => void;
    /** Reloads the linked smart object's file. */
    onUpdateLinked: () => void;
    /** Relinks the smart object to another file. */
    onRelinkFile: () => void;
    /** Breaks the link; the object keeps the file's last content. */
    onEmbedLinked: () => void;

    onSelectAll: () => void;
    onModifySelection: (kind: SelectionModifyKind) => void;
    onSaveSelection: () => void;
    onLoadSelection: (id: string) => void;
    onRemoveSavedSelection: (id: string) => void;
    onDeselect: () => void;
    onInvertSelection: () => void;
    /** The document's main subject: "Select Subject" without a box or point. */
    onSelectObject: () => void;
    onColorRange: () => void;
    /** "Select and Mask": refines the edge of the current selection. */
    onRefineEdge: () => void;
    onToggleQuickMask: () => void;

    onZoomIn: () => void;
    onZoomOut: () => void;
    onFit: () => void;
    onZoomActual: () => void;
    onZoomToSelection: () => void;
    onToggleGrid: () => void;
    onToggleSnap: () => void;
    onToggleRulers: () => void;
    onToggleGuides: () => void;
    onToggleSmartGuides: () => void;
    onToggleAssistants: () => void;
    onToggleSnapToAssistants: () => void;
    onToggleGridIsometric: () => void;
    onTogglePerspectiveGrid: () => void;
    onToggleViewMirror: () => void;
    onToggleWrapAround: () => void;
    onShowHistogram: () => void;
    onOpenReference: (source: ReferenceSource) => void;
    onTogglePanels: () => void;
    onToggleFullscreen: () => void;
    onToggleToolOptions: () => void;
    onSetWorkspaceOpacity: (percent: number) => void;
    onResetPanels: () => void;

    /** Panels are collapsed; the mode owns this state, not the document store. */
    panelsHidden: boolean;
    isFullscreen: boolean;
    /** Whether an ONNX plugin and a model for "Select Subject" are installed. */
    objectSelection: ObjectSelectionStatus;
    /** Whether a transform has been applied, which "Transform Again" repeats. */
    canTransformAgain: boolean;
}

/**
 * Shortcuts of the corrections that have one, keyed by the action name in designer settings.
 * `designerCommands` uses the same table, so the menu label and the key action stay in step.
 */
export const ADJUSTMENT_SHORTCUTS: Partial<Record<AdjustmentKind, keyof DesignerShortcutSettings>> =
    {
        hueSaturation: 'corrections',
        invert: 'invertColors',
        levels: 'levels',
        curves: 'curves',
        colorBalance: 'colorBalance',
        desaturate: 'desaturate',
        blackWhite: 'blackWhite'
    };

/** Menu label of a pixel correction; only items that open a dialog get an ellipsis. */
export function adjustmentLabel(translate: (key: string) => string, kind: AdjustmentKind): string {
    const name = translate(`designer.adjustments.kind.${kind}`);
    return isInstantAdjustment(kind) ? name : `${name}…`;
}

/** Items per correction, with separators between sections as in Photoshop. */
export function adjustmentEntries(
    make: (kind: AdjustmentKind) => ContextMenuItem
): ContextMenuEntry[] {
    return ADJUSTMENT_KINDS.flatMap((kind): ContextMenuEntry[] =>
        ADJUSTMENT_SECTION_STARTS.includes(kind) ? [{ type: 'divider' }, make(kind)] : [make(kind)]
    );
}

function filterEntries(make: (kind: FilterKind) => ContextMenuItem): ContextMenuEntry[] {
    return FILTER_KINDS.flatMap((kind): ContextMenuEntry[] =>
        FILTER_SECTION_STARTS.includes(kind) ? [{ type: 'divider' }, make(kind)] : [make(kind)]
    );
}

const ADJUSTMENT_ICONS: Record<AdjustmentKind, IconName> = {
    brightnessContrast: 'adjustBrightness',
    levels: 'adjustLevels',
    curves: 'adjustCurves',
    exposure: 'adjustExposure',
    vibrance: 'adjustVibrance',
    hueSaturation: 'adjustHueSaturation',
    colorBalance: 'adjustColorBalance',
    blackWhite: 'adjustBlackWhite',
    photoFilter: 'adjustPhotoFilter',
    channelMixer: 'adjustChannelMixer',
    colorLookup: 'adjustColorLookup',
    invert: 'invertColors',
    posterize: 'adjustPosterize',
    threshold: 'adjustThreshold',
    gradientMap: 'adjustGradientMap',
    selectiveColor: 'adjustSelectiveColor',
    desaturate: 'adjustDesaturate'
};

export function adjustmentIcon(kind: AdjustmentKind): IconName {
    return ADJUSTMENT_ICONS[kind];
}

const FILTER_ICONS: Record<FilterKind, IconName> = {
    cameraRaw: 'filterCameraRaw',
    shadowsHighlights: 'filterShadowsHighlights',
    gaussianBlur: 'toolBlur',
    motionBlur: 'filterMotionBlur',
    surfaceBlur: 'filterSurfaceBlur',
    unsharpMask: 'toolSharpen',
    smartSharpen: 'filterSmartSharpen',
    median: 'filterMedian',
    addNoise: 'filterNoise',
    pixelate: 'filterPixelate',
    highPass: 'filterHighPass'
};

export function filterIcon(kind: FilterKind): IconName {
    return FILTER_ICONS[kind];
}

const FILL_ICONS: Record<FillKind, IconName> = {
    solidFill: 'toolFill',
    gradientFill: 'toolGradient',
    patternFill: 'pattern'
};

/** An adjustment layer's icon matches the menu item that creates it. */
export function correctionIcon(correction: Correction): IconName {
    if (isFilter(correction)) return filterIcon(correction.kind);
    if (isFill(correction)) return FILL_ICONS[correction.kind];
    return adjustmentIcon(correction.kind);
}

/** "New Fill or Adjustment Layer" menu: fills, then corrections by section, as in Photoshop. */
export function newFillOrAdjustmentEntries(
    translate: (key: string) => string,
    actions: Pick<DesignerMenuActions, 'onNewFillLayer' | 'onNewAdjustmentLayer'>
): ContextMenuEntry[] {
    return [
        ...FILL_KINDS.map((kind): ContextMenuItem => ({
            id: `fillLayer-${kind}`,
            label: translate(`designer.fills.kind.${kind}`),
            icon: FILL_ICONS[kind],
            action: () => actions.onNewFillLayer(kind)
        })),
        { type: 'divider' },
        ...adjustmentEntries((kind) => ({
            id: `adjustLayer-${kind}`,
            label: translate(`designer.adjustments.kind.${kind}`),
            icon: adjustmentIcon(kind),
            action: () => actions.onNewAdjustmentLayer(kind)
        }))
    ];
}

/** Smart-object commands for the active layer, shared by the "Layer" and layer-row menus. */
export type SmartObjectCommands = Pick<
    DesignerMenuActions,
    | 'onConvertToSmartObject'
    | 'onReplaceContents'
    | 'onToggleSmartFilterMask'
    | 'onInvertSmartFilterMask'
    | 'onToggleSmartFilterMaskEnabled'
    | 'onUpdateLinked'
    | 'onRelinkFile'
    | 'onEmbedLinked'
>;

export interface SmartObjectMenuActions extends SmartObjectCommands {
    /** The selected layers can be converted to a smart object. */
    canConvertToSmartObject: boolean;
}

/** Smart-object items; there is no "Edit Contents" because the source is a raster. */
export function smartObjectEntries(
    translate: (key: string) => string,
    layer: Layer | null,
    actions: SmartObjectMenuActions
): ContextMenuItem[] {
    const smart = layer?.kind === 'smart' ? layer.smart : null;
    return [
        {
            id: 'convertToSmart',
            label: translate('designer.smart.convert'),
            icon: 'smartObject',
            disabled: !actions.canConvertToSmartObject,
            action: actions.onConvertToSmartObject
        },
        {
            id: 'replaceContents',
            label: `${translate('designer.smart.replace')}…`,
            icon: 'openFile',
            disabled: !smart,
            action: actions.onReplaceContents
        },
        {
            id: 'updateLinked',
            label: translate('designer.smart.updateLinked'),
            icon: 'refresh',
            disabled: !smart?.link,
            action: actions.onUpdateLinked
        },
        {
            id: 'relinkFile',
            label: `${translate('designer.smart.relink')}…`,
            icon: 'file',
            disabled: !smart?.link,
            action: actions.onRelinkFile
        },
        {
            id: 'embedLinked',
            label: translate('designer.smart.embed'),
            icon: 'package',
            disabled: !smart?.link,
            action: actions.onEmbedLinked
        },
        {
            id: 'smartFilterMask',
            label: translate('designer.smart.filterMask'),
            icon: 'mask',
            disabled: !smart,
            submenu: [
                {
                    id: 'smartFilterMaskToggle',
                    label: smart?.filterMask
                        ? translate('designer.smart.removeFilterMask')
                        : translate('designer.smart.addFilterMask'),
                    icon: 'mask',
                    action: actions.onToggleSmartFilterMask
                },
                {
                    id: 'smartFilterMaskInvert',
                    label: translate('layers.maskInvert'),
                    icon: 'invertColors',
                    disabled: !smart?.filterMask,
                    action: actions.onInvertSmartFilterMask
                },
                {
                    id: 'smartFilterMaskEnabled',
                    label: translate('designer.smart.filterMaskEnabled'),
                    icon: 'check',
                    disabled: !smart?.filterMask,
                    checked: smart?.filterMaskEnabled ?? false,
                    action: actions.onToggleSmartFilterMaskEnabled
                }
            ]
        }
    ];
}

/** Main menu; sections expand sideways. */
export function buildDesignerMainMenu(actions: DesignerMenuActions): ContextMenuEntry[] {
    const translate = get(t);
    return DESIGNER_MENU_IDS.map((id) => ({
        id: `menu-${id}`,
        label: translate(`designer.menu.${id}`),
        icon: MENU_ICONS[id],
        submenu: buildDesignerMenu(id, actions)
    }));
}

/** Items of one menu, built on each open because availability depends on document state. */
export function buildDesignerMenu(
    id: DesignerMenuId,
    actions: DesignerMenuActions
): ContextMenuEntry[] {
    const translate = get(t);
    const state = designerStore.state;
    const selection = state.selection !== null;
    const activeLayer = designerStore.getActiveLayer();
    const layerIndex = state.layers.findIndex((layer) => layer.id === state.activeLayerId);
    const mergeBlocker = activeLayer ? designerStore.mergeDownBlocker(activeLayer.id) : 'none';
    const arrangeUnits = arrangeUnitCount(designerStore.selectedLayers());
    const multiSelected = designerStore.selectedLayers().length > 1;
    const mergeSelected = multiSelected ? mergeSelectedBlocker() : 'none';
    const mergeVisible = mergeVisibleBlocker();

    const item = (entry: Omit<ContextMenuItem, 'shortcutScope'>): ContextMenuItem => ({
        ...entry,
        shortcutScope: 'designer'
    });
    const select = selectionCommandItems(
        translate,
        {
            hasSelection: selection,
            hasActiveLayer: activeLayer !== null,
            activeLayerHasPixels: hasLayerPixels(activeLayer)
        },
        actions
    );

    switch (id) {
        case 'file':
            return [
                item({
                    id: 'openProject',
                    label: translate('designer.project.open'),
                    icon: 'openFile',
                    action: actions.onOpenProject
                }),
                item({
                    id: 'saveProject',
                    label: translate('designer.project.save'),
                    icon: 'projectFile',
                    action: actions.onSaveProject
                }),
                item({
                    id: 'saveProjectAs',
                    label: translate('designer.project.saveAs'),
                    icon: 'projectFile',
                    action: actions.onSaveProjectAs
                }),
                { type: 'divider' },
                item({
                    id: 'save',
                    label: translate('designer.save'),
                    icon: 'save',
                    shortcut: 'save',
                    disabled: !state.hasUnsavedChanges,
                    action: actions.onSave
                }),
                item({
                    id: 'saveAs',
                    label: translate('designer.saveAs'),
                    icon: 'saveAs',
                    shortcut: 'saveAs',
                    action: actions.onSaveAs
                }),
                item({
                    id: 'export',
                    label: translate('designer.export.menu'),
                    icon: 'upload',
                    action: actions.onExport
                }),
                item({
                    id: 'exportTimelapse',
                    label: translate('designer.timelapse.menu'),
                    icon: 'history',
                    disabled: state.historyIndex < 1,
                    action: actions.onExportTimelapse
                }),
                { type: 'divider' },
                item({
                    id: 'compare',
                    label: translate('designer.compare'),
                    icon: 'compare',
                    action: actions.onCompare
                }),
                { type: 'divider' },
                item({
                    id: 'exit',
                    label: translate('designer.menu.exit'),
                    icon: 'arrowLeft',
                    shortcut: 'Escape',
                    action: actions.onExit
                })
            ];

        case 'edit': {
            const edit = editCommandItems(
                translate,
                {
                    canUndo: designerStore.canUndo,
                    canRedo: designerStore.canRedo,
                    hasSelection: selection
                },
                actions
            );
            return [
                edit.undo,
                edit.redo,
                { type: 'divider' },
                edit.cut,
                edit.copy,
                edit.copyMerged,
                edit.paste,
                item({
                    id: 'pasteSpecial',
                    label: translate('designer.menu.pasteSpecial'),
                    icon: 'paste',
                    submenu: [
                        item({
                            id: 'pasteInPlace',
                            label: translate('designer.menu.pasteInPlace'),
                            icon: 'paste',
                            shortcut: 'pasteInPlace',
                            action: actions.onPasteInPlace
                        }),
                        item({
                            id: 'pasteInto',
                            label: translate('designer.menu.pasteInto'),
                            icon: 'paste',
                            shortcut: 'pasteInto',
                            disabled: !selection,
                            action: actions.onPasteInto
                        })
                    ]
                }),
                { type: 'divider' },
                edit.fill,
                edit.stroke,
                edit.delete,
                { type: 'divider' },
                item({
                    id: 'defineBrush',
                    label: translate('designer.define.brush.menu'),
                    icon: 'toolBrush',
                    action: actions.onDefineBrush
                }),
                item({
                    id: 'definePattern',
                    label: translate('designer.define.pattern.menu'),
                    icon: 'pattern',
                    action: actions.onDefinePattern
                }),
                { type: 'divider' },
                item({
                    id: 'contentAwareScale',
                    label: translate('designer.menu.contentAwareScale'),
                    icon: 'transformFree',
                    shortcut: TRANSFORM_MODE_SHORTCUTS.contentAware,
                    action: () => actions.onTransform('contentAware')
                }),
                item({
                    id: 'transform',
                    label: translate('designer.tools.transform'),
                    icon: 'transformFree',
                    shortcut: 'transform',
                    submenu: TRANSFORM_MODES.map((mode) =>
                        item({
                            id: `transform-${mode}`,
                            label: translate(
                                `designer.options.transform${mode[0].toUpperCase()}${mode.slice(1)}`
                            ),
                            icon: 'transformFree',
                            shortcut: transformShortcut(mode),
                            action: () => actions.onTransform(mode)
                        })
                    )
                }),
                item({
                    id: 'transformAgain',
                    label: translate('designer.menu.transformAgain'),
                    icon: 'transformFree',
                    shortcut: 'transformAgain',
                    disabled: !actions.canTransformAgain,
                    action: actions.onTransformAgain
                })
            ];
        }

        case 'image':
            return [
                item({
                    id: 'imageSize',
                    label: `${translate('designer.imageSize.title')}…`,
                    icon: 'resize',
                    shortcut: 'imageSize',
                    action: actions.onImageSize
                }),
                item({
                    id: 'canvasSize',
                    label: `${translate('designer.canvasSize.title')}…`,
                    icon: 'frame',
                    shortcut: 'canvasSize',
                    action: actions.onCanvasSize
                }),
                { type: 'divider' },
                item({
                    id: 'rotate',
                    label: translate('designer.menu.rotate'),
                    icon: 'rotateRight',
                    submenu: [
                        item({
                            id: 'rotate90cw',
                            label: translate('designer.menu.rotate90cw'),
                            icon: 'rotateRight',
                            action: () => actions.onRotate(1)
                        }),
                        item({
                            id: 'rotate90ccw',
                            label: translate('designer.menu.rotate90ccw'),
                            icon: 'rotateLeft',
                            action: () => actions.onRotate(3)
                        }),
                        item({
                            id: 'rotate180',
                            label: translate('designer.menu.rotate180'),
                            icon: 'rotateRight',
                            action: () => actions.onRotate(2)
                        }),
                        item({
                            id: 'rotateArbitrary',
                            label: `${translate('designer.rotate.title')}…`,
                            icon: 'rotateLeft',
                            action: actions.onRotateArbitrary
                        }),
                        { type: 'divider' },
                        item({
                            id: 'flipHorizontal',
                            label: translate('designerShortcuts.flipHorizontal'),
                            icon: 'flipHorizontal',
                            shortcut: 'flipHorizontal',
                            action: () => actions.onFlip('horizontal')
                        }),
                        item({
                            id: 'flipVertical',
                            label: translate('designerShortcuts.flipVertical'),
                            icon: 'flipVertical',
                            shortcut: 'flipVertical',
                            action: () => actions.onFlip('vertical')
                        })
                    ]
                }),
                item({
                    id: 'cropToSelection',
                    label: translate('designer.menu.cropToSelection'),
                    icon: 'crop',
                    disabled: !selection,
                    action: actions.onCropToSelection
                }),
                { type: 'divider' },
                item({
                    id: 'adjustments',
                    label: translate('designer.adjustments.title'),
                    icon: 'correction',
                    submenu: adjustmentEntries((kind) =>
                        item({
                            id: `adjust-${kind}`,
                            label: adjustmentLabel(translate, kind),
                            icon: adjustmentIcon(kind),
                            shortcut: ADJUSTMENT_SHORTCUTS[kind],
                            action: () => actions.onAdjustment(kind)
                        })
                    )
                }),
                item({
                    id: 'effects',
                    label: translate('designer.effects.menu'),
                    icon: 'effects',
                    action: actions.onEffects
                })
            ];

        case 'filter':
            return [
                ...filterEntries((kind) =>
                    item({
                        id: `filterLayer-${kind}`,
                        label: translate(`designer.filters.kind.${kind}`),
                        icon: filterIcon(kind),
                        action: () => actions.onNewFilterLayer(kind)
                    })
                ),
                { type: 'divider' },
                item({
                    id: 'filterPixels',
                    label:
                        activeLayer?.kind === 'smart'
                            ? translate('designer.smart.addFilter')
                            : translate('designer.filters.applyToPixels'),
                    icon: activeLayer?.kind === 'smart' ? 'smartObject' : 'image',
                    disabled: !activeLayer || activeLayer.kind === 'adjustment',
                    submenu: filterEntries((kind) =>
                        item({
                            id: `filterPixels-${kind}`,
                            label: `${translate(`designer.filters.kind.${kind}`)}…`,
                            icon: filterIcon(kind),
                            action: () => actions.onFilterPixels(kind)
                        })
                    )
                })
            ];

        case 'layer':
            return [
                item({
                    id: 'newLayer',
                    label: translate('layers.addLayer'),
                    icon: 'layerNew',
                    shortcut: 'newLayer',
                    action: actions.onNewLayer
                }),
                item({
                    id: 'placeFile',
                    label: translate('designer.placeFile.menu'),
                    icon: 'openFile',
                    action: actions.onPlaceFile
                }),
                item({
                    id: 'placeLinked',
                    label: translate('designer.placeFile.linked'),
                    icon: 'file',
                    action: actions.onPlaceLinked
                }),
                item({
                    id: 'newFillLayer',
                    label: translate('designer.fills.newLayer'),
                    icon: 'toolFill',
                    submenu: FILL_KINDS.map((kind) =>
                        item({
                            id: `fillLayer-${kind}`,
                            label: translate(`designer.fills.kind.${kind}`),
                            icon: FILL_ICONS[kind],
                            action: () => actions.onNewFillLayer(kind)
                        })
                    )
                }),
                item({
                    id: 'newAdjustmentLayer',
                    label: translate('layers.newAdjustment'),
                    icon: 'adjustmentLayer',
                    submenu: adjustmentEntries((kind) =>
                        item({
                            id: `adjustLayer-${kind}`,
                            label: translate(`designer.adjustments.kind.${kind}`),
                            icon: adjustmentIcon(kind),
                            action: () => actions.onNewAdjustmentLayer(kind)
                        })
                    )
                }),
                item({
                    id: 'newColorizeMask',
                    label: translate('designer.colorize.menu'),
                    icon: 'palette',
                    action: actions.onNewColorizeMask
                }),
                item({
                    id: 'duplicateLayer',
                    label: translate('layers.duplicate'),
                    icon: 'copy',
                    disabled: !activeLayer,
                    action: actions.onDuplicateLayer
                }),
                item({
                    id: 'cloneLayer',
                    label: translate('layers.clone'),
                    icon: 'layers',
                    disabled: !canCloneLayer(activeLayer),
                    action: actions.onCloneLayer
                }),
                item({
                    id: 'deleteLayer',
                    label: translate('layers.deleteLayer'),
                    icon: 'delete',
                    danger: true,
                    disabled: state.layers.length <= 1,
                    action: actions.onDeleteLayer
                }),
                { type: 'divider' },
                activeLayer?.mask
                    ? item({
                          id: 'removeMask',
                          label: translate('layers.removeMask'),
                          icon: 'mask',
                          action: actions.onRemoveMask
                      })
                    : item({
                          id: 'addMask',
                          label: translate('layers.addMask'),
                          icon: 'mask',
                          disabled: !activeLayer,
                          action: actions.onAddMask
                      }),
                item({
                    id: 'maskOps',
                    label: translate('layers.mask'),
                    icon: 'mask',
                    disabled: !activeLayer?.mask,
                    submenu: [
                        item({
                            id: 'maskView',
                            label: activeLayer?.maskVisible
                                ? translate('layers.maskHideAlone')
                                : translate('layers.maskShowAlone'),
                            icon: activeLayer?.maskVisible ? 'eyeOff' : 'eye',
                            action: actions.onToggleMaskView
                        }),
                        item({
                            id: 'maskInvert',
                            label: translate('layers.maskInvert'),
                            icon: 'invertColors',
                            action: actions.onInvertMask
                        }),
                        item({
                            id: 'maskApply',
                            label: translate('layers.maskApply'),
                            icon: 'check',
                            action: actions.onApplyMask
                        })
                    ]
                }),
                { type: 'divider' },
                item({
                    id: 'clip',
                    label: activeLayer?.clipped
                        ? translate('layers.releaseClipping')
                        : translate('layers.createClipping'),
                    icon: 'clip',
                    disabled: layerIndex <= 0,
                    checked: activeLayer?.clipped ?? false,
                    action: actions.onToggleClipped
                }),
                item({
                    id: 'style',
                    label: translate('layers.styleTitle'),
                    icon: 'fx',
                    disabled: !activeLayer || activeLayer.kind === 'adjustment',
                    action: actions.onEditStyle
                }),
                { type: 'divider' },
                item({
                    id: 'group',
                    label: translate('layers.groupSelected'),
                    icon: 'folder',
                    shortcut: 'groupLayers',
                    disabled: !activeLayer,
                    action: actions.onGroupLayers
                }),
                item({
                    id: 'ungroup',
                    label: translate('layers.ungroup'),
                    icon: 'folder',
                    shortcut: 'ungroupLayers',
                    disabled: !activeLayer?.groupId,
                    action: actions.onUngroupLayers
                }),
                multiSelected
                    ? item({
                          id: 'mergeSelected',
                          label: translate('layers.mergeSelected'),
                          icon: 'layerMerge',
                          shortcut: 'mergeDown',
                          disabled: mergeSelected !== null,
                          hint: mergeHint(translate, mergeSelected),
                          action: actions.onMergeDown
                      })
                    : item({
                          id: 'mergeDown',
                          label: translate('layers.mergeDown'),
                          icon: 'layerMerge',
                          shortcut: 'mergeDown',
                          disabled: mergeBlocker !== null,
                          hint: mergeDownHint(activeLayer?.id),
                          action: actions.onMergeDown
                      }),
                item({
                    id: 'mergeVisible',
                    label: translate('layers.mergeVisible'),
                    icon: 'layerMerge',
                    shortcut: 'mergeVisible',
                    disabled: mergeVisible !== null,
                    hint: mergeHint(translate, mergeVisible),
                    action: actions.onMergeVisible
                }),
                item({
                    id: 'stampVisible',
                    label: translate('layers.stampVisible'),
                    icon: 'layerNew',
                    shortcut: 'stampVisible',
                    disabled: !activeLayer,
                    action: actions.onStampVisible
                }),
                item({
                    id: 'reorder',
                    label: translate('layers.reorder.title'),
                    icon: 'layers',
                    disabled: !activeLayer,
                    submenu: REORDER_ITEMS.map(({ to, shortcut, icon }) =>
                        item({
                            id: `reorder-${to}`,
                            label: translate(`layers.reorder.${to}`),
                            icon,
                            shortcut,
                            action: () => actions.onReorderLayer(to)
                        })
                    )
                }),
                item({
                    id: 'selectLayer',
                    label: translate('layers.pick.title'),
                    icon: 'selection',
                    disabled: !activeLayer,
                    submenu: SELECT_LAYER_ITEMS.map(({ direction, extend, shortcut }) =>
                        item({
                            id: `selectLayer-${shortcut}`,
                            label: translate(`designerShortcuts.${shortcut}`),
                            icon: direction === 'up' ? 'arrowUp' : 'arrowDown',
                            shortcut,
                            action: () => actions.onSelectLayer(direction, extend)
                        })
                    )
                }),
                item({
                    id: 'flatten',
                    label: translate('layers.flatten'),
                    icon: 'layerMerge',
                    disabled: designerStore.state.layers.length === 0,
                    action: actions.onFlatten
                }),
                item({
                    id: 'rasterize',
                    label: translate('layers.rasterize'),
                    icon: 'image',
                    disabled: !isVectorLayer(activeLayer) && !activeLayer?.colorize?.result,
                    action: actions.onRasterizeLayer
                }),
                item({
                    id: 'smartObjects',
                    label: translate('designer.smart.menu'),
                    icon: 'smartObject',
                    submenu: smartObjectEntries(translate, activeLayer, {
                        canConvertToSmartObject: canConvertToSmartObject(
                            designerStore.selectedLayers()
                        ),
                        onConvertToSmartObject: actions.onConvertToSmartObject,
                        onReplaceContents: actions.onReplaceContents,
                        onToggleSmartFilterMask: actions.onToggleSmartFilterMask,
                        onInvertSmartFilterMask: actions.onInvertSmartFilterMask,
                        onToggleSmartFilterMaskEnabled: actions.onToggleSmartFilterMaskEnabled,
                        onUpdateLinked: actions.onUpdateLinked,
                        onRelinkFile: actions.onRelinkFile,
                        onEmbedLinked: actions.onEmbedLinked
                    }).map((entry) => item(entry))
                }),
                { type: 'divider' },
                item({
                    id: 'align',
                    label: translate('designer.arrange.align'),
                    icon: 'alignLeftEdges',
                    disabled: arrangeUnits === 0,
                    submenu: ALIGN_KINDS.map((kind) =>
                        item({
                            id: `align-${kind}`,
                            label: translate(`designer.arrange.alignKind.${kind}`),
                            icon: ALIGN_ICONS[kind],
                            action: () => actions.onArrange({ mode: 'align', kind })
                        })
                    )
                }),
                item({
                    id: 'distribute',
                    label: translate('designer.arrange.distribute'),
                    icon: 'distributeCentersX',
                    disabled: arrangeUnits < MIN_DISTRIBUTE_UNITS,
                    submenu: DISTRIBUTE_KINDS.map((kind) =>
                        item({
                            id: `distribute-${kind}`,
                            label: translate(`designer.arrange.distributeKind.${kind}`),
                            icon: DISTRIBUTE_ICONS[kind],
                            action: () => actions.onArrange({ mode: 'distribute', kind })
                        })
                    )
                }),
                { type: 'divider' },
                select.copyToLayer,
                select.cutToLayer
            ];

        case 'select':
            return [
                select.selectAll,
                select.deselect,
                select.invertSelection,
                item({
                    id: 'selectObject',
                    label: translate('designer.selection.selectObject'),
                    icon: 'toolQuickSelect',
                    disabled: actions.objectSelection !== 'ready',
                    hint:
                        actions.objectSelection === 'ready'
                            ? undefined
                            : translate(`designer.selectObject.${actions.objectSelection}`),
                    action: actions.onSelectObject
                }),
                item({
                    id: 'colorRange',
                    label: `${translate('designer.selection.colorRange')}…`,
                    icon: 'toolEyedropper',
                    action: actions.onColorRange
                }),
                item({
                    id: 'refineEdge',
                    label: `${translate('designer.selection.refineEdge')}…`,
                    icon: 'mask',
                    shortcut: 'refineEdge',
                    disabled: !selection,
                    action: actions.onRefineEdge
                }),
                item({
                    id: 'quickMask',
                    label: translate('designer.selection.quickMask'),
                    icon: 'quickMask',
                    shortcut: 'quickMask',
                    checked: state.quickMask,
                    action: actions.onToggleQuickMask
                }),
                { type: 'divider' },
                item({
                    id: 'modify',
                    label: translate('designer.selection.modifyTitle'),
                    icon: 'selection',
                    disabled: !selection,
                    submenu: MODIFY_KINDS.map((modify) =>
                        item({
                            id: `modify-${modify}`,
                            label: `${translate(`designer.selection.modify.${modify}`)}…`,
                            icon: 'selection',
                            action: () => actions.onModifySelection(modify)
                        })
                    )
                }),
                { type: 'divider' },
                item({
                    id: 'saveSelection',
                    label: translate('designer.selection.saveTitle'),
                    icon: 'save',
                    disabled: !selection,
                    action: actions.onSaveSelection
                }),
                item({
                    id: 'loadSelection',
                    label: translate('designer.selection.loadTitle'),
                    icon: 'openFile',
                    disabled: state.savedSelections.length === 0,
                    submenu: state.savedSelections.map((saved) =>
                        item({
                            id: `load-${saved.id}`,
                            label: saved.name,
                            icon: 'selection',
                            action: () => actions.onLoadSelection(saved.id)
                        })
                    )
                }),
                item({
                    id: 'removeSelection',
                    label: translate('designer.selection.removeSaved'),
                    icon: 'delete',
                    danger: true,
                    disabled: state.savedSelections.length === 0,
                    submenu: state.savedSelections.map((saved) =>
                        item({
                            id: `remove-${saved.id}`,
                            label: saved.name,
                            icon: 'delete',
                            danger: true,
                            action: () => actions.onRemoveSavedSelection(saved.id)
                        })
                    )
                })
            ];

        case 'view':
            return [
                item({
                    id: 'zoomIn',
                    label: translate('view.zoomIn'),
                    icon: 'zoomIn',
                    shortcut: 'zoomIn',
                    action: actions.onZoomIn
                }),
                item({
                    id: 'zoomOut',
                    label: translate('view.zoomOut'),
                    icon: 'zoomOut',
                    shortcut: 'zoomOut',
                    action: actions.onZoomOut
                }),
                item({
                    id: 'fit',
                    label: translate('view.fitContain'),
                    icon: 'fitMode',
                    shortcut: 'fitToWindow',
                    action: actions.onFit
                }),
                item({
                    id: 'zoomActual',
                    label: translate('view.fitActual'),
                    icon: 'zoomActual',
                    shortcut: 'zoomActual',
                    action: actions.onZoomActual
                }),
                item({
                    id: 'zoomToSelection',
                    label: translate('designer.view.zoomToSelection'),
                    icon: 'selection',
                    disabled: !selection,
                    action: actions.onZoomToSelection
                }),
                { type: 'divider' },
                item({
                    id: 'show',
                    label: translate('designer.view.show'),
                    icon: 'eye',
                    submenu: [
                        item({
                            id: 'grid',
                            label: translate('designer.view.grid'),
                            icon: 'grid',
                            checked: settingsStore.state.designer.gridVisible,
                            action: actions.onToggleGrid
                        }),
                        item({
                            id: 'guides',
                            label: translate('designerShortcuts.toggleGuides'),
                            icon: 'guides',
                            shortcut: 'toggleGuides',
                            checked: state.guidesVisible,
                            action: actions.onToggleGuides
                        }),
                        item({
                            id: 'smartGuides',
                            label: translate('designer.view.smartGuides'),
                            icon: 'smartGuides',
                            checked: settingsStore.state.designer.smartGuides,
                            action: actions.onToggleSmartGuides
                        }),
                        { type: 'divider' },
                        item({
                            id: 'assistants',
                            label: translate('designer.view.assistants'),
                            icon: 'toolAssistant',
                            checked: state.assistantsVisible,
                            action: actions.onToggleAssistants
                        }),
                        item({
                            id: 'gridIsometric',
                            label: translate('designer.view.gridIsometric'),
                            icon: 'gridIsometric',
                            checked: settingsStore.state.designer.gridIsometric,
                            action: actions.onToggleGridIsometric
                        }),
                        item({
                            id: 'perspectiveGrid',
                            label: translate('designer.view.perspectiveGrid'),
                            icon: 'perspectiveGrid',
                            checked: settingsStore.state.designer.perspectiveGrid,
                            action: actions.onTogglePerspectiveGrid
                        })
                    ]
                }),
                item({
                    id: 'snap',
                    label: translate('designer.view.snap'),
                    icon: 'magnet',
                    checked: settingsStore.state.designer.snapToGrid,
                    action: actions.onToggleSnap
                }),
                item({
                    id: 'snapToAssistants',
                    label: translate('designer.view.snapToAssistants'),
                    icon: 'toolAssistant',
                    checked: settingsStore.state.designer.snapToAssistants,
                    action: actions.onToggleSnapToAssistants
                }),
                item({
                    id: 'rulers',
                    label: translate('designerShortcuts.toggleRulers'),
                    icon: 'ruler',
                    shortcut: 'toggleRulers',
                    checked: state.rulersVisible,
                    action: actions.onToggleRulers
                }),
                { type: 'divider' },
                item({
                    id: 'mirrorView',
                    label: translate('designerShortcuts.mirrorView'),
                    icon: 'mirrorView',
                    shortcut: 'mirrorView',
                    checked: state.viewMirrored,
                    action: actions.onToggleViewMirror
                }),
                item({
                    id: 'wrapAround',
                    label: translate('designerShortcuts.wrapAround'),
                    icon: 'wrapAround',
                    shortcut: 'wrapAround',
                    checked: state.wrapAround,
                    action: actions.onToggleWrapAround
                }),
                { type: 'divider' },
                item({
                    id: 'histogram',
                    label: translate('histogram.title'),
                    icon: 'histogram',
                    action: actions.onShowHistogram
                }),
                item({
                    id: 'reference',
                    label: translate('designer.reference.menu'),
                    icon: 'image',
                    submenu: REFERENCE_SOURCES.map((source) =>
                        item({
                            id: `reference-${source}`,
                            label: translate(`designer.reference.from.${source}`),
                            icon: REFERENCE_SOURCE_ICONS[source],
                            action: () => actions.onOpenReference(source)
                        })
                    )
                }),
                item({
                    id: 'panels',
                    label: translate('designerShortcuts.togglePanels'),
                    icon: 'layout',
                    shortcut: 'togglePanels',
                    checked: !actions.panelsHidden,
                    action: actions.onTogglePanels
                }),
                item({
                    id: 'toolOptions',
                    label: translate('designer.view.toolOptions'),
                    icon: 'sliders',
                    checked: settingsStore.state.designer.showToolOptions,
                    action: actions.onToggleToolOptions
                }),
                item({
                    id: 'workspaceOpacity',
                    label: translate('designer.view.workspaceOpacity'),
                    icon: 'opacity',
                    submenu: WORKSPACE_OPACITY_STEPS.map((percent) =>
                        item({
                            id: `workspaceOpacity-${percent}`,
                            label: `${percent}%`,
                            checked: settingsStore.state.designer.workspaceOpacity === percent,
                            radio: true,
                            action: () => actions.onSetWorkspaceOpacity(percent)
                        })
                    )
                }),
                item({
                    id: 'resetPanels',
                    label: translate('designer.view.resetPanels'),
                    icon: 'reset',
                    action: actions.onResetPanels
                }),
                item({
                    id: 'fullscreen',
                    label: translate('designerShortcuts.toggleFullscreen'),
                    icon: 'fullscreen',
                    shortcut: 'toggleFullscreen',
                    checked: actions.isFullscreen,
                    action: actions.onToggleFullscreen
                })
            ];
    }
}
