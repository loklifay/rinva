/**
 * Per-layer pixel revisions. Pixels are edited in place, so thumbnails and the composite cache
 * detect edits by revision. Bumped by `markDirty` and by history steps and jumps.
 * Not reactive: read when something else triggers a redraw.
 */

let epoch = 0;
let counter = 0;
const revisions = new Map<string, number>();

export function bumpLayerPixels(layerId: string): void {
    counter += 1;
    revisions.set(layerId, counter);
}

/** For edits that bypass `markDirty` and may have changed any layer. */
export function bumpAllLayerPixels(): void {
    epoch += 1;
    revisions.clear();
}

export function layerPixelRevision(layerId: string): string {
    return `${epoch}:${revisions.get(layerId) ?? 0}`;
}
