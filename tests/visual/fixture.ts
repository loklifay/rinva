export const FIXTURE_WIDTH = 960;
export const FIXTURE_HEIGHT = 600;

/**
 * Pixels are computed rather than drawn on a canvas, whose antialiasing depends on the browser
 * build. A smooth background exposes blur at zoom; hard edges and a checkerboard expose
 * stair-stepping and half-pixel offsets.
 */
export function fixtureDataUrl(): string {
    const width = FIXTURE_WIDTH;
    const height = FIXTURE_HEIGHT;
    const data = new Uint8ClampedArray(width * height * 4);

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            let r = Math.round(40 + (x / width) * 180);
            let g = Math.round(60 + (y / height) * 140);
            let b = Math.round(170 - (x / width) * 90);

            const dx = x - 300;
            const dy = y - 300;
            if (dx * dx + dy * dy < 150 * 150) {
                r = 230;
                g = 190;
                b = 60;
            }
            if (x >= 560 && x < 840 && y >= 120 && y < 300) {
                r = 245;
                g = 245;
                b = 240;
            }
            if (x >= 600 && x < 680 && y >= 380 && y < 460 && ((x >> 2) + (y >> 2)) % 2 === 0) {
                r = 20;
                g = 20;
                b = 24;
            }
            if (y >= 500 && y < 540 && ((x + y) >> 4) % 2 === 0) {
                r = 180;
                g = 40;
                b = 60;
            }

            const offset = (y * width + x) * 4;
            data[offset] = r;
            data[offset + 1] = g;
            data[offset + 2] = b;
            data[offset + 3] = 255;
        }
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('2d context is unavailable');
    context.putImageData(new ImageData(data, width, height), 0, 0);
    return canvas.toDataURL('image/png');
}
