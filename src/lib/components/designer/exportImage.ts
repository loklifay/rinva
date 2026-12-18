import { MAX_IMAGE_SIDE, MAX_WEBP_SIDE } from '#lib/limits.js';
import type { PngBytes } from '#lib/types/designer.js';

/** Formats of the "Export As" dialog: only those the backend writes (it has no AVIF encoder). */
export const EXPORT_FORMATS = ['png', 'jpg', 'webp'] as const;

export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Longest output side the encoder accepts. A larger document is exported downscaled. */
export function exportMaxSide(options: Pick<ExportOptions, 'format' | 'lossless'>): number {
    return options.format === 'webp' && !options.lossless ? MAX_WEBP_SIDE : MAX_IMAGE_SIDE;
}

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

/** Output size in pixels, or `null` if the scale is out of range for the format. */
export function exportSize(
    width: number,
    height: number,
    options: Pick<ExportOptions, 'format' | 'lossless' | 'scale'>
): { width: number; height: number } | null {
    const { scale } = options;
    if (!Number.isFinite(scale) || scale <= 0) return null;
    const scaled = {
        width: Math.max(1, Math.round((width * scale) / 100)),
        height: Math.max(1, Math.round((height * scale) / 100))
    };
    return Math.max(scaled.width, scaled.height) > exportMaxSide(options) ? null : scaled;
}

/** Path suggested to the dialog: the document name with a suffix and the format extension. */
export function exportPath(base: string, format: ExportFormat): string {
    const stem = base.replace(/\.[^.\\/]+$/, '');
    return `${stem}_export.${format}`;
}
