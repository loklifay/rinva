import type { ZoomOnNavigate } from '#lib/types/index.js';
import { actualZoom } from '../gallery/duplicatesViewer';
import type { Size } from './fit';

/** Viewer zoom and pan; pan is in screen points, as in `imageStore`. */
export interface ScreenView {
    zoom: number;
    panX: number;
    panY: number;
}

const FITTED: ScreenView = { zoom: 1, panX: 0, panY: 0 };

/**
 * View of the next frame after navigating. With the keep policy, pan carries over as a fraction
 * of the fitted size, since frames in a series can differ in resolution.
 */
export function viewAfterNavigation(
    policy: ZoomOnNavigate,
    previous: { view: ScreenView; displayed: Size },
    next: { image: Size; displayed: Size }
): ScreenView {
    switch (policy) {
        case 'fit':
            return FITTED;
        case 'actual':
            return { zoom: actualZoom(next.image, next.displayed), panX: 0, panY: 0 };
        case 'keep': {
            const { view, displayed } = previous;
            if (displayed.width <= 0 || displayed.height <= 0) return FITTED;
            return {
                zoom: view.zoom,
                panX: (view.panX / displayed.width) * next.displayed.width,
                panY: (view.panY / displayed.height) * next.displayed.height
            };
        }
    }
}
