import { describe, it, expect } from 'vitest';
import { STYLE_LIMITS } from '../layerStyleFormat';
import { shadowBlurWindows } from './gpuStylePlanes';

describe('plane blur like shadowBlur', () => {
    it('the widest blur within the style limits does not reach a 255-pixel window', () => {
        const widest = shadowBlurWindows(STYLE_LIMITS.size.max + STYLE_LIMITS.soften.max);
        const spans = widest?.windows.map(([low, high]) => high - low + 1) ?? [];
        expect(spans).toHaveLength(3);
        expect(Math.max(...spans)).toBeLessThan(255);
    });

    it('an odd window is three equal passes, an even one is two opposing passes and one a pixel wider', () => {
        expect(shadowBlurWindows(5)).toEqual({
            windows: [
                [-2, 2],
                [-2, 2],
                [-2, 2]
            ],
            divisor: 125
        });
        expect(shadowBlurWindows(8)).toEqual({
            windows: [
                [-4, 3],
                [-3, 4],
                [-4, 4]
            ],
            divisor: 576
        });
    });

    it('a one-pixel window does not blur', () => {
        expect(shadowBlurWindows(0)).toBeNull();
        expect(shadowBlurWindows(1)).toBeNull();
    });
});
