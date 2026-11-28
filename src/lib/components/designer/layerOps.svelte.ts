import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { HistoryActionOptions, Layer, LayerStyle } from '#lib/types/designer.js';
import {
    correctionLabelKey,
    defaultCorrection,
    isFill,
    isFilter,
    type Correction
} from './corrections';
import { paintVignette, type EffectPreset } from './effects/presets';
import { confirm } from '#lib/stores/confirm.svelte.js';
import { isVectorLayer } from './vectorLayers';
import { mergeDownPixels, mergedLayersPixels } from './canvasCompositor';
import {
    mergeSelectedBlocker as selectedBlocker,
    mergeVisibleBlocker as visibleBlocker,
    shownLayers,
    type MergeBlocker
} from './layerMerge';
import { recorded } from './actions/recorder.svelte';
import { renderedLayerCanvas } from './smartObjects';
import { newCloneLayer } from './cloneLayers';
import { applyColorizeMask } from './colorizeOps';

/** Layer-stack commands, outside the panel because the panel and the "Layer" menu share them. */
export type HistoryPush = (action: string, options?: HistoryActionOptions) => void;

/** Layers awaiting delete confirmation; the mode renders the dialog (the panel may collapse). */
export const layerDeleteRequest = $state<{ layers: Layer[] }>({ layers: [] });

/** Layers a command affects: the given one if it is outside the selection. */
export function commandTargets(layer: Layer | null): Layer[] {
    if (!layer) return designerStore.selectedLayers();
    const selected = designerStore.selectedLayers();
    return selected.some((item) => item.id === layer.id) ? selected : [layer];
}

export function requestLayerDelete(layer: Layer | null): void {
    layerDeleteRequest.layers = commandTargets(layer);
}

export function cancelLayerDelete(): void {
    layerDeleteRequest.layers = [];
}

export function confirmLayerDelete(history: HistoryPush): void {
    const layers = layerDeleteRequest.layers;
    layerDeleteRequest.layers = [];
    deleteLayers(layers, history);
}

/** @returns whether any layer was removed; the document's last layer is kept. */
export function deleteLayers(layers: readonly Layer[], history: HistoryPush): boolean {
    if (layers.length === 0) return false;
    return recorded({ kind: 'deleteLayer' }, () => {
        const before = designerStore.state.layers.length;
        for (const layer of layers) designerStore.removeLayer(layer.id);
        if (designerStore.state.layers.length === before) return false;
        history('layerDelete', { layerIds: [] });
        return true;
    });
}

export function addLayer(history: HistoryPush): void {
    recorded({ kind: 'newLayer' }, () => {
        designerStore.addLayer(
            get(t)('layers.layerN', { values: { n: designerStore.nextLayerIndex() } })
        );
        history('layerAdd', { layerIds: [] });
    });
}

export function duplicateLayer(layerId: string, history: HistoryPush): void {
    recorded({ kind: 'duplicateLayer' }, () => {
        const layer = designerStore.state.layers.find((item) => item.id === layerId) ?? null;
        const suffix = get(t)('layers.copySuffix');
        for (const target of commandTargets(layer)) {
            designerStore.duplicateLayer(target.id, suffix);
        }
        history('layerDuplicate', { layerIds: [] });
    });
}

/** "Create Layer Clone": the clone goes above the layer; the step stores no pixels. */
export function cloneLayer(layerId: string, history: HistoryPush): void {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    const clone = layer && newCloneLayer(layer, `${layer.name} ${get(t)('layers.cloneSuffix')}`);
    if (!clone) return;
    designerStore.insertLayer(clone);
    history('layerClone', { layerIds: [] });
}

/** @returns whether the layers were merged. */
export function mergeLayerDown(layerId: string, history: HistoryPush): boolean {
    return recorded({ kind: 'mergeDown' }, () => {
        if (designerStore.mergeDownBlocker(layerId) !== null) return false;
        const { layers, canvasWidth, canvasHeight } = designerStore.state;
        const index = layers.findIndex((layer) => layer.id === layerId);
        const merged = mergeDownPixels(layers[index - 1], layers[index], canvasWidth, canvasHeight);
        if (!merged) return false;
        const lower = layers[index - 1].id;
        designerStore.mergeLayerDown(layerId, merged);
        history('layerMerge', { layerIds: [lower] });
        return true;
    });
}

/** "Flatten Image": unlike "Merge Visible", hidden layers are discarded. */
export function flattenImage(history: HistoryPush): void {
    recorded({ kind: 'flatten' }, () => {
        const { layers, layerGroups, canvasWidth, canvasHeight } = designerStore.state;
        const target = layers[0];
        if (!target) return;
        const merged =
            mergedLayersPixels(layers, layerGroups, canvasWidth, canvasHeight) ??
            new OffscreenCanvas(canvasWidth, canvasHeight);
        designerStore.mergeLayers(
            target.id,
            layers.map((layer) => layer.id),
            merged,
            null
        );
        history('flatten', { layerIds: [target.id] });
    });
}

export function mergeSelectedBlocker(): MergeBlocker {
    return selectedBlocker(designerStore.selectedLayers(), designerStore.state.layers);
}

/** "Merge Selected": the result lands in the topmost selected layer and stays in its group. */
export function mergeSelectedLayers(history: HistoryPush): void {
    if (mergeSelectedBlocker() !== null) return;
    const selected = designerStore.selectedLayers();
    const { canvasWidth, canvasHeight } = designerStore.state;
    const flat = selected.map((layer) => ({ ...layer, groupId: null }));
    const merged = mergedLayersPixels(flat, [], canvasWidth, canvasHeight);
    const target = selected.at(-1);
    if (!merged || !target) return;
    designerStore.mergeLayers(
        target.id,
        selected.map((layer) => layer.id),
        merged,
        target.groupId
    );
    history('layerMerge', { layerIds: [target.id] });
}

function documentShownLayers(): Layer[] {
    return shownLayers(designerStore.state.layers, designerStore.state.layerGroups);
}

export function mergeVisibleBlocker(): MergeBlocker {
    return visibleBlocker(documentShownLayers());
}

/**
 * "Merge Visible": composites the visible content into the lowest visible layer, which leaves its
 * groups because their styling is baked in. Hidden layers stay.
 */
export function mergeVisibleLayers(history: HistoryPush): boolean {
    return recorded({ kind: 'mergeVisible' }, () => {
        if (mergeVisibleBlocker() !== null) return false;
        const shown = documentShownLayers();
        const { canvasWidth, canvasHeight, layerGroups } = designerStore.state;
        const merged = mergedLayersPixels(shown, layerGroups, canvasWidth, canvasHeight);
        const target = shown[0];
        if (!merged || !target) return false;
        designerStore.mergeLayers(
            target.id,
            shown.map((layer) => layer.id),
            merged,
            null
        );
        history('layerMerge', { layerIds: [target.id] });
        return true;
    });
}

/** "Stamp Visible" (Ctrl+Alt+Shift+E): visible content composited into a new layer. */
export function stampVisibleLayers(history: HistoryPush): boolean {
    return recorded({ kind: 'stampVisible' }, () => {
        const { canvasWidth, canvasHeight, layerGroups } = designerStore.state;
        const shown = documentShownLayers();
        if (shown.length === 0) return false;
        const merged = mergedLayersPixels(shown, layerGroups, canvasWidth, canvasHeight);
        if (!merged) return false;
        designerStore.addLayer(get(t)('layers.stampName'));
        const layerId = designerStore.state.activeLayerId;
        if (!layerId) return false;
        designerStore.replaceLayerCanvas(layerId, merged);
        history('layerStamp', { layerIds: [] });
        return true;
    });
}

export function moveLayerToEdge(
    layerId: string,
    direction: 'up' | 'down',
    history: HistoryPush
): void {
    if (designerStore.moveLayerToEdge(layerId, direction)) history('layerOrder', { layerIds: [] });
}

/** Hint for an unavailable "Merge Down", or `undefined`. */
export function mergeDownHint(layerId: string | null | undefined): string | undefined {
    const blocker = layerId ? designerStore.mergeDownBlocker(layerId) : 'none';
    if (blocker === 'locked') return get(t)('layers.mergeDownLocked');
    if (blocker === 'group') return get(t)('layers.mergeDownAcrossGroups');
    return undefined;
}

export function toggleLayerMask(layerId: string, history: HistoryPush): void {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    if (!layer) return;
    if (layer.mask) {
        designerStore.removeLayerMask(layerId);
    } else {
        designerStore.addLayerMask(layerId);
        designerStore.consumeSelection();
    }
    history('layerMask', { layerIds: [layerId] });
}

export function moveLayer(layerId: string, direction: 'up' | 'down', history: HistoryPush): void {
    if (designerStore.moveLayer(layerId, direction)) history('layerOrder', { layerIds: [] });
}

/** Groups the selected layers; if they all share a group, the new group nests inside it. */
export function groupLayer(layerId: string, history: HistoryPush): void {
    const selected = designerStore.selectedLayers();
    const picked: Layer[] = selected.length > 0 ? selected : [];
    if (picked.length === 0) {
        const single = designerStore.state.layers.find((layer) => layer.id === layerId);
        if (!single) return;
        picked.push(single);
    }

    const first = picked[0].groupId;
    const parentId = picked.every((layer) => layer.groupId === first) ? first : null;

    const group = designerStore.addLayerGroup(
        get(t)('layers.groupN', {
            values: { n: designerStore.state.layerGroups.length + 1 }
        })
    );
    if (parentId) designerStore.setGroupParent(group.id, parentId);
    for (const layer of picked) designerStore.assignLayerToGroup(layer.id, group.id);
    history('layerGroup', { layerIds: [] });
}

export function ungroupLayer(layerId: string, history: HistoryPush): void {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    // The whole group is dissolved; pulling out one layer would split its contents.
    if (layer?.groupId) designerStore.removeLayerGroup(layer.groupId);
    history('layerGroup', { layerIds: [] });
}

/** An adjustment or filter layer above the active one; the selection moves into its mask. */
export function addAdjustmentLayer(adjustment: Correction, history: HistoryPush): string | null {
    return recorded(
        { kind: 'addCorrectionLayer', correction: adjustment },
        () => {
            designerStore.addAdjustmentLayer(
                adjustment,
                get(t)(correctionLabelKey(adjustment.kind))
            );
            designerStore.consumeSelection();
            history('layerAdd', { layerIds: [] });
            return designerStore.state.activeLayerId;
        },
        (layerId) => (layerId ? correctionMergeKey(layerId) : null)
    );
}

/** Merge key for one layer's correction edits in history and the operation record. */
function correctionMergeKey(layerId: string): string {
    return `layerCorrection:${layerId}`;
}

function correctionAction(correction: Correction): string {
    if (isFilter(correction)) return 'layerFilter';
    return isFill(correction) ? 'layerFill' : 'layerAdjustment';
}

/**
 * Stores an accepted correction of an adjustment, filter or fill layer; `false` for other kinds.
 */
export function setLayerCorrection(
    layerId: string,
    correction: Correction,
    history: HistoryPush
): boolean {
    return recorded({ kind: 'setLayerCorrection', correction }, () => {
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        if (layer?.kind !== 'adjustment') return false;
        designerStore.setLayerAdjustment(layerId, correction);
        history(correctionAction(correction), { layerIds: [] });
        return true;
    });
}

/**
 * Live correction edit from Properties: recorded at once, steps of one slider drag merge. Returns
 * `false` for layers without a correction.
 */
export function editLayerCorrection(
    layerId: string,
    correction: Correction,
    history: HistoryPush
): boolean {
    const key = correctionMergeKey(layerId);
    return recorded(
        { kind: 'setLayerCorrection', correction },
        () => {
            const layer = designerStore.state.layers.find((item) => item.id === layerId);
            if (layer?.kind !== 'adjustment') return false;
            designerStore.setLayerAdjustment(layerId, correction);
            history(correctionAction(correction), { layerIds: [], merge: key });
            return true;
        },
        (written) => (written ? key : null)
    );
}

/**
 * "Reset to defaults" in Properties. It has no merge key, so it stays a separate step. Returns
 * `false` for layers without a correction.
 */
export function resetLayerCorrection(layerId: string, history: HistoryPush): boolean {
    const current = designerStore.state.layers.find((item) => item.id === layerId)?.adjustment;
    if (!current) return false;
    const correction = defaultCorrection(current.kind);
    return recorded({ kind: 'setLayerCorrection', correction }, () => {
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        if (layer?.kind !== 'adjustment') return false;
        designerStore.setLayerAdjustment(layerId, correction);
        history('layerCorrectionReset', { layerIds: [] });
        return true;
    });
}

/**
 * Layer style. The dialog edits live and passes the final result here on close. Returns `false`
 * for adjustment layers, which have no style.
 */
export function applyLayerStyle(
    layerId: string,
    style: LayerStyle | null,
    history: HistoryPush
): boolean {
    return recorded({ kind: 'layerStyle', style }, () => {
        const layer = designerStore.state.layers.find((item) => item.id === layerId);
        if (!layer || layer.kind === 'adjustment') return false;
        designerStore.setLayerStyle(layerId, style);
        history('layerStyle', { layerIds: [] });
        return true;
    });
}

/** A new adjustment layer whose parameters the dialog is still asking for. */
export interface PendingAdjustmentLayer {
    layerId: string;
    /** Sets the correction accepted in the dialog; the operation records the layer with it. */
    commit(correction: Correction, history: HistoryPush): void;
    /** Removes the layer and restores the stack, selection and modified flag. */
    cancel(): void;
}

/**
 * A new layer for an Apply/Cancel dialog. The history step is written only on confirm. The
 * selection is cleared at once because it moved into the mask; the histogram would count it twice.
 */
export function beginAdjustmentLayer(adjustment: Correction): PendingAdjustmentLayer | null {
    const { activeLayerId, selection, quickMask } = designerStore.state;
    const revert = designerStore.beginPreview();
    designerStore.addAdjustmentLayer(adjustment, get(t)(correctionLabelKey(adjustment.kind)));
    const layerId = designerStore.state.activeLayerId;
    if (!layerId) return null;
    designerStore.consumeSelection();
    return {
        layerId,
        commit(correction, history) {
            recorded({ kind: 'addCorrectionLayer', correction }, () => {
                designerStore.setLayerAdjustment(layerId, correction);
                history('layerAdd', { layerIds: [] });
            });
        },
        cancel() {
            designerStore.removeLayer(layerId);
            if (activeLayerId) designerStore.setActiveLayer(activeLayerId);
            designerStore.setSelection(selection);
            designerStore.setQuickMask(quickMask);
            revert();
        }
    };
}

/** An effect: several adjustment layers in one history step, at the stack top. */
export function addEffect(preset: EffectPreset, history: HistoryPush): void {
    const top = designerStore.state.layers.at(-1);
    if (top) designerStore.setActiveLayer(top.id);
    const translate = get(t);
    const effect = translate(`designer.effects.preset.${preset.id}`);
    for (const step of preset.steps) {
        designerStore.addAdjustmentLayer(
            step.adjustment,
            translate('designer.effects.layerName', {
                values: {
                    effect,
                    kind: translate(`designer.adjustments.kind.${step.adjustment.kind}`)
                }
            })
        );
        const layerId = designerStore.state.activeLayerId;
        if (!step.vignette || !layerId) continue;
        designerStore.addLayerMask(layerId);
        const mask = designerStore.state.layers.find((layer) => layer.id === layerId)?.mask;
        if (mask) paintVignette(mask, step.vignette);
    }
    designerStore.consumeSelection();
    history('layerAdd', { layerIds: [] });
}

/** Turns a vector layer into a raster one; a smart object is baked with its smart filters. */
export function rasterizeLayer(layerId: string, history: HistoryPush): void {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    if (layer?.colorize) {
        applyColorizeMask(layerId, history);
        return;
    }
    if (!layer || !isVectorLayer(layer)) return;
    const { canvasWidth, canvasHeight } = designerStore.state;
    const rendered =
        layer.kind === 'smart' ? renderedLayerCanvas(layer, canvasWidth, canvasHeight) : null;
    designerStore.rasterizeLayer(layerId, rendered ?? undefined);
    history('layerRasterize', { layerIds: [layerId] });
}

/**
 * Asks whether to rasterize a vector layer before its pixels are edited. Returns whether the
 * layer is raster now, which is `true` for one that already was.
 */
export async function ensureRasterLayer(
    layer: Layer | null,
    history: HistoryPush
): Promise<boolean> {
    if (!layer || !isVectorLayer(layer)) return true;
    const translate = get(t);
    const confirmed = await confirm({
        title: translate('designer.rasterize.title'),
        message: translate(`designer.rasterize.message.${layer.kind}`, {
            values: { name: layer.name }
        }),
        confirmLabel: translate('designer.rasterize.confirm'),
        icon: 'image'
    });
    if (!confirmed) return false;
    rasterizeLayer(layer.id, history);
    return true;
}

/** The chain button: links the selected layers, or unlinks them if all are already linked. */
export function toggleLink(history: HistoryPush): void {
    const selected = designerStore.selectedLayers();
    if (selected.length > 0 && selected.every((layer) => isLinked(layer))) {
        designerStore.unlinkLayers(selected.map((layer) => layer.id));
    } else if (selected.length >= 2) {
        designerStore.linkLayers(selected.map((layer) => layer.id));
    } else {
        return;
    }
    history('layerLink', { layerIds: [] });
}

export function isLinked(layer: Layer): boolean {
    return designerStore.linkedLayers(layer.id).length > 0;
}

export function toggleClipped(layerId: string, history: HistoryPush): void {
    designerStore.toggleLayerClipped(layerId);
    history('layerClip', { layerIds: [] });
}

/** The copied layer style, held by reference because styles are immutable. */
let styleClipboard = $state.raw<LayerStyle | null>(null);

export function copiedStyle(): LayerStyle | null {
    return styleClipboard;
}

export function copyLayerStyle(layerId: string): void {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    if (layer?.style) styleClipboard = layer.style;
}

/** Pastes onto all selected layers except adjustment layers, which have no style. */
export function pasteLayerStyle(layer: Layer, history: HistoryPush): void {
    const style = styleClipboard;
    if (!style) return;
    const targets = commandTargets(layer).filter((item) => item.kind !== 'adjustment');
    if (targets.length === 0) return;
    recorded({ kind: 'layerStyle', style }, () => {
        for (const target of targets) designerStore.setLayerStyle(target.id, style);
        history('layerStyle', { layerIds: [] });
    });
}

export function clearLayerStyle(layer: Layer, history: HistoryPush): void {
    const targets = commandTargets(layer).filter((item) => item.style !== null);
    if (targets.length === 0) return;
    recorded({ kind: 'layerStyle', style: null }, () => {
        for (const target of targets) designerStore.setLayerStyle(target.id, null);
        history('layerStyle', { layerIds: [] });
    });
}

/** Shows the mask in place of the layer content: mask edit mode. */
export function toggleMaskView(layerId: string): void {
    designerStore.toggleMaskVisible(layerId);
}
