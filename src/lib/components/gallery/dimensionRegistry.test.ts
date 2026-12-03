import { describe, it, expect } from 'vitest';
import { createDimensionRegistry } from './dimensionRegistry';

const PATH = 'C:\\test\\a.jpg';
const THUMB = { width: 256, height: 144 };
const SOURCE = { width: 1920, height: 1080 };

describe('createDimensionRegistry', () => {
    it('returns the thumbnail estimate while exact dimensions are missing', () => {
        const registry = createDimensionRegistry();

        registry.setProvisional(PATH, THUMB.width, THUMB.height);
        registry.flush();

        expect(registry.dimensions.get(PATH)).toEqual(THUMB);
        expect(registry.hasPrecise(PATH)).toBe(false);
    });

    it('replaces the estimate with exact dimensions', () => {
        const registry = createDimensionRegistry();

        registry.setProvisional(PATH, THUMB.width, THUMB.height);
        registry.flush();
        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);
        registry.flush();

        expect(registry.dimensions.get(PATH)).toEqual(SOURCE);
        expect(registry.hasPrecise(PATH)).toBe(true);
    });

    it('does not let a thumbnail override exact dimensions', () => {
        const registry = createDimensionRegistry();

        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);
        registry.flush();
        registry.setProvisional(PATH, THUMB.width, THUMB.height);
        registry.flush();

        expect(registry.dimensions.get(PATH)).toEqual(SOURCE);
    });

    it('gives the same result for any source order', () => {
        const preciseFirst = createDimensionRegistry();
        preciseFirst.setPrecise(PATH, SOURCE.width, SOURCE.height);
        preciseFirst.setProvisional(PATH, THUMB.width, THUMB.height);
        preciseFirst.flush();

        const provisionalFirst = createDimensionRegistry();
        provisionalFirst.setProvisional(PATH, THUMB.width, THUMB.height);
        provisionalFirst.flush();
        provisionalFirst.setPrecise(PATH, SOURCE.width, SOURCE.height);
        provisionalFirst.flush();

        expect(preciseFirst.dimensions.get(PATH)).toEqual(provisionalFirst.dimensions.get(PATH));
    });

    it('the first estimate is not overwritten by a second one', () => {
        const registry = createDimensionRegistry();

        registry.setProvisional(PATH, THUMB.width, THUMB.height);
        registry.flush();
        registry.setProvisional(PATH, 768, 432);

        expect(registry.pendingCount).toBe(0);
        expect(registry.dimensions.get(PATH)).toEqual(THUMB);
    });

    it('flush reports whether there was anything to transfer', () => {
        const registry = createDimensionRegistry();

        expect(registry.flush()).toBe(false);

        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);
        expect(registry.flush()).toBe(true);
        expect(registry.flush()).toBe(false);
    });

    it('reports the paths flushed since the previous take, and none known after clear', () => {
        const registry = createDimensionRegistry();
        const other = 'C:\\test\\b.jpg';

        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);
        registry.flush();
        registry.setProvisional(other, THUMB.width, THUMB.height);
        registry.flush();

        expect(registry.takeChanged()).toEqual(new Set([PATH, other]));
        expect(registry.takeChanged()).toEqual(new Set());

        registry.clear();
        expect(registry.takeChanged()).toBeNull();
        expect(registry.takeChanged()).toEqual(new Set());
    });

    // A small image's thumbnail is the image itself, so the estimate equals the header size.
    it('exact dimensions equal to the estimate only mark it as exact', () => {
        const registry = createDimensionRegistry();

        registry.setProvisional(PATH, SOURCE.width, SOURCE.height);
        registry.flush();
        const stored = registry.dimensions.get(PATH);

        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);

        expect(registry.pendingCount).toBe(0);
        expect(registry.hasPrecise(PATH)).toBe(true);
        expect(registry.dimensions.get(PATH)).toBe(stored);
    });

    it('repeated exact dimensions do not replace the entry', () => {
        const registry = createDimensionRegistry();

        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);
        registry.flush();
        const stored = registry.dimensions.get(PATH);

        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);
        expect(registry.pendingCount).toBe(0);
        registry.flush();

        expect(registry.dimensions.get(PATH)).toBe(stored);
    });

    // Writing a rating changes the file on disk but not its dimensions.
    it('a file re-read after an edit with the same dimensions does not replace the entry', () => {
        const registry = createDimensionRegistry();
        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);
        registry.flush();
        const stored = registry.dimensions.get(PATH);

        registry.invalidate(PATH);
        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);

        expect(registry.pendingCount).toBe(0);
        expect(registry.hasPrecise(PATH)).toBe(true);
        expect(registry.dimensions.get(PATH)).toBe(stored);
    });

    it('clear resets both the map and the exactness marks', () => {
        const registry = createDimensionRegistry();

        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);
        registry.flush();
        registry.clear();

        expect(registry.dimensions.size).toBe(0);
        expect(registry.hasPrecise(PATH)).toBe(false);

        registry.setProvisional(PATH, THUMB.width, THUMB.height);
        registry.flush();
        expect(registry.dimensions.get(PATH)).toEqual(THUMB);
    });

    // A portrait file is replaced by a landscape one under the same name.
    it('a changed file yields to the new dimensions', () => {
        const registry = createDimensionRegistry();
        registry.setPrecise(PATH, SOURCE.height, SOURCE.width);
        registry.flush();

        expect(registry.invalidate(PATH)).toBe(true);
        expect(registry.hasPrecise(PATH)).toBe(false);
        expect(registry.dimensions.get(PATH)).toEqual({
            width: SOURCE.height,
            height: SOURCE.width
        });

        registry.setProvisional(PATH, THUMB.width, THUMB.height);
        registry.flush();
        expect(registry.dimensions.get(PATH)).toEqual(THUMB);

        registry.setPrecise(PATH, SOURCE.width, SOURCE.height);
        registry.flush();
        expect(registry.dimensions.get(PATH)).toEqual(SOURCE);
    });

    it('a header read started before the file changed does not become exact', () => {
        const registry = createDimensionRegistry();
        registry.setPrecise(PATH, SOURCE.height, SOURCE.width);
        registry.flush();

        const since = registry.epoch;
        registry.invalidate(PATH);
        registry.setPrecise(PATH, SOURCE.height, SOURCE.width, since);

        expect(registry.hasPrecise(PATH)).toBe(false);
        expect(registry.pendingCount).toBe(0);
    });
});
