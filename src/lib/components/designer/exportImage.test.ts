import { describe, it, expect, vi } from 'vitest';
import { MAX_IMAGE_SIDE, MAX_WEBP_SIDE } from '#lib/limits.js';
import type { PngBytes } from '#lib/types/designer.js';
import { exportPath, exportPng, exportQuality, exportSize } from './exportImage';

const PNG = { format: 'png', lossless: false, scale: 100 } as const;

describe('image export', () => {
    it('quality is sent to the backend only for lossy formats', () => {
        expect(exportQuality({ format: 'jpg', quality: 72.4, lossless: false, scale: 100 })).toBe(
            72
        );
        expect(exportQuality({ format: 'webp', quality: 80, lossless: true, scale: 100 })).toBe(
            null
        );
        expect(exportQuality({ format: 'png', quality: 80, lossless: false, scale: 100 })).toBe(
            null
        );
    });

    it('the scale is computed from the document size and never reduces a side to zero', () => {
        expect(exportSize(4000, 3000, { ...PNG, scale: 25 })).toEqual({ width: 1000, height: 750 });
        expect(exportSize(10, 10, { ...PNG, scale: 1 })).toEqual({ width: 1, height: 1 });
    });

    it('a scale beyond the side limit and a non-positive one are rejected', () => {
        expect(exportSize(MAX_IMAGE_SIDE, 10, { ...PNG, scale: 101 })).toBeNull();
        expect(exportSize(100, 100, { ...PNG, scale: 0 })).toBeNull();
    });

    it('lossy WebP stops one pixel short of the side limit of other formats', () => {
        const webp = { format: 'webp', scale: 100 } as const;

        expect(exportSize(MAX_IMAGE_SIDE, 8, PNG)).not.toBeNull();
        expect(exportSize(MAX_IMAGE_SIDE, 8, { ...webp, lossless: true })).not.toBeNull();
        expect(exportSize(MAX_IMAGE_SIDE, 8, { ...webp, lossless: false })).toBeNull();
        expect(exportSize(MAX_WEBP_SIDE, 8, { ...webp, lossless: false })).not.toBeNull();
    });

    it('the path is suggested next to the document with the format extension', () => {
        expect(exportPath('D:\\Фото\\кот.heic', 'webp')).toBe('D:\\Фото\\кот_export.webp');
        expect(exportPath('D:\\v1.2\\кадр', 'png')).toBe('D:\\v1.2\\кадр_export.png');
    });

    it('saving takes the measurement snapshot only of the same revision', async () => {
        const measured = new Uint8Array([1]) as unknown as PngBytes;
        const fresh = new Uint8Array([2]) as unknown as PngBytes;
        const composite = vi.fn(async () => fresh);
        const snapshot = { revision: 3, png: Promise.resolve(measured) };

        await expect(exportPng(snapshot, 3, composite)).resolves.toBe(measured);
        expect(composite).not.toHaveBeenCalled();
        await expect(exportPng(snapshot, 4, composite)).resolves.toBe(fresh);
        await expect(exportPng(null, 3, composite)).resolves.toBe(fresh);
        const failed = { revision: 3, png: Promise.reject(new Error('out of memory')) };
        await expect(exportPng(failed, 3, composite)).resolves.toBe(fresh);
    });
});
