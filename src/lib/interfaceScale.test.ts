import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { INTERFACE_SCALE_RANGE, clampScalePercent, interfaceZoom } from './interfaceScale';

// The Rust startup zoom must clamp to the same limits, or the UI rescales after launch.
const INTERFACE_ZOOM = resolve(process.cwd(), 'src-tauri/src/interface_zoom.rs');

function scales(interfaceScale: number, viewer: number) {
    return { interfaceScale, modeScale: { viewer, gallery: 100, designer: 100 } };
}

describe('interfaceZoom', () => {
    it('multiplies the global scale by the mode scale', () => {
        expect(interfaceZoom(scales(150, 120), 'viewer')).toBe(1.8);
        expect(interfaceZoom(scales(150, 120), 'gallery')).toBe(1.5);
    });

    it('keeps zoom within the same limits as the backend startup_zoom', () => {
        const source = readFileSync(INTERFACE_ZOOM, 'utf-8');
        const min = /^const MIN_ZOOM: f64 = ([\d.]+);$/m.exec(source);
        const max = /^const MAX_ZOOM: f64 = ([\d.]+);$/m.exec(source);

        expect(min, `MIN_ZOOM not found in ${INTERFACE_ZOOM}`).not.toBeNull();
        expect(max, `MAX_ZOOM not found in ${INTERFACE_ZOOM}`).not.toBeNull();
        expect(interfaceZoom(scales(10, 10), 'viewer')).toBe(Number(min?.[1]));
        expect(interfaceZoom(scales(1000, 1000), 'viewer')).toBe(Number(max?.[1]));
    });
});

describe('clampScalePercent', () => {
    it('rounds to the step and stays within the range', () => {
        expect(clampScalePercent(112, INTERFACE_SCALE_RANGE)).toBe(110);
        expect(clampScalePercent(10, INTERFACE_SCALE_RANGE)).toBe(75);
        expect(clampScalePercent(900, INTERFACE_SCALE_RANGE)).toBe(200);
        expect(clampScalePercent(Number.NaN, INTERFACE_SCALE_RANGE)).toBe(100);
    });
});
