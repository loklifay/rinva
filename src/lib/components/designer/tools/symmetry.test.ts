import { describe, it, expect } from 'vitest';
import { reflectAngle, reflectPoint, reflections } from './symmetry';

describe('stroke symmetry', () => {
    it('each mode produces its own copies, and the first one is the stroke itself', () => {
        expect(reflections('off')).toHaveLength(1);
        expect(reflections('vertical')).toHaveLength(2);
        expect(reflections('horizontal')).toHaveLength(2);
        expect(reflections('both')).toHaveLength(4);
        expect(reflections('both')[0]).toEqual({ flipX: false, flipY: false });
    });

    it('the axes pass through the canvas center', () => {
        const [, across] = reflections('vertical');

        expect(reflectPoint({ x: 40, y: 30 }, across, 300, 200)).toEqual({ x: 260, y: 30 });
        expect(reflectPoint({ x: 150, y: 30 }, across, 300, 200)).toEqual({ x: 150, y: 30 });
    });

    /// A squashed brush at 30° mirrored on one axis points at −30°; mirroring on both axes is a
    /// 180° turn, which an ellipse does not show.
    it('the dab is rotated as a mirror image', () => {
        const [, vertical, horizontal, both] = reflections('both');

        expect(reflectAngle(30, vertical)).toBe(-30);
        expect(reflectAngle(30, horizontal)).toBe(-30);
        expect(reflectAngle(30, both)).toBe(30);
    });
});
