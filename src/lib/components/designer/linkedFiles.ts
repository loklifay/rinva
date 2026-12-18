import { designerStore } from '#lib/stores/designer.svelte.js';
import type { Layer, SmartLink, SmartObjectData } from '#lib/types/designer.js';
import { sourceBudget, type Admission } from './documentBudget';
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
async function readLinkedFile(path: string, admit: Admission): Promise<OffscreenCanvas | null> {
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

/** Files already read in one pass over the links, keyed by path. */
export type LinkedReads = Map<string, Promise<OffscreenCanvas | null>>;

/**
 * The candidates after the first readable one are not touched: an unreachable network path can take
 * long to fail.
 */
export async function findLinkedFile(
    candidates: readonly string[],
    reads: LinkedReads,
    admit: Admission
): Promise<{ path: string; source: OffscreenCanvas } | null> {
    for (const path of candidates) {
        const read = reads.get(pathKey(path)) ?? readLinkedFile(path, admit);
        reads.set(pathKey(path), read);
        const source = await read;
        if (source) return { path, source };
    }
    return null;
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
    const placeOf = (link: SmartLink) => linkCandidates(link).map(pathKey).join('|');
    /** Layers whose links look in the same places share the file. */
    const groups = new Map<string, { candidates: string[]; layers: Layer[] }>();
    for (const layer of designerStore.state.layers) {
        const link = layerLink(layer);
        if (!link || !touches(link)) continue;
        const group = groups.get(placeOf(link)) ?? {
            candidates: linkCandidates(link),
            layers: []
        };
        group.layers.push(layer);
        groups.set(placeOf(link), group);
    }
    if (groups.size === 0) return false;

    const budget = await sourceBudget();
    const reads: LinkedReads = new Map();
    const found = new Map<string, Awaited<ReturnType<typeof findLinkedFile>>>();
    for (const [place, { candidates, layers }] of groups) {
        found.set(place, await findLinkedFile(candidates, reads, budget.replacing(layers)));
    }

    let updated = false;
    for (const layer of designerStore.state.layers) {
        const link = layerLink(layer);
        const file = link && found.get(placeOf(link));
        if (!file || !layer.smart) continue;
        designerStore.setLayerSmart(layer.id, linkedSmart(layer.smart, file.source, file.path));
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
    const find = () => designerStore.state.layers.find((item) => item.id === layerId);
    const replaced = find();
    if (!replaced) return false;
    const source = await readLinkedFile(path, (await sourceBudget()).replacing([replaced]));
    const layer = find();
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

/** Leading segments that name the drive, or the server and share. */
function rootLength(path: string): number {
    return isUnc(path) ? 2 : 1;
}

/**
 * Path relative to the project folder, so the link survives moving both together. `null` if there
 * is no common root (another drive or network share); a network root is server plus share.
 */
export function relativeLinkPath(projectPath: string, filePath: string): string | null {
    if (isUnc(projectPath) !== isUnc(filePath)) return null;
    const root = rootLength(projectPath);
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

/** Inverse of [`relativeLinkPath`]. `null` if the path climbs above the drive or the share. */
export function resolveLinkPath(projectPath: string, relative: string): string | null {
    const parts = folderOf(projectPath);
    for (const part of segments(relative)) {
        if (part === '..') {
            if (parts.length <= rootLength(projectPath)) return null;
            parts.pop();
        } else if (part !== '.') parts.push(part);
    }
    return (isUnc(projectPath) ? '\\\\' : '') + parts.join('\\');
}
