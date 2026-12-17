import { designerStore } from '#lib/stores/designer.svelte.js';
import type { DesignerShortcutSettings } from '#lib/types/settings.js';
import type { AdjustmentKind } from './adjustments/types';
import {
    ADJUSTMENT_SHORTCUTS,
    TRANSFORM_MODE_SHORTCUTS,
    TRANSFORM_SHORTCUT_MODE,
    type DesignerMenuActions
} from './designerMenus';
import { REORDER_ITEMS, SELECT_LAYER_ITEMS } from './layerOrderShortcuts';

/** Commands with a shortcut but no main-menu item. */
export interface DesignerKeyCommands {
    onFillForeground: () => void;
    onFillBackground: () => void;
    onSwapColors: () => void;
    onResetColors: () => void;
    onBrushSizeDecrease: () => void;
    onBrushSizeIncrease: () => void;
    onBrushHardnessDecrease: () => void;
    onBrushHardnessIncrease: () => void;
}

export type DesignerCommands = DesignerMenuActions & DesignerKeyCommands;

/**
 * A command that does nothing while a long operation holds the document, so Undo or paste cannot
 * alter a document whose snapshot is being written. A synchronous throw becomes a rejection.
 */
export function whenIdle<A extends unknown[]>(
    command: (...args: A) => unknown
): (...args: A) => void {
    return (...args) => {
        if (designerStore.state.isProcessing) return;
        void (async () => command(...args))();
    };
}

/**
 * Commands that run during a tool press without ending it: they change the view or the brush.
 * Undo and Redo are here because they cancel a move in progress themselves.
 */
const DURING_PRESS: ReadonlySet<string> = new Set<keyof DesignerCommands>([
    'onUndo',
    'onRedo',
    'onZoomIn',
    'onZoomOut',
    'onFit',
    'onZoomActual',
    'onToggleViewMirror',
    'onToggleWrapAround',
    'onToggleGuides',
    'onToggleRulers',
    'onTogglePanels',
    'onToggleFullscreen',
    'onSwapColors',
    'onResetColors',
    'onBrushSizeDecrease',
    'onBrushSizeIncrease',
    'onBrushHardnessDecrease',
    'onBrushHardnessIncrease'
]);

/**
 * `settlePress` runs before a command that reads or edits the document. Value properties are copied
 * with their getters, since a snapshot would go stale.
 */
export function guardCommands<T extends object>(commands: T, settlePress?: () => void): T {
    const guarded = {} as T;
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(commands))) {
        const command: unknown = descriptor.value;
        if (typeof command !== 'function') {
            Object.defineProperty(guarded, key, descriptor);
            continue;
        }
        const run = command as (...args: unknown[]) => unknown;
        const settles = settlePress && !DURING_PRESS.has(key);
        Object.defineProperty(guarded, key, {
            ...descriptor,
            value: whenIdle((...args: unknown[]) => {
                if (settles) settlePress();
                return run(...args);
            })
        });
    }
    return guarded;
}

/**
 * Runs a long operation, holding the document. Returns `null` if it was already busy.
 */
export async function runExclusive<T>(operation: () => Promise<T>): Promise<T | null> {
    const release = designerStore.beginProcessing();
    if (!release) return null;
    try {
        return await operation();
    } finally {
        release();
    }
}

type KeyBinding = readonly [keyof DesignerShortcutSettings, (commands: DesignerCommands) => void];

const ADJUSTMENT_BINDINGS: KeyBinding[] = Object.entries(ADJUSTMENT_SHORTCUTS).map(
    ([kind, shortcut]) => [shortcut, (commands) => commands.onAdjustment(kind as AdjustmentKind)]
);

/**
 * Mode shortcuts except tool selection, which `toolForShortcut` resolves. If one combination is
 * bound to two actions, the first in this list wins.
 */
export const KEY_BINDINGS: readonly KeyBinding[] = [
    ['save', (commands) => commands.onSave()],
    ['saveAs', (commands) => commands.onSaveAs()],
    ['undo', (commands) => commands.onUndo()],
    ['redo', (commands) => commands.onRedo()],
    ['selectAll', (commands) => commands.onSelectAll()],
    ['cut', (commands) => commands.onCut()],
    ['copy', (commands) => commands.onCopy()],
    ['paste', (commands) => commands.onPaste()],
    ['pasteInPlace', (commands) => commands.onPasteInPlace()],
    ['pasteInto', (commands) => commands.onPasteInto()],
    ['cutToNewLayer', (commands) => commands.onCutToLayer()],
    ['copyToNewLayer', (commands) => commands.onCopyToLayer()],
    ['deleteSelection', (commands) => commands.onDelete()],
    ['fill', (commands) => commands.onFill()],
    ['fillForeground', (commands) => commands.onFillForeground()],
    ['fillBackground', (commands) => commands.onFillBackground()],
    ['groupLayers', (commands) => commands.onGroupLayers()],
    ['ungroupLayers', (commands) => commands.onUngroupLayers()],
    ['mergeDown', (commands) => commands.onMergeDown()],
    ['mergeVisible', (commands) => commands.onMergeVisible()],
    ['stampVisible', (commands) => commands.onStampVisible()],
    ...SELECT_LAYER_ITEMS.map(({ shortcut, direction, extend }): KeyBinding => [
        shortcut,
        (commands) => commands.onSelectLayer(direction, extend)
    ]),
    ...REORDER_ITEMS.map(({ shortcut, to }): KeyBinding => [
        shortcut,
        (commands) => commands.onReorderLayer(to)
    ]),
    ['newLayer', (commands) => commands.onNewLayer()],
    ['copyMerged', (commands) => commands.onCopyMerged()],
    ['zoomIn', (commands) => commands.onZoomIn()],
    ['zoomOut', (commands) => commands.onZoomOut()],
    ['fitToWindow', (commands) => commands.onFit()],
    ['zoomActual', (commands) => commands.onZoomActual()],
    ...ADJUSTMENT_BINDINGS,
    ['imageSize', (commands) => commands.onImageSize()],
    ['canvasSize', (commands) => commands.onCanvasSize()],
    ['transform', (commands) => commands.onTransform(TRANSFORM_SHORTCUT_MODE)],
    [TRANSFORM_MODE_SHORTCUTS.warp, (commands) => commands.onTransform('warp')],
    [TRANSFORM_MODE_SHORTCUTS.puppet, (commands) => commands.onTransform('puppet')],
    [TRANSFORM_MODE_SHORTCUTS.contentAware, (commands) => commands.onTransform('contentAware')],
    ['transformAgain', (commands) => commands.onTransformAgain()],
    ['deselect', (commands) => commands.onDeselect()],
    ['invertSelection', (commands) => commands.onInvertSelection()],
    ['quickMask', (commands) => commands.onToggleQuickMask()],
    ['refineEdge', (commands) => commands.onRefineEdge()],
    ['toggleGuides', (commands) => commands.onToggleGuides()],
    ['toggleRulers', (commands) => commands.onToggleRulers()],
    ['mirrorView', (commands) => commands.onToggleViewMirror()],
    ['wrapAround', (commands) => commands.onToggleWrapAround()],
    ['swapColors', (commands) => commands.onSwapColors()],
    ['resetColors', (commands) => commands.onResetColors()],
    ['brushSizeDecrease', (commands) => commands.onBrushSizeDecrease()],
    ['brushSizeIncrease', (commands) => commands.onBrushSizeIncrease()],
    ['brushHardnessDecrease', (commands) => commands.onBrushHardnessDecrease()],
    ['brushHardnessIncrease', (commands) => commands.onBrushHardnessIncrease()],
    ['togglePanels', (commands) => commands.onTogglePanels()],
    ['toggleFullscreen', (commands) => commands.onToggleFullscreen()],
    ['flipHorizontal', (commands) => commands.onFlip('horizontal')],
    ['flipVertical', (commands) => commands.onFlip('vertical')]
];

/** The command bound to a keypress, or `undefined`. */
export function commandForKey(
    shortcuts: DesignerShortcutSettings,
    matches: (shortcut: string) => boolean
): ((commands: DesignerCommands) => void) | undefined {
    return KEY_BINDINGS.find(([action]) => matches(shortcuts[action]))?.[1];
}
