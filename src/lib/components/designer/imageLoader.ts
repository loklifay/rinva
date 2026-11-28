import { transformImage } from '#lib/services/tauri/index.js';

export async function convertToBase64(url: string, imagePath: string): Promise<string> {
    if (url.startsWith('data:')) {
        return url;
    }

    try {
        const response = await fetch(url);
        const blob = await response.blob();
        return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result as string);
            reader.onerror = reject;
            reader.readAsDataURL(blob);
        });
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
