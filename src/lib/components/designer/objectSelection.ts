import { isLocalProcessingAvailable } from '#lib/services/tauri/index.js';
import type { PixelRect, Point, SelectionMask } from '#lib/types/designer.js';
import type { BackgroundRemovalSettings } from '#lib/types/settings.js';
import type { PixelBuffer } from './quadWarp';
import { INSIDE_THRESHOLD, createMask } from './selection';

/**
 * Object selection on top of the background-removal model, which accepts no prompts, so the frame
 * is the prompt: for a box the model sees only its region plus a margin; for a point it sees the
 * whole document and the connected mask area under the point is kept.
 */

/** What the user pointed at; `null` means the whole document (main object). */
export type ObjectPrompt =
    { kind: 'box'; rect: PixelRect } | { kind: 'point'; point: Point } | null;

export type ObjectSelectionStatus = 'ready' | 'noPlugin' | 'noModel';

/** Fraction of the box side shown around it; a tight box reads as background. */
const BOX_MARGIN = 0.15;

/** Minimum margin in pixels; a fraction of a small box is only a few pixels. */
const MIN_BOX_MARGIN = 16;

/** Coverage below this is model noise, not a soft edge. */
const EDGE_THRESHOLD = 8;

let pluginCheck: Promise<boolean> | null = null;

/** Whether the ONNX plugin is loaded; checked once per launch because plugins load at startup. */
export function pluginAvailable(): Promise<boolean> {
    pluginCheck ??= isLocalProcessingAvailable().catch(() => false);
    return pluginCheck;
}

export function objectSelectionStatus(
    plugin: boolean,
    settings: BackgroundRemovalSettings
): ObjectSelectionStatus {
    if (!plugin) return 'noPlugin';
    const model = settings.localModel;
    const present =
        model === 'custom'
            ? Boolean(settings.customModelPath)
            : settings.downloadedModels.includes(model);
    return present ? 'ready' : 'noModel';
}

export function promptRegion(prompt: ObjectPrompt, width: number, height: number): PixelRect {
    if (prompt?.kind !== 'box') return { x: 0, y: 0, width, height };
    const { rect } = prompt;
    const margin = Math.max(MIN_BOX_MARGIN, Math.max(rect.width, rect.height) * BOX_MARGIN);
    const left = Math.max(0, Math.floor(rect.x - margin));
    const top = Math.max(0, Math.floor(rect.y - margin));
    const right = Math.min(width, Math.ceil(rect.x + rect.width + margin));
    const bottom = Math.min(height, Math.ceil(rect.y + rect.height + margin));
    return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/**
 * Document coverage mask from the model's region-sized alpha; a box clips everything outside it.
 * Returns `null` on a wrong-sized response or when no object is under the prompt.
 */
export function maskFromModelAlpha(
    response: PixelBuffer,
    region: PixelRect,
    prompt: ObjectPrompt,
    width: number,
    height: number
): SelectionMask | null {
    if (response.width !== region.width || response.height !== region.height) return null;

    const mask = createMask(width, height);
    const clip =
        prompt?.kind === 'box'
            ? {
                  left: Math.max(0, Math.floor(prompt.rect.x)),
                  top: Math.max(0, Math.floor(prompt.rect.y)),
                  right: Math.min(width, Math.ceil(prompt.rect.x + prompt.rect.width)),
                  bottom: Math.min(height, Math.ceil(prompt.rect.y + prompt.rect.height))
              }
            : { left: 0, top: 0, right: width, bottom: height };

    for (let row = 0; row < region.height; row++) {
        const y = region.y + row;
        if (y < clip.top || y >= clip.bottom) continue;
        for (let column = 0; column < region.width; column++) {
            const x = region.x + column;
            if (x < clip.left || x >= clip.right) continue;
            mask.data[y * width + x] = response.data[(row * region.width + column) * 4 + 3];
        }
    }

    if (prompt?.kind === 'point') return keepComponent(mask, prompt.point);
    return mask.data.some((value) => value >= INSIDE_THRESHOLD) ? mask : null;
}

/** Connected mask area under the point with its soft edge, which cannot reach a neighbor's core. */
function keepComponent(mask: SelectionMask, point: Point): SelectionMask | null {
    const { width, height, data } = mask;
    const seedX = Math.floor(point.x);
    const seedY = Math.floor(point.y);
    if (seedX < 0 || seedY < 0 || seedX >= width || seedY >= height) return null;
    if (data[seedY * width + seedX] < INSIDE_THRESHOLD) return null;

    const kept = new Uint8Array(data.length);
    const core: number[] = [seedY * width + seedX];
    kept[core[0]] = 1;
    const edge: number[] = [];

    const visit = (index: number) => {
        if (kept[index]) return;
        const value = data[index];
        if (value >= INSIDE_THRESHOLD) {
            kept[index] = 1;
            core.push(index);
        } else if (value >= EDGE_THRESHOLD) {
            kept[index] = 2;
            edge.push(index);
        }
    };
    const neighbours = (index: number, each: (next: number) => void) => {
        const x = index % width;
        if (x > 0) each(index - 1);
        if (x < width - 1) each(index + 1);
        if (index >= width) each(index - width);
        if (index < data.length - width) each(index + width);
    };

    while (core.length > 0) {
        const index = core.pop();
        if (index !== undefined) neighbours(index, visit);
    }
    while (edge.length > 0) {
        const index = edge.pop();
        if (index === undefined) continue;
        neighbours(index, (next) => {
            if (kept[next] || data[next] >= INSIDE_THRESHOLD || data[next] < EDGE_THRESHOLD) return;
            kept[next] = 2;
            edge.push(next);
        });
    }

    const result = createMask(width, height);
    for (let i = 0; i < data.length; i++) if (kept[i]) result.data[i] = data[i];
    return result;
}
