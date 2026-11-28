import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { angleFromLine, clampAngle, inscribedScale } from './straighten';

describe('inscribedScale', () => {
    it('without rotation the frame stays whole', () => {
        expect(inscribedScale(4000, 3000, 0)).toBe(1);
    });

    it('a square at 45° leaves a square of half the area', () => {
        expect(inscribedScale(100, 100, 45)).toBeCloseTo(Math.SQRT1_2, 12);
    });

    // A backend test builds the table with the same formula the backend uses to crop the result.
    it('matches the backend crop on a portrait, a panorama and extreme angles', () => {
        const raw = readFileSync(
            resolve(
                process.cwd(),
                'src-tauri/tests/snapshots/straighten__straighten_crop_table.snap'
            ),
            'utf-8'
        );
        const table = JSON.parse(
            raw
                .split(/^---\r?$/m)
                .slice(2)
                .join('---')
        ) as {
            cases: {
                width: number;
                height: number;
                angle: number;
                scale: number;
                outWidth: number;
                outHeight: number;
            }[];
        };
        expect(table.cases).toHaveLength(40);

        for (const { width, height, angle, scale, outWidth, outHeight } of table.cases) {
            const name = `${width}×${height} at ${angle}°`;
            const ours = inscribedScale(width, height, angle);
            expect(ours, name).toBeCloseTo(scale, 12);
            expect(Math.max(1, Math.floor(width * ours)), name).toBe(outWidth);
            expect(Math.max(1, Math.floor(height * ours)), name).toBe(outHeight);
        }
    });
});

describe('clampAngle', () => {
    it('rounds to a tenth of a degree and clamps to ±45°', () => {
        expect(clampAngle(3.14159)).toBe(3.1);
        expect(clampAngle(-50)).toBe(-45);
        expect(clampAngle(Number.NaN)).toBe(0);
    });
});

describe('angleFromLine', () => {
    // Screen y points down, so a line going right and down is a clockwise-tilted horizon.
    it('a tilted horizon is leveled by rotating the opposite way', () => {
        const tilt = Math.tan((5 * Math.PI) / 180) * 100;
        expect(angleFromLine(100, tilt, 0)).toBe(-5);
        expect(angleFromLine(-100, -tilt, 0)).toBe(-5);
    });

    it('a nearly vertical line is straightened to vertical', () => {
        const lean = Math.tan((3 * Math.PI) / 180) * 100;
        expect(angleFromLine(lean, -100, 0)).toBe(-3);
    });

    // The frame is already rotated by -3° on screen, so a visible 2° tilt is 5° in the frame:
    // the result is the full angle, not an increment.
    it('accounts for the rotation already on screen', () => {
        const tilt = Math.tan((2 * Math.PI) / 180) * 100;
        expect(angleFromLine(100, tilt, -3)).toBe(-5);
    });

    it('a short click does not count as a line', () => {
        expect(angleFromLine(3, 2, 0)).toBeNull();
    });
});
