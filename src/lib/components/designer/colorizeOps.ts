import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { colorizeLineart } from '#lib/services/tauri/index.js';
import { MAX_COLORIZE_PIXELS } from '#lib/limits.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { ColorizeMask, Layer } from '#lib/types/designer.js';
import { mergedLayersPixels } from './canvasCompositor';
import { bakedColorize, newColorizeMask } from './colorizeMask';
import type { HistoryPush } from './layerOps.svelte';
import { sharedSurface } from './smartObjects';

/** Colorize-mask commands. Each edit replaces the description whole; history keeps the old one. */

export type ColorizeOp = 'update' | 'apply';

function colorizeLayer(layerId: string): (Layer & { colorize: ColorizeMask }) | null {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    return layer?.canvas && layer.colorize ? (layer as Layer & { colorize: ColorizeMask }) : null;
}

/** Adds an empty layer above the active one; hints are painted on it with ordinary brushes. */
export function addColorizeMask(history: HistoryPush): void {
    designerStore.addLayer(
        get(t)('designer.colorize.layerName', { values: { n: designerStore.nextLayerIndex() } })
    );
    const layerId = designerStore.state.activeLayerId;
    if (!layerId) return;
    designerStore.setLayerColorize(layerId, newColorizeMask());
    history('colorizeAdd', { layerIds: [] });
}

/** Edits mask parameters without recomputing; `merge` joins steps of one slider drag. */
export function editColorizeMask(
    layerId: string,
    patch: Partial<Omit<ColorizeMask, 'result' | 'colors'>>,
    history: HistoryPush,
    merge?: string
): void {
    const layer = colorizeLayer(layerId);
    if (!layer) return;
    designerStore.setLayerColorize(layerId, { ...layer.colorize, ...patch });
    history('colorizeEdit', { layerIds: [], merge });
}

/**
 * "Update": recolors from the hints and the line art (colorize layers excluded). Throws above
 * [`MAX_COLORIZE_PIXELS`]; returns `false` if the layer, size or gap changed meanwhile.
 */
export async function updateColorizeMask(layerId: string, history: HistoryPush): Promise<boolean> {
    const layer = colorizeLayer(layerId);
    if (!layer?.canvas) return false;
    const { layers, layerGroups, canvasWidth: width, canvasHeight: height } = designerStore.state;
    if (width * height > MAX_COLORIZE_PIXELS) {
        throw new Error(
            get(t)('designer.colorize.tooLarge', {
                values: { max: MAX_COLORIZE_PIXELS / (1024 * 1024) }
            })
        );
    }
    const lineart = mergedLayersPixels(
        layers.filter((item) => !item.colorize),
        layerGroups,
        width,
        height
    );
    const lineartCtx = lineart?.getContext('2d');
    const hintsCtx = layer.canvas.getContext('2d');
    if (!lineartCtx || !hintsCtx) return false;

    const { gap } = layer.colorize;
    const colorized = await colorizeLineart(
        lineartCtx.getImageData(0, 0, width, height),
        hintsCtx.getImageData(0, 0, width, height),
        { gap }
    );

    const current = colorizeLayer(layerId);
    if (!current || current.canvas !== layer.canvas || current.colorize.gap !== gap) return false;
    const result = new OffscreenCanvas(width, height);
    const resultCtx = result.getContext('2d');
    if (!resultCtx) return false;
    const image = resultCtx.createImageData(width, height);
    image.data.set(colorized.pixels);
    resultCtx.putImageData(image, 0, 0);
    const { transparent } = current.colorize;
    designerStore.setLayerColorize(layerId, {
        ...current.colorize,
        result: sharedSurface(result),
        colors: colorized.colors,
        transparent: transparent && colorized.colors.includes(transparent) ? transparent : null
    });
    history('colorizeUpdate', { layerIds: [] });
    return true;
}

/**
 * "Apply": bakes the result into the layer pixels in place of the hints. Returns `false` if there
 * is no result yet.
 */
export function applyColorizeMask(layerId: string, history: HistoryPush): boolean {
    const layer = colorizeLayer(layerId);
    const baked = layer && bakedColorize(layer.colorize);
    if (!baked) return false;
    designerStore.replaceLayerCanvas(layerId, baked);
    designerStore.setLayerColorize(layerId, null);
    history('colorizeApply', { layerIds: [layerId] });
    return true;
}
