import { describe, it, expect, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
    convertFileSrc: (path: string, protocol: string) => `${protocol}://${path}`
}));

import { assetSrc, withAssetSrc } from './asset';

describe('assetSrc', () => {
    it('turns the backend marker into an asset-protocol URL with the raw path', () => {
        expect(assetSrc('asset:C:\\Photos\\a.jpg')).toBe('asset://C:\\Photos\\a.jpg');
        expect(assetSrc('asset:\\\\server\\share\\a.jpg')).toBe('asset://\\\\server\\share\\a.jpg');
    });

    it('leaves data URLs and anything without a leading marker untouched', () => {
        expect(assetSrc('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
        expect(assetSrc('C:\\asset:x.jpg')).toBe('C:\\asset:x.jpg');
        expect(assetSrc('ASSET:C:\\a.jpg')).toBe('ASSET:C:\\a.jpg');
    });
});

describe('withAssetSrc', () => {
    it('rewrites data in place and keeps the rest of the DTO', () => {
        const image = { data: 'asset:C:\\a.jpg', width: 10 };

        expect(withAssetSrc(image)).toBe(image);
        expect(image).toEqual({ data: 'asset://C:\\a.jpg', width: 10 });
    });
});
