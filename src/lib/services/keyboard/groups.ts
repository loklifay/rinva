import type { DesignerShortcutSettings, ShortcutSettings } from '#lib/types/index.js';

export interface ShortcutGroup<K extends string> {
    /** Translation key of the group title. */
    titleKey: string;
    actions: K[];
}

/**
 * Viewer shortcuts grouped by purpose for the cheat sheet and settings. A shortcut
 * missing here is not shown to the user.
 */
export const VIEWER_SHORTCUT_GROUPS: ShortcutGroup<keyof ShortcutSettings>[] = [
    {
        titleKey: 'shortcutGroups.navigation',
        actions: ['prev', 'next', 'first', 'last', 'prevFrame', 'nextFrame']
    },
    {
        titleKey: 'shortcutGroups.zoom',
        actions: ['zoomIn', 'zoomOut', 'zoomReset', 'zoomActual', 'fitMode']
    },
    {
        titleKey: 'shortcutGroups.transform',
        actions: ['rotateLeft', 'rotateRight', 'flipHorizontal', 'flipVertical', 'undo', 'redo']
    },
    {
        titleKey: 'shortcutGroups.marks',
        actions: ['rating0', 'rating1', 'rating2', 'rating3', 'rating4', 'rating5']
    },
    {
        titleKey: 'shortcutGroups.file',
        actions: [
            'openFile',
            'changeFolder',
            'saveAs',
            'copy',
            'copyAsFile',
            'cutFile',
            'copyPath',
            'paste',
            'duplicateFile',
            'rename',
            'delete',
            'restoreLast',
            'openInExplorer',
            'print'
        ]
    },
    {
        titleKey: 'shortcutGroups.tools',
        actions: [
            'magnifier',
            'colorPicker',
            'crop',
            'miniMap',
            'search',
            'findDuplicates',
            'removeBackground',
            'compare',
            'slideshow',
            'designer'
        ]
    },
    {
        titleKey: 'shortcutGroups.window',
        actions: [
            'info',
            'toggleThumbnails',
            'maximize',
            'fullscreen',
            'settings',
            'help',
            'closeApp'
        ]
    }
];

const DESIGNER_TOOL_ACTIONS: (keyof DesignerShortcutSettings)[] = [
    'toolMove',
    'toolSelectRectangle',
    'toolSelectEllipse',
    'toolLasso',
    'toolPolygonLasso',
    'toolMagneticLasso',
    'toolMagicWand',
    'toolQuickSelect',
    'toolCrop',
    'toolEyedropper',
    'toolBrush',
    'toolPencil',
    'toolStamp',
    'toolHistoryBrush',
    'toolHealingBrush',
    'toolEraser',
    'toolGradient',
    'toolFill',
    'toolBlur',
    'toolSharpen',
    'toolDodge',
    'toolRedEye',
    'toolText',
    'toolShapeRectangle',
    'toolHand',
    'toolZoom'
];

/**
 * Only view rotation and a tool may share a key: rotation is a hold with a drag,
 * a tool is a press without one.
 */
export function designerActionsShareKey(
    first: keyof DesignerShortcutSettings,
    second: keyof DesignerShortcutSettings
): boolean {
    return (
        (first === 'rotateView' && DESIGNER_TOOL_ACTIONS.includes(second)) ||
        (second === 'rotateView' && DESIGNER_TOOL_ACTIONS.includes(first))
    );
}

export const DESIGNER_SHORTCUT_GROUPS: ShortcutGroup<keyof DesignerShortcutSettings>[] = [
    {
        titleKey: 'shortcutGroups.designerTools',
        actions: DESIGNER_TOOL_ACTIONS
    },
    {
        titleKey: 'shortcutGroups.designerCommands',
        actions: [
            'save',
            'saveAs',
            'undo',
            'redo',
            'selectAll',
            'deselect',
            'invertSelection',
            'cut',
            'copy',
            'paste',
            'pasteInPlace',
            'pasteInto',
            'copyToNewLayer',
            'cutToNewLayer',
            'copyMerged',
            'deleteSelection',
            'fill',
            'fillForeground',
            'fillBackground',
            'newLayer',
            'invertColors',
            'transform',
            'transformAgain',
            'transformWarp',
            'transformPuppet',
            'contentAwareScale',
            'swapColors',
            'resetColors',
            'brushSizeIncrease',
            'brushSizeDecrease',
            'brushHardnessIncrease',
            'brushHardnessDecrease',
            'togglePanels',
            'toggleFullscreen',
            'toggleGuides',
            'toggleRulers',
            'flipHorizontal',
            'flipVertical',
            'corrections',
            'zoomIn',
            'zoomOut',
            'fitToWindow',
            'zoomActual',
            'rotateView',
            'mirrorView',
            'wrapAround',
            'imageSize',
            'canvasSize',
            'levels',
            'curves',
            'colorBalance',
            'desaturate',
            'blackWhite'
        ]
    },
    {
        titleKey: 'shortcutGroups.designerLayers',
        actions: [
            'groupLayers',
            'ungroupLayers',
            'mergeDown',
            'mergeVisible',
            'stampVisible',
            'selectLayerAbove',
            'selectLayerBelow',
            'addLayerAboveToSelection',
            'addLayerBelowToSelection',
            'moveLayerUp',
            'moveLayerDown',
            'moveLayerToTop',
            'moveLayerToBottom',
            'quickMask',
            'refineEdge'
        ]
    }
];
