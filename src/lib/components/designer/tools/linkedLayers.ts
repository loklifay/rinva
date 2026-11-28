import type { Affine, Layer } from '#lib/types/designer.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { bumpLayerPixels } from '../pixelRevisions';
import { affineDraw, isVectorLayer, transformedVector } from '../vectorLayers';

type Follower =
    | { kind: 'raster'; id: string; original: OffscreenCanvas; current: OffscreenCanvas }
    | { kind: 'vector'; layer: Layer };

/** A raster follower gets a new canvas, as history captures the "before" side from the old one. */
export class LinkedFollowers {
    private readonly followers: Follower[];

    private constructor(followers: Follower[]) {
        this.followers = followers;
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
                current.getContext('2d')?.drawImage(layer.canvas, 0, 0);
                followers.push({ kind: 'raster', id: layer.id, original: layer.canvas, current });
                designerStore.replaceLayerCanvas(layer.id, current);
            }
        }
        return followers.length > 0 ? new LinkedFollowers(followers) : null;
    }

    follow(matrix: Affine): void {
        const draw = affineDraw(matrix);
        for (const follower of this.followers) {
            if (follower.kind === 'vector') {
                designerStore.setLayerVector(
                    follower.layer.id,
                    transformedVector(follower.layer, matrix)
                );
                continue;
            }
            const ctx = follower.current.getContext('2d');
            if (!ctx) continue;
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
