import { cloneMask } from './mask';
import {
    coverageBlocks,
    cropCoverage,
    cropRgba,
    decontaminationLayout,
    placeCoverage,
    placeRgba,
    refineLayout,
    refineReadsImage,
    type RefineEdgeOptions,
    type RefineTile,
    type RgbaImage
} from './refineEdge';
import { createTilePool, type TilePool } from './refineEdgeThreads';
import type { PixelRect, SelectionMask } from '#lib/types/designer.js';

/**
 * Select and Mask session: recomputes only edge tiles per slider move. Tiles a previous run
 * changed and the new one skips revert to the source only once the new run finishes.
 */
export interface RefineEdgeSession {
    preview(options: RefineEdgeOptions): Promise<boolean>;
    /** Mask for `options`; `null` when superseded by a newer call or the dialog closed. */
    refined(options: RefineEdgeOptions): Promise<SelectionMask | null>;
    /** Decontaminates `pixels` by `coverage`, in place. */
    decontaminate(
        pixels: RgbaImage,
        coverage: SelectionMask,
        radius: number,
        amount: number
    ): Promise<boolean>;
    dispose(): void;
}

/** `readGuide` is called once, on the first preview whose options read image colors. */
export function createRefineEdgeSession(
    mask: SelectionMask,
    readGuide: () => RgbaImage | null,
    onChange: (mask: SelectionMask, rect: PixelRect) => void,
    pool: TilePool = createTilePool()
): RefineEdgeSession {
    const { width, height } = mask;
    const blocks = coverageBlocks(mask);
    const out = cloneMask(mask);
    let changed = new Map<number, RefineTile>();
    let running: { key: string; promise: Promise<boolean> } | null = null;
    let completed: string | null = null;
    let guide: RgbaImage | null | undefined;

    function restore(tile: RefineTile): void {
        placeCoverage(out, tile.core, cropCoverage(mask, tile.core));
        onChange(out, tile.core);
    }

    function preview(options: RefineEdgeOptions): Promise<boolean> {
        const plain: RefineEdgeOptions = {
            radius: options.radius,
            smartRadius: options.smartRadius,
            smooth: options.smooth,
            feather: options.feather,
            contrast: options.contrast,
            shiftEdge: options.shiftEdge
        };
        const key = JSON.stringify(plain);
        if (running?.key === key) return running.promise;
        if (completed === key) return Promise.resolve(true);
        completed = null;

        const layout = refineLayout(width, height, blocks, plain);
        const reads = refineReadsImage(plain);
        if (reads && guide === undefined) guide = readGuide();
        const colors = reads ? (guide ?? null) : null;
        const work = pool
            .run(
                layout,
                (tile) => ({
                    kind: 'refine',
                    tile,
                    options: plain,
                    coverage: cropCoverage(mask, tile.region),
                    guide: colors ? cropRgba(colors, tile.region) : null
                }),
                (tile, data) => {
                    placeCoverage(out, tile.core, data);
                    changed.set(tile.index, tile);
                    onChange(out, tile.core);
                }
            )
            .then((done) => {
                if (!done) return false;
                const wanted = new Set(layout.map((tile) => tile.index));
                for (const [index, tile] of changed) {
                    if (!wanted.has(index)) restore(tile);
                }
                changed = new Map(layout.map((tile) => [tile.index, tile]));
                completed = key;
                return true;
            });
        const promise = work.finally(() => {
            if (running?.promise === promise) running = null;
        });
        running = { key, promise };
        return promise;
    }

    return {
        preview,

        async refined(options) {
            return (await preview(options)) ? cloneMask(out) : null;
        },

        decontaminate(pixels, coverage, radius, amount) {
            running = null;
            completed = null;
            return pool.run(
                decontaminationLayout(coverage, radius),
                (tile) => ({
                    kind: 'decontaminate',
                    tile,
                    radius,
                    amount,
                    coverage: cropCoverage(coverage, tile.region),
                    pixels: cropRgba(pixels, tile.region)
                }),
                (tile, data) =>
                    placeRgba(
                        pixels,
                        tile.core,
                        new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength)
                    )
            );
        },

        dispose() {
            running = null;
            pool.dispose();
        }
    };
}
