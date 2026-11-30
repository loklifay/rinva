import type { IconName } from '#lib/icons.js';
import { TOOL_DEFS } from '#lib/components/designer/toolDefs.js';
import { REORDER_ITEMS, SELECT_LAYER_ITEMS } from '#lib/components/designer/layerOrderShortcuts.js';
import type { DesignerShortcutSettings, ShortcutSettings } from '#lib/types/index.js';

/**
 * Icon of a shortcut row, the same as the command's in the toolbar and menus. `null`
 * means no recognizable icon; the slot stays empty so labels do not shift.
 */
export const VIEWER_SHORTCUT_ICONS: Record<keyof ShortcutSettings, IconName> = {
    prev: 'prev',
    next: 'next',
    first: 'first',
    last: 'last',
    prevFrame: 'prevFrame',
    nextFrame: 'nextFrame',
    zoomIn: 'zoomIn',
    zoomOut: 'zoomOut',
    zoomReset: 'zoomReset',
    zoomActual: 'zoomActual',
    fitMode: 'fitMode',
    rotateLeft: 'rotateLeft',
    rotateRight: 'rotateRight',
    flipHorizontal: 'flipHorizontal',
    flipVertical: 'flipVertical',
    undo: 'undo',
    redo: 'redo',
    rating0: 'starOff',
    rating1: 'star',
    rating2: 'star',
    rating3: 'star',
    rating4: 'star',
    rating5: 'star',
    openFile: 'openFile',
    changeFolder: 'folder',
    saveAs: 'saveAs',
    copy: 'copy',
    copyAsFile: 'file',
    cutFile: 'cut',
    copyPath: 'copyPath',
    paste: 'paste',
    duplicateFile: 'duplicate',
    rename: 'rename',
    delete: 'delete',
    restoreLast: 'restoreLast',
    openInExplorer: 'openInExplorer',
    print: 'print',
    magnifier: 'magnifier',
    colorPicker: 'colorPicker',
    crop: 'crop',
    miniMap: 'miniMap',
    search: 'search',
    findDuplicates: 'findDuplicates',
    removeBackground: 'removeBackground',
    compare: 'compare',
    slideshow: 'slideshow',
    designer: 'designer',
    info: 'info',
    toggleThumbnails: 'thumbnails',
    maximize: 'window',
    fullscreen: 'fullscreen',
    settings: 'settings',
    help: 'keyboard',
    closeApp: 'close'
};

type DesignerToolShortcut = Extract<keyof DesignerShortcutSettings, `tool${string}`>;
type DesignerCommandShortcut = Exclude<keyof DesignerShortcutSettings, DesignerToolShortcut>;

const TOOL_SHORTCUT_ICONS = Object.fromEntries(
    Object.values(TOOL_DEFS).flatMap((def) => ('shortcut' in def ? [[def.shortcut, def.icon]] : []))
) as Record<DesignerToolShortcut, IconName>;

type LayerOrderShortcut = (typeof LAYER_ORDER_ITEMS)[number]['shortcut'];

const LAYER_ORDER_ITEMS = [...REORDER_ITEMS, ...SELECT_LAYER_ITEMS];

const LAYER_ORDER_ICONS = Object.fromEntries(
    LAYER_ORDER_ITEMS.map((item) => [item.shortcut, item.icon])
) as Record<LayerOrderShortcut, IconName>;

const DESIGNER_COMMAND_ICONS: Record<DesignerCommandShortcut, IconName | null> = {
    save: 'save',
    saveAs: 'saveAs',
    undo: 'undo',
    redo: 'redo',
    selectAll: 'selectAll',
    deselect: 'deselect',
    invertSelection: 'invertSelection',
    cut: 'cut',
    copy: 'copy',
    paste: 'paste',
    pasteInPlace: 'paste',
    pasteInto: 'paste',
    copyToNewLayer: 'layerNew',
    cutToNewLayer: 'layerNew',
    copyMerged: 'layers',
    deleteSelection: 'delete',
    fill: 'fill',
    fillForeground: 'fill',
    fillBackground: 'fill',
    newLayer: 'layerNew',
    invertColors: 'invertColors',
    transform: 'transformFree',
    transformAgain: 'transformFree',
    transformWarp: 'transformFree',
    transformPuppet: 'transformFree',
    contentAwareScale: 'transformFree',
    swapColors: 'swapColors',
    resetColors: 'resetColors',
    brushSizeIncrease: null,
    brushSizeDecrease: null,
    brushHardnessIncrease: null,
    brushHardnessDecrease: null,
    togglePanels: 'layout',
    toggleFullscreen: 'fullscreen',
    toggleGuides: 'guides',
    toggleRulers: 'ruler',
    flipHorizontal: 'flipHorizontal',
    flipVertical: 'flipVertical',
    corrections: 'adjustHueSaturation',
    zoomIn: 'zoomIn',
    zoomOut: 'zoomOut',
    fitToWindow: 'fitMode',
    zoomActual: 'zoomActual',
    rotateView: 'rotateRight',
    mirrorView: 'mirrorView',
    wrapAround: 'wrapAround',
    imageSize: 'resize',
    canvasSize: 'frame',
    levels: 'adjustLevels',
    curves: 'adjustCurves',
    colorBalance: 'adjustColorBalance',
    desaturate: 'adjustDesaturate',
    blackWhite: 'adjustBlackWhite',
    groupLayers: 'folder',
    ungroupLayers: 'folder',
    mergeDown: 'layerMerge',
    mergeVisible: 'layerMerge',
    stampVisible: 'layerNew',
    ...LAYER_ORDER_ICONS,
    quickMask: 'quickMask',
    refineEdge: 'mask'
};

export const DESIGNER_SHORTCUT_ICONS: Record<keyof DesignerShortcutSettings, IconName | null> = {
    ...TOOL_SHORTCUT_ICONS,
    ...DESIGNER_COMMAND_ICONS
};
