import type { PngBytes } from '#lib/types/designer.js';
import { context2d } from './canvas2d';

/** PNG encoding of canvases, header size reading and decoding with explicit bitmap ownership. */

/** `convertToBlob` copies pixels at call time, keeping the `collectProject` snapshot coherent. */
export async function encodePng(canvas: OffscreenCanvas): Promise<PngBytes> {
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return new Uint8Array(await blob.arrayBuffer());
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** Signature, first chunk length and type, width and height. */
const HEADER_BYTES = 24;
const IHDR = [0x49, 0x48, 0x44, 0x52];

/** Size from the header without decoding, as a small file can declare hundreds of megapixels. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
    if (bytes.length < HEADER_BYTES) return null;
    if (SIGNATURE.some((value, index) => bytes[index] !== value)) return null;
    if (IHDR.some((value, index) => bytes[12 + index] !== value)) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    if (width === 0 || height === 0) return null;
    return { width, height };
}

/** Decodes for the synchronous `use`, then closes the bitmap; only `close()` frees its pixels. */
export async function withPngBitmap<T>(
    bytes: PngBytes,
    use: (bitmap: ImageBitmap) => T
): Promise<T> {
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    try {
        return use(bitmap);
    } finally {
        bitmap.close();
    }
}

export function pngToCanvas(bytes: PngBytes): Promise<OffscreenCanvas> {
    return withPngBitmap(bytes, (bitmap) => {
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        context2d(canvas).drawImage(bitmap, 0, 0);
        return canvas;
    });
}
