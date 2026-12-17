import type { Affine, Layer } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { context2d } from '../canvas2d';
import { bumpLayerPixels } from '../pixelRevisions';
import {
    affineDraw,
    documentTransformedVector,
    isVectorLayer,
    transformedVector,
    type VectorParams
} from '../vectorLayers';

type Follower =
    | { kind: 'raster'; id: string; original: OffscreenCanvas; current: OffscreenCanvas }
    | { kind: 'vector'; layer: Layer };

/** A raster follower gets a new canvas, as history captures the "before" side from the old one. */
export class LinkedFollowers {
    private readonly followers: Follower[];
    private readonly moving: ReadonlySet<string>;

    private constructor(activeLayerId: string, followers: Follower[]) {
        this.followers = followers;
        this.moving = new Set([
            activeLayerId,
            ...followers.map((item) => (item.kind === 'vector' ? item.layer.id : item.id))
        ]);
    }

    /** `null` if no linked layer can move. */
    static begin(activeLayerId: string, width: number, height: number): LinkedFollowers | null {
        const followers: Follower[] = [];
        for (const layer of designerStore.linkedLayers(activeLayerId)) {
            if (layer.locked || layer.lockPosition) continue;
            if (isVectorLayer(layer)) {
                followers.push({ kind: 'vector', layer });
            } else if (layer.kind === 'raster' && layer.canvas) {
                const current = new OffscreenCanvas(width, height);
                context2d(current).drawImage(layer.canvas, 0, 0);
                followers.push({ kind: 'raster', id: layer.id, original: layer.canvas, current });
            }
        }
        if (followers.length === 0) return null;
        for (const item of followers) {
            if (item.kind === 'raster') designerStore.replaceLayerCanvas(item.id, item.current);
        }
        return new LinkedFollowers(activeLayerId, followers);
    }

    /** A raster moves by whole pixels to stay sharp, and the whole link has to move with it. */
    get hasRaster(): boolean {
        return this.followers.some((item) => item.kind === 'raster');
    }

    /** `layer` of the link after `matrix`. A clone already moves with a source from the link. */
    transformed(layer: Layer, matrix: Affine): VectorParams {
        return layer.clone && this.moving.has(layer.clone.sourceId)
            ? documentTransformedVector(layer, matrix)
            : transformedVector(layer, matrix);
    }

    follow(matrix: Affine): void {
        const draw = affineDraw(matrix);
        for (const follower of this.followers) {
            if (follower.kind === 'vector') {
                const { layer } = follower;
                designerStore.setLayerVector(layer.id, this.transformed(layer, matrix));
                continue;
            }
            const ctx = context2d(follower.current);
            ctx.clearRect(0, 0, follower.current.width, follower.current.height);
            draw(ctx, follower.original);
            bumpLayerPixels(follower.id);
        }
    }

    cancel(): void {
        for (const follower of this.followers) {
            if (follower.kind === 'vector') {
                designerStore.setLayerVector(follower.layer.id, follower.layer);
            } else {
                designerStore.replaceLayerCanvas(follower.id, follower.original);
                bumpLayerPixels(follower.id);
            }
        }
    }
}
