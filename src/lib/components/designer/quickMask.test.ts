import { describe, it, expect } from 'vitest';
import { installFakeCanvas } from './history/fakeCanvas';
import { fillCoverage, paintQuickMaskFilm } from './quickMask';

installFakeCanvas();

describe('quick mask overlay', () => {
    it('lies where the selection is not complete and is denser the lower the coverage', () => {
        const surface = new OffscreenCanvas(3, 1).getContext('2d');
        const film = new OffscreenCanvas(3, 1).getContext('2d');
        if (!surface || !film) throw new Error('no context');
        const coverage = surface.createImageData(3, 1);
        coverage.data.set([255, 255, 255, 0, 255, 255, 255, 128, 255, 255, 255, 255]);
        surface.putImageData(coverage, 0, 0);

        paintQuickMaskFilm(film, surface.canvas, { x: 0, y: 0, width: 3, height: 1 });

        const alpha = Array.from(film.getImageData(0, 0, 3, 1).data.filter((_, i) => i % 4 === 3));
        expect(alpha[0]).toBeGreaterThan(alpha[1]);
        expect(alpha[1]).toBeGreaterThan(0);
        expect(alpha[2]).toBe(0);
        expect(Array.from(film.getImageData(0, 0, 1, 1).data.subarray(0, 3))).toEqual([255, 0, 0]);
    });

    it('the overlay is removed without a surface', () => {
        const film = new OffscreenCanvas(2, 1).getContext('2d');
        if (!film) throw new Error('no context');
        film.fillStyle = '#ff0000';
        film.fillRect(0, 0, 2, 1);

        paintQuickMaskFilm(film, null, { x: 0, y: 0, width: 2, height: 1 });

        expect(Array.from(film.getImageData(0, 0, 2, 1).data)).toEqual(new Array(8).fill(0));
    });
});

describe('quick mask fill', () => {
    /** Two open regions separated by a closed column. */
    const coverage = Uint8Array.from([255, 255, 0, 255, 250, 255, 0, 255]);

    it('a contiguous fill does not cross dissimilar coverage', () => {
        expect(Array.from(fillCoverage(coverage, 4, 2, 0, 0, 0, 10, true))).toEqual([
            0, 0, 0, 255, 0, 0, 0, 255
        ]);
    });

    it('a non-contiguous fill takes all similar coverage and the tolerance sets the similarity', () => {
        expect(Array.from(fillCoverage(coverage, 4, 2, 0, 0, 0, 0, false))).toEqual([
            0, 0, 0, 0, 250, 0, 0, 0
        ]);
    });

    it('the fill level is a share of coverage and a click outside the canvas changes nothing', () => {
        expect(fillCoverage(coverage, 4, 2, 2, 0, 0.5, 0, true)[2]).toBe(128);
        expect(Array.from(fillCoverage(coverage, 4, 2, -1, 0, 0, 0, true))).toEqual(
            Array.from(coverage)
        );
    });
});
