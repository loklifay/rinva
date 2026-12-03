import { transformImage } from '#lib/services/tauri/index.js';

/**
 * Same-origin URL for the image, since an asset URL would taint the canvas. The result belongs
 * to the caller, who frees it with {@link releaseImageUrl}.
 */
export async function sameOriginImageUrl(url: string, imagePath: string): Promise<string> {
    if (url.startsWith('data:')) {
        return url;
    }

    try {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return URL.createObjectURL(await response.blob());
    } catch (e) {
        console.error('Failed to load image via fetch:', e);
    }

    try {
        const result = await transformImage(imagePath, 0, false, false, false);
        return result.data;
    } catch (error) {
        console.error('Failed to load image for editor:', error);
        throw error;
    }
}

/** Frees a URL from {@link sameOriginImageUrl}. Data URLs need no release. */
export function releaseImageUrl(url: string | null): void {
    if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
}

export function fitZoomToContainer(
    containerRef: HTMLElement,
    imgWidth: number,
    imgHeight: number
): number {
    const rect = containerRef.getBoundingClientRect();
    const padding = 40;
    const availW = rect.width - padding * 2;
    const availH = rect.height - padding * 2;
    if (availW <= 0 || availH <= 0) return 1;

    return Math.min(availW / imgWidth, availH / imgHeight, 1);
}

export function loadImageElement(
    src: string,
    onLoad: (img: HTMLImageElement) => void,
    onError: () => void
): void {
    const img = new Image();
    img.crossOrigin = 'anonymous';

    img.onload = () => onLoad(img);
    img.onerror = () => {
        const imgRetry = new Image();
        imgRetry.onload = () => onLoad(imgRetry);
        imgRetry.onerror = onError;
        imgRetry.src = src;
    };

    img.src = src;
}
