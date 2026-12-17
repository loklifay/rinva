import { designerStore } from '#lib/stores/designer.svelte.js';
import type { Layer, SmartLink, SmartObjectData } from '#lib/types/designer.js';
import type { HistoryPush } from './layerOps.svelte';
import { pathKey } from '#lib/paths.js';
import { markLink } from './linkStatus.svelte';
import { decodeFileImage } from './placeFile';
import { sourceCanvas, withSmartSource } from './smartObjects';

/**
 * Linked smart objects: the source is re-read from a file on disk (`SmartObjectData.link`).
 * The last content read is shown while the file is unavailable and is saved in the project.
 * A re-read is a history step, since history holds the whole object.
 */

export function layerLink(layer: Layer | null | undefined): SmartLink | null {
    return (layer?.kind === 'smart' && layer.smart?.link) || null;
}

/** Paths the link searches for its file, in order of preference. */
export function linkCandidates(link: SmartLink): string[] {
    return link.candidates ?? [link.path];
}

export function linkedPaths(layers: readonly Layer[]): string[] {
    const paths = new Map<string, string>();
    for (const layer of layers) {
        const link = layerLink(layer);
        for (const path of link ? linkCandidates(link) : []) paths.set(pathKey(path), path);
    }
    return [...paths.values()];
}

/**
 * Image at its own resolution, or `null`. Also records file availability for the layers panel.
 * A size `admit` refuses counts as unavailable.
 */
export async function readLinkedFile(
    path: string,
    admit?: (width: number, height: number) => boolean
): Promise<OffscreenCanvas | null> {
    try {
        const image = await decodeFileImage(path, admit);
        const source = sourceCanvas(image, image.naturalWidth, image.naturalHeight);
        markLink(path, true);
        return source;
    } catch {
        markLink(path, false);
        return null;
    }
}

export function linkedSmart(
    smart: SmartObjectData,
    source: OffscreenCanvas,
    path: string
): SmartObjectData {
    return { ...withSmartSource(smart, source), link: { path } };
}

/**
 * Re-reads `paths` into all linked layers as one history step; a link with several candidates
 * takes the first readable one. Returns whether any layer was updated.
 */
export async function updateLinkedLayers(
    paths: readonly string[],
    history: HistoryPush
): Promise<boolean> {
    const wanted = new Set(paths.map(pathKey));
    const touches = (link: SmartLink) =>
        linkCandidates(link).some((path) => wanted.has(pathKey(path)));
    const sources = new Map<string, OffscreenCanvas | null>();
    for (const layer of designerStore.state.layers) {
        const link = layerLink(layer);
        if (!link || !touches(link)) continue;
        for (const path of linkCandidates(link)) {
            if (!sources.has(pathKey(path))) {
                sources.set(pathKey(path), await readLinkedFile(path));
            }
        }
    }

    let updated = false;
    for (const layer of designerStore.state.layers) {
        const link = layerLink(layer);
        if (!link || !layer.smart || !touches(link)) continue;
        const candidates = linkCandidates(link);
        if (!candidates.every((path) => sources.has(pathKey(path)))) continue;
        const path = candidates.find((candidate) => sources.get(pathKey(candidate)));
        const source = path && sources.get(pathKey(path));
        if (!path || !source) continue;
        designerStore.setLayerSmart(layer.id, linkedSmart(layer.smart, source, path));
        updated = true;
    }
    if (updated) history('smartLinkUpdate', { layerIds: [] });
    return updated;
}

/**
 * Links the layer to another file. Returns whether the file was read.
 */
export async function relinkLayer(
    layerId: string,
    path: string,
    history: HistoryPush
): Promise<boolean> {
    const source = await readLinkedFile(path);
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    if (!source || layer?.kind !== 'smart' || !layer.smart) return false;
    designerStore.setLayerSmart(layerId, linkedSmart(layer.smart, source, path));
    history('smartLinkReplace', { layerIds: [] });
    return true;
}

/** Breaks the link; the last content read stays as the object. */
export function embedLinkedLayer(layerId: string, history: HistoryPush): void {
    const layer = designerStore.state.layers.find((item) => item.id === layerId);
    if (!layerLink(layer) || !layer?.smart) return;
    designerStore.setLayerSmart(layerId, { ...layer.smart, link: null });
    history('smartLinkEmbed', { layerIds: [] });
}

function segments(path: string): string[] {
    return path.split(/[\\/]+/).filter((part) => part.length > 0);
}

function folderOf(path: string): string[] {
    return segments(path).slice(0, -1);
}

function isUnc(path: string): boolean {
    return /^[\\/]{2}/.test(path);
}

/**
 * Path relative to the project folder, so the link survives moving both together. `null` if there
 * is no common root (another drive or network share); a network root is server plus share.
 */
export function relativeLinkPath(projectPath: string, filePath: string): string | null {
    if (isUnc(projectPath) !== isUnc(filePath)) return null;
    const root = isUnc(projectPath) ? 2 : 1;
    const from = folderOf(projectPath);
    const to = segments(filePath);
    let common = 0;
    while (
        common < from.length &&
        common < to.length - 1 &&
        pathKey(from[common]) === pathKey(to[common])
    ) {
        common += 1;
    }
    if (common < root) return null;
    return [...from.slice(common).map(() => '..'), ...to.slice(common)].join('\\');
}

/** Inverse of [`relativeLinkPath`]. */
export function resolveLinkPath(projectPath: string, relative: string): string {
    const parts = folderOf(projectPath);
    for (const part of segments(relative)) {
        if (part === '..') parts.pop();
        else if (part !== '.') parts.push(part);
    }
    return (isUnc(projectPath) ? '\\\\' : '') + parts.join('\\');
}
