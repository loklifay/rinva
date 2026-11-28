import { describe, it, expect } from 'vitest';
import type { SelectionData } from '#lib/types/designer.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { defaultFillOptions, fillLayerWithColor } from './fill';

installFakeCanvas();

describe('fill with "Dissolve"', () => {
    const SIDE = 64;

    function layer(): OffscreenCanvas {
        const canvas = new OffscreenCanvas(SIDE, SIDE);
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('fake canvas');
        ctx.fillStyle = '#0000ff';
        ctx.fillRect(0, 0, SIDE, SIDE / 2);
        return canvas;
    }

    function colors(canvas: OffscreenCanvas, y: number, height: number): Record<string, number> {
        const data = canvas.getContext('2d')?.getImageData(0, y, SIDE, height).data;
        const counts: Record<string, number> = {};
        if (!data) return counts;
        for (let i = 0; i < data.length; i += 4) {
            const color = data.subarray(i, i + 4).join(',');
            counts[color] = (counts[color] ?? 0) + 4 / data.length;
        }
        return counts;
    }

    const LEFT: SelectionData = {
        type: 'rectangle',
        bounds: { x: 0, y: 0, width: SIDE / 2, height: SIDE },
        feather: 0,
        antiAlias: false
    };

    it('fills about the opacity share of pixels with the opaque color', () => {
        const canvas = layer();
        const options = { ...defaultFillOptions(), blendMode: 'dissolve' as const, opacity: 30 };

        expect(fillLayerWithColor(canvas, null, '#ff0000', options)).toBe(true);

        const counts = colors(canvas, 0, SIDE);
        expect(Object.keys(counts).sort()).toEqual(['0,0,0,0', '0,0,255,255', '255,0,0,255']);
        expect(counts['255,0,0,255']).toBeCloseTo(0.3, 1);
    });

    it('stays within the selection and, with transparency preserved, leaves empty pixels alone', () => {
        const canvas = layer();
        const options = {
            ...defaultFillOptions(),
            blendMode: 'dissolve' as const,
            opacity: 50,
            preserveTransparency: true
        };

        fillLayerWithColor(canvas, LEFT, '#ff0000', options);

        const right = canvas.getContext('2d')?.getImageData(SIDE / 2, 0, SIDE / 2, SIDE / 2);
        expect(right?.data.every((value, index) => value === [0, 0, 255, 255][index % 4])).toBe(
            true
        );
        expect(Object.keys(colors(canvas, SIDE / 2, SIDE / 2))).toEqual(['0,0,0,0']);
        expect(colors(canvas, 0, SIDE / 2)['255,0,0,255']).toBeCloseTo(0.25, 1);
    });
});
