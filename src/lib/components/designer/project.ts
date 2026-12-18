import { designerStore } from '#lib/stores/designer.svelte.js';
import { trackDraftWork } from '#lib/stores/designerSession.svelte.js';
import {
    clearDesignerRecovery,
    designerRecoverySavedAt,
    loadDesignerProject,
    loadDesignerRecovery,
    physicalMemoryBytes,
    saveDesignerProject,
    saveDesignerRecovery,
    setAsideDesignerRecovery,
    type ExistingDestination,
    type FileRevision,
    type ProjectBlob,
    type RecoveryBlob
} from '#lib/services/tauri/index.js';
import { canvasToMask, maskToCanvas, selectionAlphaCanvas, selectionFromMask } from './selection';
import type {
    ColorizeMask,
    DocumentOrigin,
    Layer,
    LayerKind,
    PngBytes,
    ProjectDocument,
    SavedSelection,
    SharedSurface,
    SmartObjectData
} from '#lib/types/designer.js';
import { CanvasContextError } from './canvas2d';
import { layerPixelRevision } from './pixelRevisions';
import { normalizeSmartFilters, sharedSurface, type StoredSmartObject } from './smartObjects';
import {
    linkCandidates,
    linkedSmart,
    readLinkedFile,
    relativeLinkPath,
    resolveLinkPath
} from './linkedFiles';
import { pathKey } from '#lib/paths.js';
import { normalizeColorizeMask, type StoredColorizeMask } from './colorizeMask';
import { normalizeCorrection } from './corrections';
import { designerLibrary } from './designerLibrary.svelte';
import { decodeTile, encodeTile } from './libraryFile';
import { normalizeGlobalLight, normalizeLayerStyle } from './layerStyleFormat';
import { normalizeAssistants } from './assistants';
import {
    MASK_DENSITY_MAX,
    maskDensity,
    maskFeather,
    normalizeMaskProperties
} from './maskProperties';
import { referencedUserPatterns, type PatternRef, type UserPattern } from './patterns';
import { encodePng, pngToCanvas } from './png';
import {
    MAX_CANVAS_AREA,
    MAX_CANVAS_SIDE,
    PROJECT_VERSION,
    ProjectFormatError,
    checkSurfaces,
    decodedBudget,
    parseManifest,
    type ProjectLayer,
    type ProjectManifest,
    type ProjectPattern,
    type ProjectSelection
} from './projectFormat';

/**
 * Layered project format: building and parsing a document. The backend builds the container;
 * the manifest schema and validation live in `projectFormat.ts`. History is not saved.
 */
export const PROJECT_EXTENSION = 'rinva';

/** Whether a flattened image would lose something, e.g. a lone smart object, text or mask. */
export function onlyProjectKeeps(
    document: Pick<
        ProjectDocument,
        | 'layers'
        | 'layerGroups'
        | 'guides'
        | 'assistants'
        | 'paths'
        | 'selection'
        | 'samplingArea'
        | 'savedSelections'
    >
): boolean {
    return (
        document.layers.length > 1 ||
        document.layerGroups.length > 0 ||
        document.guides.length > 0 ||
        document.assistants.length > 0 ||
        document.paths.length > 0 ||
        document.selection !== null ||
        document.samplingArea !== null ||
        document.savedSelections.length > 0 ||
        document.layers.some(
            (layer) =>
                layer.kind !== 'raster' ||
                !layer.visible ||
                layer.opacity < 100 ||
                layer.blendMode !== 'normal' ||
                layer.mask !== null ||
                layer.style !== null ||
                !!layer.colorize
        )
    );
}

/** Patterns a layer references, including disabled effects, which keep their parameters. */
function layerPatterns(layer: Layer): PatternRef[] {
    const refs: PatternRef[] = [];
    if (layer.adjustment?.kind === 'patternFill') refs.push(layer.adjustment.pattern);
    if (layer.style) refs.push(layer.style.patternOverlay.pattern, layer.style.stroke.pattern);
    return refs;
}

/** PNGs of rasters and masks per canvas, valid while [`layerPixelRevision`] is unchanged. */
const encodedSurfaces = new WeakMap<
    OffscreenCanvas,
    EncodedSurface & { layerId: string; revision: string }
>();

/** Encoded surface and draft file name ([`RecoveryBlob`]), random as revisions restart. */
interface EncodedSurface {
    id: string;
    bytes: Promise<PngBytes>;
}

function encodeSurface(canvas: OffscreenCanvas): EncodedSurface {
    return { id: crypto.randomUUID(), bytes: encodePng(canvas) };
}

function encodeLayerSurface(layerId: string, canvas: OffscreenCanvas): EncodedSurface {
    const revision = layerPixelRevision(layerId);
    const cached = encodedSurfaces.get(canvas);
    if (cached && cached.layerId === layerId && cached.revision === revision) {
        return cached;
    }
    const encoded = encodeSurface(canvas);
    encodedSurfaces.set(canvas, { ...encoded, layerId, revision });
    encoded.bytes.catch(() => {
        if (encodedSurfaces.get(canvas)?.id === encoded.id) encodedSurfaces.delete(canvas);
    });
    return encoded;
}

/**
 * PNGs of surfaces never edited in place, valid while the object lives: [`SharedSurface`],
 * selection coverage, deferred selection masks, pattern tiles. Sampling areas are drawn in place.
 */
const encodedImmutable = new WeakMap<object, EncodedSurface>();

function encodeImmutable(key: object, encode: () => Promise<PngBytes>): EncodedSurface {
    const cached = encodedImmutable.get(key);
    if (cached) return cached;
    const encoded = { id: crypto.randomUUID(), bytes: encode() };
    encodedImmutable.set(key, encoded);
    encoded.bytes.catch(() => {
        if (encodedImmutable.get(key) === encoded) encodedImmutable.delete(key);
    });
    return encoded;
}

function encodeSharedSurface({ canvas }: SharedSurface): EncodedSurface {
    return encodeImmutable(canvas, () => encodePng(canvas));
}

interface CollectedProject {
    revision: number;
    manifest: ProjectManifest;
    blobs: Promise<RecoveryBlob[]>;
}

/** Snapshot of the open document, taken with no `await` between store reads: one revision. */
function collectProject(projectPath: string | null): CollectedProject {
    const state = designerStore.state;
    const pending: Promise<RecoveryBlob>[] = [];
    const add = (name: string, { id, bytes }: EncodedSurface): string => {
        pending.push(bytes.then((encoded) => ({ name, id, bytes: encoded })));
        return name;
    };
    const encode = (name: string, canvas: OffscreenCanvas): string =>
        add(name, encodeSurface(canvas));
    const encodeShared = (name: string, surface: SharedSurface | null | undefined) =>
        surface ? add(name, encodeSharedSurface(surface)) : undefined;
    const encodeLayer = (name: string, layerId: string, canvas: OffscreenCanvas | null) =>
        canvas ? add(name, encodeLayerSurface(layerId, canvas)) : undefined;

    /** Names one file per [`SharedSurface`], however many layers share it. */
    const sharedNames = (folder: string) => {
        const names = new Map<string, string>();
        return (surface: SharedSurface): string => {
            let name = names.get(surface.id);
            if (!name) {
                name = `${folder}/${names.size}.png`;
                names.set(surface.id, name);
                encodeShared(name, surface);
            }
            return name;
        };
    };
    const sourceName = sharedNames('smart');
    const filterMaskName = sharedNames('smart-masks');

    const smartOf = (smart: SmartObjectData): StoredSmartObject => {
        return {
            source: sourceName(smart.source),
            transform: smart.transform,
            filters: smart.filters.map((filter) => ({ ...filter })),
            filtersVisible: smart.filtersVisible,
            filterMask: smart.filterMask ? filterMaskName(smart.filterMask) : undefined,
            filterMaskEnabled: smart.filterMaskEnabled,
            // Preferred candidate: a missing link keeps its relative path, not a stale absolute.
            link: smart.link
                ? {
                      path: smart.link.path,
                      relativePath:
                          (projectPath &&
                              relativeLinkPath(projectPath, linkCandidates(smart.link)[0])) ??
                          undefined
                  }
                : undefined
        };
    };

    const colorizeOf = (index: number, colorize: ColorizeMask): StoredColorizeMask => {
        return {
            result: encodeShared(`colorize/${index}.png`, colorize.result),
            showHints: colorize.showHints,
            gap: colorize.gap,
            transparent: colorize.transparent,
            colors: [...colorize.colors]
        };
    };

    const layers: ProjectLayer[] = [];
    for (const [index, layer] of state.layers.entries()) {
        const image = encodeLayer(`layers/${index}.png`, layer.id, layer.canvas);
        const mask = encodeLayer(`masks/${index}.png`, layer.id, layer.mask);

        layers.push({
            id: layer.id,
            name: layer.name,
            visible: layer.visible,
            opacity: layer.opacity,
            blendMode: layer.blendMode,
            locked: layer.locked,
            lockTransparency: layer.lockTransparency || undefined,
            lockPosition: layer.lockPosition || undefined,
            linkId: layer.linkId || undefined,
            maskEnabled: layer.maskEnabled,
            maskVisible: layer.maskVisible,
            maskDensity:
                mask && maskDensity(layer) < MASK_DENSITY_MAX ? maskDensity(layer) : undefined,
            maskFeather: mask && maskFeather(layer) > 0 ? maskFeather(layer) : undefined,
            groupId: layer.groupId,
            image,
            mask,
            kind: layer.kind,
            adjustment: layer.adjustment ?? undefined,
            text: layer.text ?? undefined,
            shape: layer.shape ?? undefined,
            smart: layer.smart ? smartOf(layer.smart) : undefined,
            clone: layer.clone ?? undefined,
            colorize: layer.colorize ? colorizeOf(index, layer.colorize) : undefined,
            clipped: layer.clipped,
            style: layer.style ?? undefined
        });
    }

    let selection: ProjectSelection | undefined;
    if (state.selection) {
        // A coverage mask can express any selection; a shape cannot.
        const canvas = selectionAlphaCanvas(state.selection, state.canvasWidth, state.canvasHeight);
        selection = { mask: 'selection.png', antiAlias: state.selection.antiAlias };
        add(
            selection.mask,
            encodeImmutable(canvas, () => encodePng(canvas))
        );
    }

    const area = designerStore.getSamplingArea();
    const samplingArea = area ? 'sampling.png' : undefined;
    if (area && samplingArea) encode(samplingArea, area);

    const saved: { name: string; mask: string }[] = [];
    for (const [index, item] of state.savedSelections.entries()) {
        const name = `saved/${index}.png`;
        saved.push({ name: item.name, mask: name });
        add(
            name,
            encodeImmutable(item.mask, () => encodePng(maskToCanvas(item.mask)))
        );
    }

    const patterns: ProjectPattern[] = [];
    for (const [index, pattern] of referencedUserPatterns(
        state.layers.flatMap(layerPatterns)
    ).entries()) {
        const image = `patterns/${index}.png`;
        patterns.push({ id: pattern.id, name: pattern.name, image });
        add(
            image,
            encodeImmutable(pattern.tile, () => encodeTile(pattern.tile))
        );
    }

    const manifest: ProjectManifest = {
        version: PROJECT_VERSION,
        sourcePath: state.imagePath ?? undefined,
        canvasWidth: state.canvasWidth,
        canvasHeight: state.canvasHeight,
        layers,
        groups: state.layerGroups.map((group) => ({ ...group })),
        guides: state.guides.map((guide) => ({ ...guide })),
        assistants:
            state.assistants.length > 0
                ? state.assistants.map((assistant) => ({
                      ...assistant,
                      points: assistant.points.map((point) => ({ ...point }))
                  }))
                : undefined,
        globalLight: { ...state.globalLight },
        activeLayerId: state.activeLayerId,
        layerCounter: state.layerCounter,
        foregroundColor: state.foregroundColor,
        backgroundColor: state.backgroundColor,
        selection,
        samplingArea,
        saved,
        paths: state.paths.map((path) => ({
            ...path,
            nodes: path.nodes.map((node) => ({ ...node }))
        })),
        patterns: patterns.length > 0 ? patterns : undefined
    };

    return { revision: state.revision, manifest, blobs: Promise.all(pending) };
}

/** Refuses with [`ProjectFormatError`] what opening would refuse, so nothing unreadable is written. */
async function checkOpenable(manifest: ProjectManifest, surfaces: RecoveryBlob[]): Promise<void> {
    checkSurfaces(
        // The manifest reaches the reader as JSON, so it is checked in that form.
        parseManifest(JSON.parse(JSON.stringify(manifest))),
        new Map(surfaces.map((surface) => [surface.name, surface.bytes])),
        decodedBudget(await physicalMemoryBytes())
    );
}

/** @returns the revision written and the file's version. The snapshot is taken at call time. */
export async function saveProject(
    path: string,
    existing: ExistingDestination
): Promise<{ revision: number; file: FileRevision | null }> {
    const { revision, manifest, blobs } = collectProject(path);
    const surfaces = await blobs;
    await checkOpenable(manifest, surfaces);
    return { revision, file: await saveDesignerProject(path, existing, manifest, surfaces) };
}

/** Serializes draft writes, clears and reads; module-level because writes outlive the mode. */
let recoveryQueue: Promise<unknown> = Promise.resolve();

function enqueueRecovery<T>(task: () => Promise<T>): Promise<T> {
    const run = recoveryQueue.then(task);
    recoveryQueue = run.catch(() => undefined);
    trackDraftWork(recoveryQueue);
    return run;
}

/** Surface files of the last written draft, not resent by the next write. Set only in the queue. */
let storedSurfaces: ReadonlySet<string> = new Set();

/**
 * Writes the autosave draft unless opening would refuse it. The snapshot is taken at once, only
 * the write is queued. Repeats with bytes of files from [`storedSurfaces`] that turn out missing
 * until the draft is written.
 */
export function saveRecovery(): Promise<void> {
    const { manifest, blobs } = collectProject(null);
    // Marks the rejection handled; it still surfaces through `await blobs` in the queued task.
    blobs.catch(() => undefined);
    return enqueueRecovery(async () => {
        const surfaces = await blobs;
        await checkOpenable(manifest, surfaces);
        let kept = storedSurfaces;
        for (;;) {
            const lost = new Set(await saveDesignerRecovery(manifest, surfaces, kept));
            if (lost.size === 0) break;
            const left = new Set([...kept].filter((id) => !lost.has(id)));
            if (left.size === kept.size) throw new Error('The draft lacks surfaces it was sent');
            kept = left;
        }
        storedSurfaces = new Set(surfaces.map((surface) => surface.id));
    });
}

export function discardRecovery(): Promise<void> {
    return enqueueRecovery(() => {
        storedSurfaces = new Set();
        return clearDesignerRecovery();
    });
}

/** Moves the draft aside, after earlier writes and clears. */
export function setAsideRecovery(): Promise<void> {
    return enqueueRecovery(async () => {
        storedSurfaces = new Set();
        await setAsideDesignerRecovery();
    });
}

/** When the draft was written; waits for earlier writes and clears. */
export function recoveryTimestamp(): Promise<number | null> {
    return enqueueRecovery(() => designerRecoverySavedAt());
}

export async function readProject(path: string): Promise<ProjectDocument> {
    const { manifest, blobs } = await loadDesignerProject(path);
    return documentFrom(manifest, blobs, path);
}

/** Origin of a recovered draft: Save targets its source image only if open on it, else Save As. */
export function recoveryOrigin(document: ProjectDocument, openedImage: string): DocumentOrigin {
    return {
        imagePath: document.sourcePath === openedImage ? openedImage : null,
        projectPath: null,
        saved: false
    };
}

export async function readRecovery(): Promise<ProjectDocument> {
    const { manifest, blobs } = await enqueueRecovery(() => loadDesignerRecovery());
    return documentFrom(manifest, blobs, null);
}

/**
 * Builds a document from a container, validating manifest and PNG headers before any decode.
 * Linked smart objects re-read their files (relative path, then absolute) or keep project content.
 */
async function documentFrom(
    raw: unknown,
    blobs: ProjectBlob[],
    projectPath: string | null
): Promise<ProjectDocument> {
    const manifest = parseManifest(raw);
    const files = new Map(blobs.map((blob) => [blob.name, blob.bytes]));
    const budget = decodedBudget(await physicalMemoryBytes());
    let remaining = budget - checkSurfaces(manifest, files, budget);
    // A linked file over the canvas limits or the rest of the budget keeps the stored content.
    const admitLinked = (width: number, height: number): boolean => {
        const bytes = width * height * 4;
        const fits = width <= MAX_CANVAS_SIDE && height <= MAX_CANVAS_SIDE;
        if (!fits || width * height > MAX_CANVAS_AREA || bytes > remaining) return false;
        remaining -= bytes;
        return true;
    };

    const surface = async (name: string | undefined): Promise<OffscreenCanvas | null> => {
        const bytes = name === undefined ? undefined : files.get(name);
        if (!bytes) return null;
        try {
            return await pngToCanvas(bytes);
        } catch (error) {
            if (error instanceof CanvasContextError) throw error;
            throw new ProjectFormatError('malformed');
        }
    };

    const adopted: UserPattern[] = [];
    for (const pattern of manifest.patterns ?? []) {
        const bytes = files.get(pattern.image);
        if (!bytes) continue;
        try {
            adopted.push({ id: pattern.id, name: pattern.name, tile: await decodeTile(bytes) });
        } catch {
            throw new ProjectFormatError('malformed');
        }
    }

    const sharedFrom = async (name: string | undefined): Promise<SharedSurface | null> => {
        const canvas = await surface(name);
        return canvas && sharedSurface(canvas);
    };

    /** Decodes each file once: layers that name one file share its surface. */
    const sharedOnce = () => {
        const decoded = new Map<string, SharedSurface | null>();
        return async (name: string | undefined): Promise<SharedSurface | null> => {
            if (name === undefined) return null;
            let shared = decoded.get(name);
            if (shared === undefined) {
                shared = await sharedFrom(name);
                decoded.set(name, shared);
            }
            return shared;
        };
    };
    const sourceFrom = sharedOnce();
    const filterMaskFrom = sharedOnce();

    const linkedReads = new Map<string, Promise<OffscreenCanvas | null>>();
    /** Decodes the surfaces. The returned builder normalizes the filters. */
    const smartFrom = async (
        stored: StoredSmartObject
    ): Promise<(() => SmartObjectData) | null> => {
        const source = await sourceFrom(stored.source);
        if (!source) return null;
        const filterMask = await filterMaskFrom(stored.filterMask);
        const smart = (): SmartObjectData => ({
            source,
            transform: stored.transform,
            filters: normalizeSmartFilters(stored.filters),
            filtersVisible: stored.filtersVisible,
            filterMask,
            filterMaskEnabled: stored.filterMaskEnabled
        });
        const { link } = stored;
        if (!link) return smart;
        const candidates = [link.path];
        if (projectPath && link.relativePath) {
            candidates.unshift(resolveLinkPath(projectPath, link.relativePath));
        }
        for (const path of candidates) {
            const read = linkedReads.get(pathKey(path)) ?? readLinkedFile(path, admitLinked);
            linkedReads.set(pathKey(path), read);
            const fresh = await read;
            if (fresh) return () => linkedSmart(smart(), fresh, path);
        }
        return () => ({
            ...smart(),
            link: candidates.length > 1 ? { path: link.path, candidates } : { path: link.path }
        });
    };

    const layerBuilders: (() => Layer)[] = [];
    for (const entry of manifest.layers) {
        const kind: LayerKind = entry.kind ?? 'raster';
        const canvas = await surface(entry.image);
        const mask = await surface(entry.mask);
        const smart = kind === 'smart' && entry.smart ? await smartFrom(entry.smart) : null;
        const colorizeResult = entry.colorize ? await sharedFrom(entry.colorize.result) : null;
        layerBuilders.push(() => ({
            id: entry.id,
            name: entry.name,
            kind,
            visible: entry.visible,
            opacity: entry.opacity,
            blendMode: entry.blendMode,
            locked: entry.locked,
            lockTransparency: entry.lockTransparency ?? false,
            lockPosition: entry.lockPosition ?? false,
            linkId: entry.linkId ?? null,
            canvas,
            mask,
            maskEnabled: entry.maskEnabled,
            maskVisible: entry.maskVisible,
            ...normalizeMaskProperties(entry.maskDensity, entry.maskFeather),
            groupId: entry.groupId,
            adjustment: entry.adjustment ? normalizeCorrection(entry.adjustment) : null,
            text: kind === 'text' ? (entry.text ?? null) : null,
            shape: kind === 'shape' ? (entry.shape ?? null) : null,
            smart: smart && smart(),
            clone: kind === 'clone' && entry.clone ? entry.clone : null,
            colorize: entry.colorize ? normalizeColorizeMask(entry.colorize, colorizeResult) : null,
            clipped: entry.clipped ?? false,
            style: normalizeLayerStyle(entry.style)
        }));
    }

    const selectionCanvas = await surface(manifest.selection?.mask);
    const selectionMask = selectionCanvas && canvasToMask(selectionCanvas);
    const selection =
        selectionMask && manifest.selection
            ? selectionFromMask(selectionMask, manifest.selection.antiAlias)
            : null;

    const savedSelections: SavedSelection[] = [];
    for (const item of manifest.saved ?? []) {
        const canvas = await surface(item.mask);
        const mask = canvas && canvasToMask(canvas);
        if (mask) savedSelections.push({ id: crypto.randomUUID(), name: item.name, mask });
    }
    const samplingArea = await surface(manifest.samplingArea);

    // Adopted only after every decode: a tile may replace one the open document draws.
    designerLibrary.adoptPatterns(adopted);
    const layers = layerBuilders.map((build) => build());

    return {
        canvasWidth: manifest.canvasWidth,
        canvasHeight: manifest.canvasHeight,
        layers,
        layerGroups: manifest.groups.map((group) => ({
            ...group,
            parentId: group.parentId ?? null
        })),
        activeLayerId: layers.some((layer) => layer.id === manifest.activeLayerId)
            ? manifest.activeLayerId
            : layers[0].id,
        layerCounter: manifest.layerCounter ?? layers.length,
        guides: manifest.guides,
        assistants: normalizeAssistants(manifest.assistants),
        globalLight: normalizeGlobalLight(manifest.globalLight),
        selection,
        samplingArea,
        savedSelections,
        paths: manifest.paths ?? [],
        foregroundColor: manifest.foregroundColor ?? '#000000',
        backgroundColor: manifest.backgroundColor ?? '#FFFFFF',
        sourcePath: manifest.sourcePath ?? null
    };
}
