import { convertFileSrc } from '@tauri-apps/api/core';

const ASSET_MARKER = 'asset:';

/**
 * A file the WebView can load itself is sent by the backend as an `asset:<path>` marker
 * instead of bytes; other sources pass through unchanged.
 */
export function assetSrc(data: string): string {
    return data.startsWith(ASSET_MARKER)
        ? convertFileSrc(data.slice(ASSET_MARKER.length), 'asset')
        : data;
}

/** Mutates `data` in place; the backend DTO is not shared yet. */
export function withAssetSrc<T extends { data: string }>(image: T): T {
    image.data = assetSrc(image.data);
    return image;
}
