import { describe, it, expect } from 'vitest';
import { installFakeCanvas } from '../history/fakeCanvas';
import { LazyPixels } from './lazyPixels';
import { healStroke } from './strokeHeal';

// A long stroke is solved in tiles and a tile seam runs through the patch; an error passing the
// solved edge to the neighbor shows as a straight stripe across the stroke at the seam.

installFakeCanvas();

const WIDTH = 96;
const HEIGHT = 48;

type Surface = OffscreenCanvasRenderingContext2D;

/** Harmonic lighting, which the membrane restores exactly from the edge. */
function light(x: number, y: number): number {
    return 128 + 0.08 * (x - 48) * (y - 24);
}

function surface(): Surface {
    const ctx = new OffscreenCanvas(WIDTH, HEIGHT).getContext('2d');
    if (!ctx) throw new Error('fake canvas');
    return ctx;
}

/** Lit layer and an overlay with a flat gray stripe across it. */
function scene(): { layer: Surface; overlay: Surface } {
    const layer = surface();
    const image = layer.createImageData(WIDTH, HEIGHT);
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            const value = light(x, y);
            image.data.set([value, value, value, 255], (y * WIDTH + x) * 4);
        }
    }
    layer.putImageData(image, 0, 0);

    const overlay = surface();
    overlay.fillStyle = '#808080';
    overlay.fillRect(8, 16, 80, 16);
    return { layer, overlay };
}

function worstError(overlay: Surface): number {
    const data = overlay.getImageData(0, 0, WIDTH, HEIGHT).data;
    let worst = 0;
    for (let y = 0; y < HEIGHT; y++) {
        for (let x = 0; x < WIDTH; x++) {
            const o = (y * WIDTH + x) * 4;
            if (data[o + 3] === 0) continue;
            worst = Math.max(worst, Math.abs(data[o] - light(x, y)));
        }
    }
    return worst;
}

describe('stroke blending by tiles', () => {
    it('the piecewise solution matches the lighting with no bands at the seams', () => {
        for (const tile of [1024, 16]) {
            const { layer, overlay } = scene();
            const pixels = {
                layer: new LazyPixels(layer, WIDTH, HEIGHT),
                source: LazyPixels.blank(layer, WIDTH, HEIGHT)
            };

            healStroke(
                overlay as unknown as CanvasRenderingContext2D,
                pixels,
                { x: 7, y: 15, width: 82, height: 18 },
                tile
            );

            expect(worstError(overlay), `tile ${tile}`).toBeLessThanOrEqual(2);
        }
    });
});
