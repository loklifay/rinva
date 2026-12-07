import type {
    BlendMode,
    CloneLayerData,
    Guide,
    LayerGroup,
    LayerKind,
    ShapeKind,
    ShapeLayerData,
    TextLayerData,
    VectorPath
} from '#lib/types/designer.js';
import { isBlendMode } from './blendCatalog';
import type { StoredCorrection } from './corrections';
import { MAX_PATTERN_SIDE, isUserPatternId, type UserPatternId } from './patterns';
import { pngSize } from './png';
import type { StoredSmartObject } from './smartObjects';
import type { StoredColorizeMask } from './colorizeMask';

/**
 * Document manifest of a project file and its validation. The file is untrusted and is checked
 * before any surface is created, since canvases, compositing and history assume a valid document.
 */

/** Manifest version; a newer project is rejected because missing fields cannot be filled in. */
export const PROJECT_VERSION = 1;

/** Largest canvas side Chromium (WebView2) creates; beyond it the canvas silently stays blank. */
export const MAX_CANVAS_SIDE = 65_535;
export const MAX_CANVAS_AREA = 268_435_456;

/**
 * Memory ceiling for decoded surfaces on any machine, about eighty 24 MP layers. The backend
 * limit counts PNG bytes, which can expand to tens of gigabytes of RGBA; see [`decodedBudget`].
 */
export const MAX_DECODED_BYTES = 8 * 1024 ** 3;

/** Half of physical memory, capped at [`MAX_DECODED_BYTES`]; unknown memory gives the cap. */
export function decodedBudget(physicalBytes: number | null): number {
    if (physicalBytes === null || !Number.isFinite(physicalBytes) || physicalBytes <= 0) {
        return MAX_DECODED_BYTES;
    }
    return Math.min(MAX_DECODED_BYTES, Math.floor(physicalBytes / 2));
}

export interface ProjectLayer {
    id: string;
    name: string;
    visible: boolean;
    opacity: number;
    blendMode: BlendMode;
    locked: boolean;
    lockTransparency?: boolean;
    lockPosition?: boolean;
    linkId?: string;
    maskEnabled: boolean;
    maskVisible: boolean;
    /** Defaults to 100; `normalizeMaskProperties` clamps it. */
    maskDensity?: number;
    /** Defaults to 0. */
    maskFeather?: number;
    groupId: string | null;
    /** Pixel file name; adjustment layers have none. */
    image?: string;
    mask?: string;
    /** `raster` if absent. */
    kind?: LayerKind;
    adjustment?: StoredCorrection;
    /** Vector layers have no pixels and no file. */
    text?: TextLayerData;
    shape?: ShapeLayerData;
    /** Matrix and filters are inline; source and filter mask are files, shared by duplicates. */
    smart?: StoredSmartObject;
    /** Source id and matrix; no pixels and no file. */
    clone?: CloneLayerData;
    colorize?: StoredColorizeMask;
    clipped?: boolean;
    /** Checked only as an object; `normalizeLayerStyle` clamps it. */
    style?: object | null;
}

export interface ProjectSelection {
    /** Selection mask file name; feather and inversion are already baked into its alpha. */
    mask: string;
    antiAlias: boolean;
}

/** User pattern saved with the project. */
export interface ProjectPattern {
    id: UserPatternId;
    name: string;
    image: string;
}

export interface ProjectManifest {
    version: number;
    canvasWidth: number;
    canvasHeight: number;
    layers: ProjectLayer[];
    groups: LayerGroup[];
    guides: Guide[];
    activeLayerId: string | null;
    layerCounter: number;
    foregroundColor: string;
    backgroundColor: string;
    selection?: ProjectSelection;
    samplingArea?: string;
    /** Deferred selections: name and coverage mask file. */
    saved?: { name: string; mask: string }[];
    /** Stored inline because paths have no pixels. */
    paths?: VectorPath[];
    patterns?: ProjectPattern[];
    /** Read leniently: an invalid field gives the default. */
    globalLight?: unknown;
    /** Read leniently (`normalizeAssistants`); written only when present. */
    assistants?: unknown;
    /** Image the document was created from, so a recovery draft knows what it belongs to. */
    sourcePath?: string;
}

/** Carries a message code, not display text. */
export class ProjectFormatError extends Error {
    reason: 'malformed' | 'version' | 'tooLarge';

    constructor(reason: 'malformed' | 'version' | 'tooLarge') {
        super(`Project ${reason}`);
        this.name = 'ProjectFormatError';
        this.reason = reason;
    }
}

type Fields = Record<string, unknown>;

function isObject(value: unknown): value is Fields {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isOptional(value: unknown, check: (value: unknown) => boolean): boolean {
    return value === undefined || check(value);
}

function isString(value: unknown): value is string {
    return typeof value === 'string';
}

function isBoolean(value: unknown): value is boolean {
    return typeof value === 'boolean';
}

function isPoint(value: unknown): boolean {
    return isObject(value) && isFiniteNumber(value.x) && isFiniteNumber(value.y);
}

function isAffine(value: unknown): boolean {
    return Array.isArray(value) && value.length === 6 && value.every(isFiniteNumber);
}

function isNonNegative(value: unknown): boolean {
    return isFiniteNumber(value) && value >= 0;
}

const TEXT_ALIGNS: ReadonlySet<unknown> = new Set(['left', 'center', 'right']);

const SHAPE_KINDS: Record<ShapeKind, true> = {
    rectangle: true,
    ellipse: true,
    triangle: true,
    polygon: true,
    star: true,
    line: true
};

/** Validated in full because a missing field would break compositing. */
function isTextData(value: unknown): value is TextLayerData {
    return (
        isObject(value) &&
        isString(value.text) &&
        isFiniteNumber(value.x) &&
        isFiniteNumber(value.y) &&
        (value.boxWidth === null || (isFiniteNumber(value.boxWidth) && value.boxWidth > 0)) &&
        isString(value.font) &&
        isFiniteNumber(value.size) &&
        value.size > 0 &&
        isBoolean(value.bold) &&
        isBoolean(value.italic) &&
        isBoolean(value.underline) &&
        isBoolean(value.strikethrough) &&
        TEXT_ALIGNS.has(value.align) &&
        isFiniteNumber(value.letterSpacing) &&
        isString(value.color) &&
        isString(value.outlineColor) &&
        isNonNegative(value.outlineWidth) &&
        isBoolean(value.shadowEnabled) &&
        isString(value.shadowColor) &&
        isNonNegative(value.shadowBlur) &&
        isFiniteNumber(value.shadowOffsetX) &&
        isFiniteNumber(value.shadowOffsetY) &&
        isAffine(value.transform)
    );
}

function isShapeData(value: unknown): value is ShapeLayerData {
    return (
        isObject(value) &&
        isString(value.shape) &&
        Object.hasOwn(SHAPE_KINDS, value.shape) &&
        isFiniteNumber(value.x) &&
        isFiniteNumber(value.y) &&
        isFiniteNumber(value.width) &&
        isFiniteNumber(value.height) &&
        Number.isSafeInteger(value.sides) &&
        (value.sides as number) >= 3 &&
        (value.fill === null || isString(value.fill)) &&
        (value.stroke === null || isString(value.stroke)) &&
        isNonNegative(value.strokeWidth) &&
        isFiniteNumber(value.opacity) &&
        value.opacity >= 0 &&
        value.opacity <= 100 &&
        isAffine(value.transform)
    );
}

/** Shape check only; `normalizeSmartFilters` clamps the filters. */
function isSmartData(value: unknown): value is StoredSmartObject {
    return (
        isObject(value) &&
        isString(value.source) &&
        isAffine(value.transform) &&
        Array.isArray(value.filters) &&
        value.filters.every(
            (filter) =>
                isObject(filter) && isObject(filter.correction) && isString(filter.correction.kind)
        ) &&
        isBoolean(value.filtersVisible) &&
        isOptional(value.filterMask, isString) &&
        isBoolean(value.filterMaskEnabled) &&
        isOptional(
            value.link,
            (link) =>
                isObject(link) && isString(link.path) && isOptional(link.relativePath, isString)
        )
    );
}

function hasContent(value: Fields, kind: unknown): boolean {
    const noVector =
        value.text === undefined && value.shape === undefined && value.smart === undefined;
    switch (kind) {
        case 'raster':
            return isString(value.image) && noVector;
        case 'adjustment':
            return (
                value.image === undefined &&
                isObject(value.adjustment) &&
                isString(value.adjustment.kind) &&
                noVector
            );
        case 'text':
            return (
                value.image === undefined &&
                value.adjustment === undefined &&
                value.shape === undefined &&
                value.smart === undefined &&
                isTextData(value.text)
            );
        case 'shape':
            return (
                value.image === undefined &&
                value.adjustment === undefined &&
                value.text === undefined &&
                value.smart === undefined &&
                isShapeData(value.shape)
            );
        case 'smart':
            return (
                value.image === undefined &&
                value.adjustment === undefined &&
                value.text === undefined &&
                value.shape === undefined &&
                isSmartData(value.smart)
            );
        case 'clone':
            return (
                value.image === undefined &&
                value.adjustment === undefined &&
                noVector &&
                isObject(value.clone) &&
                isString(value.clone.sourceId) &&
                isAffine(value.clone.transform)
            );
        default:
            return false;
    }
}

/** Each clone's source must be a non-clone pixel layer of the project, ruling out cycles. */
function hasCloneSources(layers: readonly ProjectLayer[]): boolean {
    const kinds = new Map(layers.map((layer) => [layer.id, layer.kind ?? 'raster']));
    return layers.every((layer) => {
        if (layer.kind !== 'clone') return true;
        const source = layer.clone && kinds.get(layer.clone.sourceId);
        return source !== undefined && source !== 'clone' && source !== 'adjustment';
    });
}

function isLayer(value: unknown): value is ProjectLayer {
    if (!isObject(value)) return false;
    return (
        hasContent(value, value.kind ?? 'raster') &&
        isString(value.id) &&
        value.id.length > 0 &&
        isString(value.name) &&
        isBoolean(value.visible) &&
        isFiniteNumber(value.opacity) &&
        value.opacity >= 0 &&
        value.opacity <= 100 &&
        isBlendMode(value.blendMode) &&
        isBoolean(value.locked) &&
        isOptional(value.lockTransparency, isBoolean) &&
        isOptional(value.lockPosition, isBoolean) &&
        isOptional(value.linkId, isString) &&
        isBoolean(value.maskEnabled) &&
        isBoolean(value.maskVisible) &&
        isOptional(value.maskDensity, isFiniteNumber) &&
        isOptional(value.maskFeather, isFiniteNumber) &&
        (value.groupId === null || isString(value.groupId)) &&
        isOptional(value.mask, isString) &&
        isOptional(value.adjustment, isObject) &&
        isOptional(value.clipped, isBoolean) &&
        isOptional(value.style, (style) => style === null || isObject(style)) &&
        isOptional(value.colorize, (colorize) => isColorizeData(colorize, value.kind ?? 'raster'))
    );
}

/** Shape check, raster layers only (the hints are their pixels); `normalizeColorizeMask` clamps. */
function isColorizeData(value: unknown, kind: unknown): value is StoredColorizeMask {
    return (
        kind === 'raster' &&
        isObject(value) &&
        isOptional(value.result, isString) &&
        isBoolean(value.showHints) &&
        isFiniteNumber(value.gap) &&
        (value.transparent === null || isString(value.transparent)) &&
        Array.isArray(value.colors) &&
        value.colors.every(isString)
    );
}

/** A dangling parent reference is allowed; compositing places such a group at the root. */
function isGroup(value: unknown): value is LayerGroup {
    return (
        isObject(value) &&
        isString(value.id) &&
        isString(value.name) &&
        isBoolean(value.visible) &&
        isBoolean(value.collapsed) &&
        isFiniteNumber(value.opacity) &&
        (isBlendMode(value.blendMode) || value.blendMode === 'pass-through') &&
        isOptional(value.parentId, (parent) => parent === null || isString(parent))
    );
}

function isGuide(value: unknown): value is Guide {
    return (
        isObject(value) &&
        isString(value.id) &&
        (value.orientation === 'horizontal' || value.orientation === 'vertical') &&
        isFiniteNumber(value.position)
    );
}

function isPath(value: unknown): value is VectorPath {
    return (
        isObject(value) &&
        isString(value.id) &&
        isString(value.name) &&
        isBoolean(value.closed) &&
        Array.isArray(value.nodes) &&
        value.nodes.every(
            (node) =>
                isObject(node) &&
                isPoint(node.point) &&
                isOptional(node.in, (handle) => handle === null || isPoint(handle)) &&
                isOptional(node.out, (handle) => handle === null || isPoint(handle))
        )
    );
}

function hasUniqueIds(items: { id: string }[]): boolean {
    return new Set(items.map((item) => item.id)).size === items.length;
}

function isProjectPattern(value: unknown): value is ProjectPattern {
    return (
        isObject(value) &&
        isUserPatternId(value.id) &&
        isString(value.name) &&
        isString(value.image)
    );
}

function isCanvasSide(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) > 0;
}

/** Validates the manifest; style and correction parameters get shape checks only. */
export function parseManifest(value: unknown): ProjectManifest {
    if (!isObject(value)) throw new ProjectFormatError('malformed');
    const version = value.version;
    if (!Number.isSafeInteger(version) || (version as number) < 1) {
        throw new ProjectFormatError('malformed');
    }
    if ((version as number) > PROJECT_VERSION) throw new ProjectFormatError('version');

    const { canvasWidth, canvasHeight } = value;
    if (!isCanvasSide(canvasWidth) || !isCanvasSide(canvasHeight)) {
        throw new ProjectFormatError('malformed');
    }
    if (
        canvasWidth > MAX_CANVAS_SIDE ||
        canvasHeight > MAX_CANVAS_SIDE ||
        canvasWidth * canvasHeight > MAX_CANVAS_AREA
    ) {
        throw new ProjectFormatError('tooLarge');
    }

    const { layers, groups, guides, selection, saved, paths } = value;
    const valid =
        Array.isArray(layers) &&
        layers.length > 0 &&
        layers.every(isLayer) &&
        hasUniqueIds(layers) &&
        hasCloneSources(layers) &&
        Array.isArray(groups) &&
        groups.every(isGroup) &&
        hasUniqueIds(groups) &&
        Array.isArray(guides) &&
        guides.every(isGuide) &&
        isOptional(value.activeLayerId, (id) => id === null || isString(id)) &&
        isOptional(value.layerCounter, (count) => Number.isSafeInteger(count)) &&
        isOptional(value.foregroundColor, isString) &&
        isOptional(value.backgroundColor, isString) &&
        isOptional(
            selection,
            (item) => isObject(item) && isString(item.mask) && isBoolean(item.antiAlias)
        ) &&
        isOptional(value.samplingArea, isString) &&
        isOptional(
            saved,
            (items) =>
                Array.isArray(items) &&
                items.every((item) => isObject(item) && isString(item.name) && isString(item.mask))
        ) &&
        isOptional(paths, (items) => Array.isArray(items) && items.every(isPath)) &&
        isOptional(
            value.patterns,
            (items) => Array.isArray(items) && items.every(isProjectPattern) && hasUniqueIds(items)
        ) &&
        isOptional(value.sourcePath, isString);
    if (!valid) throw new ProjectFormatError('malformed');

    return value as unknown as ProjectManifest;
}

/**
 * Checks PNG headers against the manifest, the canvas rules and `budget` before decoding.
 * @returns the decoded size in bytes.
 */
export function checkSurfaces(
    manifest: ProjectManifest,
    files: ReadonlyMap<string, Uint8Array>,
    budget: number
): number {
    let decodedBytes = 0;
    const measure = (name: string, canvasSized: boolean): { width: number; height: number } => {
        const bytes = files.get(name);
        const size = bytes ? pngSize(bytes) : null;
        if (!size) throw new ProjectFormatError('malformed');
        if (
            canvasSized &&
            (size.width !== manifest.canvasWidth || size.height !== manifest.canvasHeight)
        ) {
            throw new ProjectFormatError('malformed');
        }
        if (
            size.width > MAX_CANVAS_SIDE ||
            size.height > MAX_CANVAS_SIDE ||
            size.width * size.height > MAX_CANVAS_AREA
        ) {
            throw new ProjectFormatError('tooLarge');
        }
        decodedBytes += size.width * size.height * 4;
        return size;
    };

    const sources = new Set<string>();
    const filterMasks = new Set<string>();
    for (const layer of manifest.layers) {
        if (layer.image !== undefined) measure(layer.image, true);
        if (layer.mask !== undefined) measure(layer.mask, true);
        if (layer.smart && !sources.has(layer.smart.source)) {
            sources.add(layer.smart.source);
            measure(layer.smart.source, false);
        }
        const filterMask = layer.smart?.filterMask;
        if (filterMask !== undefined && !filterMasks.has(filterMask)) {
            filterMasks.add(filterMask);
            measure(filterMask, true);
        }
        if (layer.colorize?.result !== undefined) measure(layer.colorize.result, true);
    }
    if (manifest.selection) measure(manifest.selection.mask, true);
    if (manifest.samplingArea !== undefined) measure(manifest.samplingArea, true);
    for (const item of manifest.saved ?? []) measure(item.mask, false);
    for (const pattern of manifest.patterns ?? []) {
        const size = measure(pattern.image, false);
        if (size.width > MAX_PATTERN_SIDE || size.height > MAX_PATTERN_SIDE) {
            throw new ProjectFormatError('malformed');
        }
    }

    if (decodedBytes > budget) throw new ProjectFormatError('tooLarge');
    return decodedBytes;
}
