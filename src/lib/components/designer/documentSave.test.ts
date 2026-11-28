import { describe, it, expect } from 'vitest';
import { documentSavePayload } from './documentSave';

describe('writing a document as an image', () => {
    it('"Save" carries over the metadata of the document file with all coordinates', () => {
        expect(
            documentSavePayload('D:\\Photos\\cat.jpg', 'D:\\Photos\\cat.jpg', { kind: 'save' })
        ).toEqual({
            path: 'D:\\Photos\\cat.jpg',
            format: null,
            quality: null,
            metadataFrom: 'D:\\Photos\\cat.jpg'
        });
    });

    it('"Save as" takes metadata from the document file, not from the new name', () => {
        expect(
            documentSavePayload('D:\\Photos\\cat.jpg', 'D:\\Photos\\cat_edited.png', {
                kind: 'save'
            }).metadataFrom
        ).toBe('D:\\Photos\\cat.jpg');
    });

    it('export strips coordinates and place names until the settings allow keeping them', () => {
        const removed = documentSavePayload(
            'D:\\Photos\\cat.jpg',
            'D:\\cat_export.jpg',
            { kind: 'export', keepGps: false, keepPlaceNames: false },
            90
        );
        expect(removed).toEqual({
            path: 'D:\\cat_export.jpg',
            format: null,
            quality: 90,
            metadataFrom: 'D:\\Photos\\cat.jpg',
            stripGps: true,
            stripPlaceNames: true
        });

        const kept = documentSavePayload(
            'D:\\Photos\\cat.jpg',
            'D:\\cat_export.jpg',
            { kind: 'export', keepGps: true, keepPlaceNames: true },
            90
        );
        expect(kept.stripGps).toBeUndefined();
        expect(kept.stripPlaceNames).toBeUndefined();
    });

    it('coordinates and place names are each controlled by their own setting', () => {
        const write = { kind: 'export', keepGps: true, keepPlaceNames: false } as const;
        const payload = documentSavePayload('D:\\Photos\\cat.jpg', 'D:\\cat_export.jpg', write);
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
