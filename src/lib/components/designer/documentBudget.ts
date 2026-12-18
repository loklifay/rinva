import { physicalMemoryBytes } from '#lib/services/tauri/index.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { Layer } from '#lib/types/designer.js';
import { referencedUserPatterns, type PatternRef } from './patterns';
import { MAX_CANVAS_AREA, MAX_CANVAS_SIDE, decodedBudget } from './projectFormat';

/** Asked with the size of an image before its pixels are read. `false` refuses it. */
export type Admission = (width: number, height: number) => boolean;

/** Admits images within the canvas limits while they fit into `available` bytes together. */
export function admitWithin(available: number): Admission {
    let remaining = available;
    return (width, height) => {
        const bytes = width * height * 4;
        const fits = width <= MAX_CANVAS_SIDE && height <= MAX_CANVAS_SIDE;
        if (!fits || width * height > MAX_CANVAS_AREA || bytes > remaining) return false;
        remaining -= bytes;
        return true;
    };
}

/** Patterns a layer references, including disabled effects, which keep their parameters. */
export function layerPatterns(layer: Layer): PatternRef[] {
    const refs: PatternRef[] = [];
    if (layer.adjustment?.kind === 'patternFill') refs.push(layer.adjustment.pattern);
    if (layer.style) refs.push(layer.style.patternOverlay.pattern, layer.style.stroke.pattern);
    return refs;
}

function canvasBytes({ width, height }: { width: number; height: number }): number {
    return width * height * 4;
}

/** Surfaces a saved project of the open document would hold, as `checkSurfaces` counts them. */
function documentBytes(): number {
    const { layers, canvasWidth, canvasHeight, selection, savedSelections } = designerStore.state;
    let pages = Number(selection !== null) + Number(designerStore.getSamplingArea() !== null);
    const shared = new Set<OffscreenCanvas>();
    for (const layer of layers) {
        pages += [layer.canvas, layer.mask, layer.colorize?.result].filter(Boolean).length;
        if (layer.smart) shared.add(layer.smart.source.canvas);
        if (layer.smart?.filterMask) shared.add(layer.smart.filterMask.canvas);
    }
    const others = [
        ...shared,
        ...savedSelections.map(({ mask }) => mask),
        ...referencedUserPatterns(layers.flatMap(layerPatterns)).map(({ tile }) => tile)
    ];
    return (
        pages * canvasBytes({ width: canvasWidth, height: canvasHeight }) +
        others.reduce((total, surface) => total + canvasBytes(surface), 0)
    );
}

/** Bytes of the smart sources that only `layers` use. */
function ownSourceBytes(layers: readonly Layer[]): number {
    const ids = new Set(layers.map((layer) => layer.id));
    const kept = new Set(
        designerStore.state.layers
            .filter((layer) => !ids.has(layer.id))
            .map((layer) => layer.smart?.source.canvas)
    );
    const own = new Set(layers.flatMap((layer) => layer.smart?.source.canvas ?? []));
    return [...own]
        .filter((canvas) => !kept.has(canvas))
        .reduce((total, canvas) => total + canvasBytes(canvas), 0);
}

/**
 * By the same budget opening the project has. `replacing` counts the sources the image takes the
 * place of as free.
 */
export async function sourceBudget(): Promise<{
    replacing(layers: readonly Layer[]): Admission;
}> {
    let available = decodedBudget(await physicalMemoryBytes()) - documentBytes();
    return {
        replacing(layers) {
            const freed = ownSourceBytes(layers);
            return (width, height) => {
                // A document already over the budget may still trade a source for one no larger.
                if (!admitWithin(Math.max(0, available) + freed)(width, height)) return false;
                available += freed - canvasBytes({ width, height });
                return true;
            };
        }
    };
}
