export type OutputFormat = 'png' | 'jpg' | 'webp' | 'gif' | 'bmp' | 'ico' | 'tiff' | 'svg';

export const OUTPUT_FORMATS: {
    value: OutputFormat;
    label: string;
    supportsTransparency: boolean;
}[] = [
    { value: 'png', label: 'PNG', supportsTransparency: true },
    { value: 'jpg', label: 'JPG', supportsTransparency: false },
    { value: 'webp', label: 'WebP', supportsTransparency: true },
    { value: 'gif', label: 'GIF', supportsTransparency: true },
    { value: 'bmp', label: 'BMP', supportsTransparency: false },
    { value: 'ico', label: 'ICO', supportsTransparency: true },
    { value: 'tiff', label: 'TIFF', supportsTransparency: true },
    { value: 'svg', label: 'SVG', supportsTransparency: true }
];

const BATCH_FORMAT_VALUES: readonly OutputFormat[] = ['png', 'jpg', 'webp', 'gif', 'bmp', 'tiff'];

export const BATCH_OUTPUT_FORMATS = OUTPUT_FORMATS.filter((format) =>
    BATCH_FORMAT_VALUES.includes(format.value)
);

/** JPG and WebP quality limits. */
export const QUALITY_RANGE = { min: 1, max: 100 } as const;
export const PNG_COMPRESSION_RANGE = { min: 0, max: 9 } as const;

export interface CodecFields {
    jpegQuality: number;
    webpQuality: number;
    pngCompression: number;
}

/** Only the parameters the chosen format supports. */
export function codecOptions(
    format: OutputFormat,
    fields: CodecFields
): { quality?: number; pngCompression?: number } {
    return {
        quality:
            format === 'jpg'
                ? fields.jpegQuality
                : format === 'webp'
                  ? fields.webpQuality
                  : undefined,
        pngCompression: format === 'png' ? fields.pngCompression : undefined
    };
}

/** SVG output comes only from raster tracing; the backend has no vector encoder. */
export function isFormatAvailable(format: OutputFormat, sourceIsSvg: boolean): boolean {
    return !(sourceIsSvg && format === 'svg');
}

const ANIMATED_FORMATS: readonly string[] = ['gif', 'png', 'webp'];

function containerOf(sourceExtension: string): string {
    return sourceExtension === 'tif' ? 'tiff' : sourceExtension;
}

/**
 * Whether the backend writes every frame or page of a multi-frame source into `format`: its own
 * container, or another animated one.
 */
export function keepsEveryFrame(sourceExtension: string, format: OutputFormat): boolean {
    const container = containerOf(sourceExtension);
    return (
        container === format ||
        (ANIMATED_FORMATS.includes(container) && ANIMATED_FORMATS.includes(format))
    );
}

export interface FrameChoice {
    /** `locked` shows the option checked and disabled. */
    keepAllToggle: 'hidden' | 'optional' | 'locked';
    keepsAllFrames: boolean;
    showsFrameSelector: boolean;
}

/**
 * Frame controls for a source of `frameCount` frames. The source's own format always keeps every
 * frame: the default destination is the source itself, and a write over it drops no frames.
 */
export function frameChoice(
    sourceExtension: string,
    format: OutputFormat,
    frameCount: number,
    keepAllFrames: boolean
): FrameChoice {
    if (frameCount <= 1) {
        return { keepAllToggle: 'hidden', keepsAllFrames: false, showsFrameSelector: false };
    }
    if (!keepsEveryFrame(sourceExtension, format)) {
        return { keepAllToggle: 'hidden', keepsAllFrames: false, showsFrameSelector: true };
    }
    if (containerOf(sourceExtension) === format) {
        return { keepAllToggle: 'locked', keepsAllFrames: true, showsFrameSelector: false };
    }
    return {
        keepAllToggle: 'optional',
        keepsAllFrames: keepAllFrames,
        showsFrameSelector: !keepAllFrames
    };
}

export function initialFormat(
    lastFormat: string | null | undefined,
    sourceIsSvg: boolean
): OutputFormat {
    const available = OUTPUT_FORMATS.filter((format) =>
        isFormatAvailable(format.value, sourceIsSvg)
    );
    return (available.find((format) => format.value === lastFormat) ?? available[0]).value;
}
