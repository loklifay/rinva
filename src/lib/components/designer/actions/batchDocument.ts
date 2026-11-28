import { get } from 'svelte/store';
import { t } from '#lib/i18n/index.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { PngBytes } from '#lib/types/designer.js';
import { compositeLayers, createCompositePool } from '../canvasCompositor';
import { createDesignerClipboard } from '../clipboard.svelte';
import { createDocumentOps } from '../documentOps';
import { encodePng } from '../png';
import { playSteps, type PlaybackHost, type PlaybackOutcome } from './playback';
import type { ActionStep } from './steps';

/** Batches keep no history: there is nothing to undo and layer snapshots cost memory per step. */
function noHistory(): void {}

/**
 * Host for [`playSteps`] that uses the same store and document operations as the visible
 * designer, without a canvas. The store is held by `claimDesignerForBatch` for the batch.
 */
function batchHost(): PlaybackHost {
    const ops = createDocumentOps({
        docSize: () => ({
            width: designerStore.state.canvasWidth,
            height: designerStore.state.canvasHeight
        }),
        mainCanvas: () => null,
        mainCtx: () => null,
        resizeDoc: (width, height) => designerStore.setCanvasSize(width, height),
        composite: () => {},
        markDirty: () => {},
        saveHistory: noHistory,
        commitSelection: (selection) => designerStore.setSelection(selection),
        discardStep: () => {},
        beginPreview: () => {},
        endPreview: () => {},
        newLayerName: () =>
            get(t)('layers.layerN', { values: { n: designerStore.nextLayerIndex() } }),
        showSelectionPreview: () => {},
        clipboard: createDesignerClipboard()
    });
    return {
        ops,
        history: noHistory,
        save: async () => true,
        exportImage: async () => true
    };
}

export class ActionPlaybackError extends Error {
    outcome: Exclude<PlaybackOutcome, { status: 'done' }>;

    constructor(outcome: Exclude<PlaybackOutcome, { status: 'done' }>) {
        super(`Action playback stopped: ${outcome.status}`);
        this.name = 'ActionPlaybackError';
        this.outcome = outcome;
    }
}

/**
 * Opens the image as the document, runs the steps and flattens the result to PNG.
 * Save and Export steps are no-ops here; the batch decides where to write.
 */
export async function renderBatchDocument(
    image: { source: CanvasImageSource; width: number; height: number },
    path: string,
    steps: readonly ActionStep[],
    stopped: () => boolean
): Promise<PngBytes> {
    const { width, height } = image;
    if (width < 1 || height < 1) throw new Error(`Batch document ${path} is empty`);

    designerStore.openDocument(width, height, path);
    designerStore.initLayers(width, height, image.source, get(t)('layers.background'));

    const outcome = await playSteps(steps, batchHost(), stopped);
    if (outcome.status !== 'done') throw new ActionPlaybackError(outcome);

    const result = new OffscreenCanvas(
        designerStore.state.canvasWidth,
        designerStore.state.canvasHeight
    );
    const context = result.getContext('2d');
    if (!context) throw new Error('Batch document has no 2D context');
    compositeLayers(context, result.width, result.height, { pool: createCompositePool() });
    return encodePng(result);
}
