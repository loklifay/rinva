import type { Layer } from '#lib/types/designer.js';
import type { Correction } from './corrections';
import { compositeLayers, createCompositePool, type CompositePool } from './canvasCompositor';
import { createViewSource, drawView, type CompositeView } from './compositeView';

/**
 * Correction preview on a screen-resolution copy: while the dialog is open, the document is
 * composited only for the visible area at screen resolution. Layer copies are taken per session
 * and on each zoom or pan change. Full resolution is computed only on Apply.
 */

/** Substitutes one layer's pixels with a correction preview not yet written to it. */
export interface LayerOverride {
    layerId: string;
    /** Layer pixels in the copy; `original` is a copy of its real pixels. */
    pixels(view: CompositeView, original: OffscreenCanvas): CanvasImageSource;
    /** Previewed correction; a filter needs the copy padded by its window. */
    correction(): Correction | null;
}

export interface ScreenPreviewDeps {
    /** View for the current zoom and pan, padded for filter windows; `null` if off screen. */
    view(override: LayerOverride | null): CompositeView | null;
    /** Shows the preview canvas over the document, or removes it. */
    show(view: CompositeView | null): void;
    target(): CanvasRenderingContext2D | null;
}

interface Session {
    override: LayerOverride | null;
    /** Edited layer. Everything below is constant per session and composited once into the pool. */
    editing: string | null;
    view: CompositeView | null;
    pool: CompositePool;
    source: ReturnType<typeof createViewSource> | null;
}

function covers(outer: CompositeView, inner: CompositeView): boolean {
    return (
        outer.scale === inner.scale &&
        outer.x <= inner.x &&
        outer.y <= inner.y &&
        outer.x + outer.width >= inner.x + inner.width &&
        outer.y + outer.height >= inner.y + inner.height
    );
}

export function createScreenPreview(deps: ScreenPreviewDeps) {
    let session: Session | null = null;

    function rebuild(current: Session, view = deps.view(current.override)): void {
        current.view = view;
        current.source = null;
        if (view) {
            const override = current.override;
            const originals = new WeakMap<Layer, OffscreenCanvas>();
            current.source = createViewSource(view, (layer) => {
                if (!override || layer.id !== override.layerId || !layer.canvas) return undefined;
                let original = originals.get(layer);
                if (!original) {
                    original = drawView(view, layer.canvas);
                    originals.set(layer, original);
                }
                return override.pixels(view, original);
            });
        }
        deps.show(view);
    }

    return {
        active(): boolean {
            return session !== null;
        },

        begin(override: LayerOverride | null = null, editing: string | null = null): void {
            session = {
                override,
                editing: override?.layerId ?? editing,
                view: null,
                pool: createCompositePool(),
                source: null
            };
            rebuild(session);
        },

        /** Zoom or pan changed, so existing copies cover the wrong area. */
        refresh(): void {
            if (session) rebuild(session);
        },

        /**
         * Composites the copy, rechecking its padding as the filter radius changes. Returns
         * `false` if the copy was retaken: the canvas resizes after layout and erases this frame.
         */
        render(): boolean {
            if (!session) return true;
            const wanted = deps.view(session.override);
            const stale = wanted
                ? !session.view || !covers(session.view, wanted)
                : session.view !== null;
            if (stale) {
                rebuild(session, wanted);
                return false;
            }
            const target = deps.target();
            if (!session.view || !session.source || !target) return true;
            const { outWidth, outHeight } = session.view;
            compositeLayers(target, outWidth, outHeight, {
                source: session.source,
                pool: session.pool,
                editing: session.editing ?? undefined
            });
            return true;
        },

        end(): void {
            session = null;
            deps.show(null);
        }
    };
}

export type ScreenPreview = ReturnType<typeof createScreenPreview>;
