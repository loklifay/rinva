import { MAX_IMAGE_SIDE } from '#lib/limits.js';
import type { PngBytes } from '#lib/types/designer.js';

/** Formats of the "Export As" dialog: only those the backend writes (it has no AVIF encoder). */
export const EXPORT_FORMATS = ['png', 'jpg', 'webp'] as const;

export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Longest output side, the backend encoder's limit; a larger document is exported downscaled. */
export const EXPORT_MAX_SIDE = MAX_IMAGE_SIDE;

export interface ExportOptions {
    format: ExportFormat;
    /** 1–100; unused for PNG. */
    quality: number;
    /** WebP lossless; quality is then unused. */
    lossless: boolean;
    /** Scale in percent. */
    scale: number;
}

/** Composite of document revision `revision`, taken by the export dialog for size probing. */
export interface CompositeSnapshot {
    revision: number;
    png: Promise<PngBytes>;
}

/**
 * PNG for the export: the probe snapshot if the document is unchanged, else a fresh composite.
 * The revision is checked at write time, since the document may change during the path dialog.
 */
export function exportPng(
    snapshot: CompositeSnapshot | null,
    revision: number,
    composite: () => Promise<PngBytes>
): Promise<PngBytes> {
    if (snapshot?.revision !== revision) return composite();
    return snapshot.png.catch(composite);
}

export function defaultExportOptions(): ExportOptions {
    return { format: 'jpg', quality: 90, lossless: false, scale: 100 };
}

export function usesQuality(options: Pick<ExportOptions, 'format' | 'lossless'>): boolean {
    return options.format === 'jpg' || (options.format === 'webp' && !options.lossless);
}

/** Quality for the backend: `null` means lossless for WebP, and PNG has no quality. */
export function exportQuality(options: ExportOptions): number | null {
    return usesQuality(options) ? Math.round(Math.min(100, Math.max(1, options.quality))) : null;
}

/** Output size in pixels, or `null` if the scale is out of range. */
export function scaledSize(
    width: number,
    height: number,
    percent: number
): { width: number; height: number } | null {
    if (!Number.isFinite(percent) || percent <= 0) return null;
    const scaled = {
        width: Math.max(1, Math.round((width * percent) / 100)),
        height: Math.max(1, Math.round((height * percent) / 100))
    };
    return scaled.width > EXPORT_MAX_SIDE || scaled.height > EXPORT_MAX_SIDE ? null : scaled;
}

/** Path suggested to the dialog: the document name with a suffix and the format extension. */
export function exportPath(base: string, format: ExportFormat): string {
    const stem = base.replace(/\.[^.\\/]+$/, '');
    return `${stem}_export.${format}`;
}
