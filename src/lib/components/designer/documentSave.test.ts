import { describe, it, expect, vi } from 'vitest';
import type { SavePayload } from '#lib/services/tauri/index.js';
import { documentSavePayload, writeDocumentImage } from './documentSave';

const SOURCE = { path: 'D:\\Photos\\cat.jpg', revision: '1.2.3.4' };

describe('writing a document as an image', () => {
    it('"Save" carries over the metadata of the document file with all coordinates', () => {
        expect(documentSavePayload(SOURCE, 'D:\\Photos\\cat.jpg', { kind: 'save' })).toEqual({
            path: 'D:\\Photos\\cat.jpg',
            format: null,
            quality: null,
            metadataFrom: 'D:\\Photos\\cat.jpg',
            metadataRevision: '1.2.3.4'
        });
    });

    it('"Save as" takes metadata from the document file, not from the new name', () => {
        expect(
            documentSavePayload(SOURCE, 'D:\\Photos\\cat_edited.png', { kind: 'save' }).metadataFrom
        ).toBe('D:\\Photos\\cat.jpg');
    });

    it('export strips coordinates and place names until the settings allow keeping them', () => {
        const removed = documentSavePayload(
            SOURCE,
            'D:\\cat_export.jpg',
            { kind: 'export', keepGps: false, keepPlaceNames: false },
            90
        );
        expect(removed).toEqual({
            path: 'D:\\cat_export.jpg',
            format: null,
            quality: 90,
            metadataFrom: 'D:\\Photos\\cat.jpg',
            metadataRevision: '1.2.3.4',
            stripGps: true,
            stripPlaceNames: true
        });

        const kept = documentSavePayload(
            SOURCE,
            'D:\\cat_export.jpg',
            { kind: 'export', keepGps: true, keepPlaceNames: true },
            90
        );
        expect(kept.stripGps).toBeUndefined();
        expect(kept.stripPlaceNames).toBeUndefined();
    });

    it('coordinates and place names are each controlled by their own setting', () => {
        const write = { kind: 'export', keepGps: true, keepPlaceNames: false } as const;
        const payload = documentSavePayload(SOURCE, 'D:\\cat_export.jpg', write);
        expect(payload.stripGps).toBeUndefined();
        expect(payload.stripPlaceNames).toBe(true);
    });

    it('a document without a file is written without metadata', () => {
        expect(
            documentSavePayload(null, 'D:\\new.png', {
                kind: 'export',
                keepGps: false,
                keepPlaceNames: false
            })
        ).toEqual({ path: 'D:\\new.png', format: null, quality: null });
    });
});

describe('metadata of a document whose file was replaced', () => {
    const PAYLOAD: SavePayload = {
        ...documentSavePayload(SOURCE, 'D:\\copy.jpg', { kind: 'save' }),
        existing: 'refuse'
    };

    it('is left out, and the caller is told', async () => {
        const write = vi
            .fn<(payload: SavePayload) => Promise<string>>()
            .mockRejectedValueOnce({ code: 'file.outdated', params: {}, detail: '' })
            .mockResolvedValueOnce('5.6.7.8');

        await expect(writeDocumentImage(PAYLOAD, write)).resolves.toEqual({
            file: '5.6.7.8',
            metadataLost: true
        });

        expect(write.mock.lastCall?.[0]).toEqual({
            path: 'D:\\copy.jpg',
            format: null,
            quality: null,
            existing: 'refuse'
        });
    });

    it('does not hide other failures', async () => {
        const failure = { code: 'file.exists', params: {}, detail: '' };
        const write = vi.fn(() => Promise.reject(failure));

        await expect(writeDocumentImage(PAYLOAD, write)).rejects.toBe(failure);
        expect(write).toHaveBeenCalledTimes(1);
    });
});
