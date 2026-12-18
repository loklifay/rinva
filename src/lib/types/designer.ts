import type { Correction } from '#lib/components/designer/corrections.js';
import type { ChannelHistograms } from '#lib/components/designer/adjustments/auto.js';
import type { SelectionModifyKind } from '#lib/components/designer/selection/modify.js';
import type {
    RefineEdgeApply,
    RefineEdgeOptions,
    RefineEdgeTargets
} from '#lib/components/designer/selection/refineEdge.js';
import type { ObjectPrompt } from '#lib/components/designer/objectSelection.js';
import type { CustomBlendMode } from '#lib/components/designer/customBlend.js';
import type { PatternRef } from '#lib/components/designer/patterns.js';
import type { GradientShape } from '#lib/components/designer/gradientGeometry.js';
import type {
    ColorRangeOptions,
    ColorRangeTarget,
    Rgb
} from '#lib/components/designer/colorRange.js';
import { defaultBrushDynamics, type DynamicsLink } from '#lib/components/designer/brushDynamics.js';

export type ToolType =
    | 'move'
    | 'select-rectangle'
    | 'select-ellipse'
    | 'lasso'
    | 'polygon-lasso'
    | 'magnetic-lasso'
    | 'selection-brush'
    | 'sampling-brush'
    | 'magic-wand'
    | 'quick-select'
    | 'crop'
    | 'perspective-crop'
    | 'eyedropper'
    | 'brush'
    | 'pencil'
    | 'color-replace'
    | 'mix-brush'
    | 'stamp'
    | 'history-brush'
    | 'healing-brush'
    | 'remove'
    | 'patch'
    | 'content-aware-move'
    | 'eraser'
    | 'bg-eraser'
    | 'magic-eraser'
    | 'fill'
    | 'gradient'
    | 'blur'
    | 'sharpen'
    | 'smudge'
    | 'liquify'
    | 'dodge'
    | 'burn'
    | 'sponge'
    | 'red-eye'
    | 'text'
    | 'shape-rectangle'
    | 'shape-ellipse'
    | 'shape-triangle'
    | 'shape-polygon'
    | 'shape-star'
    | 'shape-line'
    | 'hand'
    | 'zoom'
    | 'rotate'
    | 'flip'
    | 'transform'
    | 'pen'
    | 'assistant';

/** Path node: the anchor point and two handles; a `null` handle makes a corner. */
export interface PathNode {
    point: Point;
    in: Point | null;
    out: Point | null;
}

export interface VectorPath {
    id: string;
    name: string;
    nodes: PathNode[];
    closed: boolean;
}

export type GradientType = 'linear' | 'radial' | 'angle' | 'reflected';

/**
 * `skew`, `distort` and `perspective` move corners, so the result is not affine. `warp` and
 * `puppet` use a mesh. `contentAware` is an unrotated box scaled by backend seam carving.
 */
export type TransformMode =
    'free' | 'skew' | 'distort' | 'perspective' | 'warp' | 'puppet' | 'contentAware';

export type PuppetDensity = 'fewer' | 'normal' | 'more';

export type DodgeBurnRange = 'shadows' | 'midtones' | 'highlights';

export type SpongeMode = 'saturate' | 'desaturate';

/** `move` fills the vacated spot from its surroundings; `extend` leaves it, copying the object. */
export type ContentMoveMode = 'move' | 'extend';

/** Mirrors strokes across the canvas's vertical, horizontal or both axes. */
export type SymmetryMode = 'off' | 'vertical' | 'horizontal' | 'both';

export type LiquifyMode = 'push' | 'bloat' | 'pucker' | 'reconstruct';

export interface Point {
    x: number;
    y: number;
}

export interface BrushPoint extends Point {
    pressure: number;
    /** 0…1; 1 is a vertical pen. Absent means mouse input (1). */
    tilt?: number;
    /** Event timestamp in milliseconds, used to measure stroke speed. */
    time?: number;
}

export interface SelectionPath {
    points: Point[];
    closed: boolean;
}

export interface SelectionBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** Per-pixel selection coverage: 0 is outside, 255 fully inside. Can express any selection. */
export interface SelectionMask {
    width: number;
    height: number;
    data: Uint8Array;
}

/** Saved selection channel; feather and inversion are baked into the mask. */
export interface SavedSelection {
    id: string;
    name: string;
    mask: SelectionMask;
}

export type SelectionType = 'rectangle' | 'ellipse' | 'polygon' | 'lasso' | 'mask';

/** Shift adds, Alt subtracts, Shift+Alt intersects. */
export type SelectionMode = 'new' | 'add' | 'subtract' | 'intersect';

/** Kept as a shape while possible so its handles stay draggable; exact operations use the mask. */
export interface SelectionData {
    type: SelectionType;
    bounds: SelectionBounds;
    path?: SelectionPath;
    /** Required for `type: 'mask'`; built on demand for shapes. */
    mask?: SelectionMask;
    feather: number;
    antiAlias: boolean;
    inverted?: boolean;
}

export interface ToolOptions {
    size: number;
    hardness: number;
    opacity: number;
    flow: number;

    /** Degrees; 0 puts the major axis horizontal. */
    brushAngle: number;
    /** Percent; 100 is a circle. */
    brushRoundness: number;
    /** Percent of brush size. */
    brushSpacing: number;
    /** Percent of brush size. */
    brushScatter: number;
    /** Image tip (`tip:…` from the library); `null` is round. Hardness ignores image tips. */
    brushTip: string | null;
    /** Maps pen and stroke sensors to tip parameters; read by brush tools via [`BaseTool`]. */
    brushDynamics: DynamicsLink[];
    /** Mix brush: paint picked up from the canvas per dab, 0–100. */
    mixWetness: number;
    /** Mix brush: loaded paint reserve, 0–100; 100 never runs out. */
    mixLoad: number;
    /** Mix brush: share of picked-up paint in the deposited paint, 0–100. */
    mixBlend: number;
    /** Mix brush reloads with the foreground color before each stroke. */
    mixLoadAfter: boolean;
    /** Mix brush is cleaned after each stroke. */
    mixCleanAfter: boolean;
    symmetry: SymmetryMode;
    paintMode: PaintMode;

    tolerance: number;
    contiguous: boolean;
    antiAlias: boolean;
    feather: number;
    /** Base combine mode; mouse modifiers override it. */
    selectionMode: SelectionMode;
    /** Eyedropper averaging square side; 1 is the exact pixel under the cursor. */
    sampleSize: number;
    /** Sample the flattened document instead of the active layer; shared by all tools. */
    sampleAllLayers: boolean;
    /** Fill does not leak through line gaps up to this many pixels; 0 disables. */
    fillGap: number;
    /** Pixels the fill extends under the line, hiding the unfilled halo of antialiased strokes. */
    fillExpand: number;
    /** Magnetic lasso detection width in document pixels, 1–256. */
    magneticWidth: number;
    /** Magnetic lasso edge contrast, 1–100 %. */
    magneticContrast: number;
    /** Magnetic lasso anchor frequency, 0–100; 0 anchors on click only. */
    magneticFrequency: number;

    gradientType: GradientType;
    /** Runs from the background to the foreground color. */
    gradientReverse: boolean;
    /** The far end is transparent instead of the background color. */
    gradientTransparent: boolean;
    transformMode: TransformMode;
    /** Warp mesh cells horizontally and vertically. */
    warpColumns: number;
    warpRows: number;
    puppetDensity: PuppetDensity;
    puppetShowMesh: boolean;
    /** Share of content-aware scaling, 0–100 %; the rest is plain scaling. */
    contentAwareAmount: number;
    /** Saved selection that seams avoid; empty string means no protection. */
    contentAwareProtect: string;
    contentAwareSkin: boolean;

    /** Crop box tilt in degrees; applying rotates the document by the inverse angle. */
    cropAngle: number;
    /** The next crop drag draws a horizon line instead of a box. */
    cropStraighten: boolean;
    /** Grows the selection by color similarity or by a local model driven by a box and point. */
    quickSelectMode: 'color' | 'object';

    shapeFill: boolean;
    /** Ignored for lines, which are always stroked. */
    shapeStroke: boolean;
    /** Polygon sides and star points. */
    shapeSides: number;

    stampAligned: boolean;
    stampSource: Point | null;

    dodgeBurnRange: DodgeBurnRange;
    exposure: number;
    spongeMode: SpongeMode;
    contentMoveMode: ContentMoveMode;
    /** 1–7; lower values widen the edge band that the fill rebuilds from the new surroundings. */
    contentMoveStructure: number;
    /** 0–10; how far the moved content's interior adapts to the new surroundings. */
    contentMoveColor: number;
    /** After release the moved content waits in a box for rotating and scaling. */
    contentMoveTransform: boolean;
    /** Redness threshold, 0–100; at 50 R is twice G and B. */
    redEyeThreshold: number;
    liquifyMode: LiquifyMode;
    /** 0–100. */
    liquifyStrength: number;
    /** Assistant created by a drag on empty space. */
    assistantKind: AssistantKind;

    textFont: string;
    textSize: number;
    textBold: boolean;
    textItalic: boolean;
    textUnderline: boolean;
    textStrikethrough: boolean;
    textAlign: 'left' | 'center' | 'right';
    textLetterSpacing: number;
    textOutlineWidth: number;
    textOutlineColor: string;
    textShadow: boolean;
    textShadowColor: string;
    textShadowBlur: number;
}

/** In `setTransform` argument order: maps `(x, y)` to `(a·x + c·y + e, b·x + d·y + f)`. */
export type Affine = [number, number, number, number, number, number];

/**
 * The layer has no pixels; flattening draws the text from these parameters.
 * `x`, `y` and `boxWidth` are in text space; `transform` maps them to the document.
 */
export interface TextLayerData {
    text: string;
    x: number;
    y: number;
    /** Paragraph width with word wrap; `null` is a single line. */
    boxWidth: number | null;
    font: string;
    size: number;
    bold: boolean;
    italic: boolean;
    underline: boolean;
    strikethrough: boolean;
    align: 'left' | 'center' | 'right';
    letterSpacing: number;
    color: string;
    outlineColor: string;
    outlineWidth: number;
    shadowEnabled: boolean;
    shadowColor: string;
    shadowBlur: number;
    shadowOffsetX: number;
    shadowOffsetY: number;
    transform: Affine;
}

export type ShapeKind = 'rectangle' | 'ellipse' | 'triangle' | 'polygon' | 'star' | 'line';

/**
 * The frame is in shape space. A line runs from `(x, y)` to `(x + width, y + height)`, so only
 * its sides can be negative.
 */
export interface ShapeLayerData {
    shape: ShapeKind;
    x: number;
    y: number;
    width: number;
    height: number;
    /** Polygon sides and star points. */
    sides: number;
    /** `null` means unfilled. */
    fill: string | null;
    /** `null` means no stroke. */
    stroke: string | null;
    strokeWidth: number;
    /** Percent. */
    opacity: number;
    transform: Affine;
}

/**
 * Immutable: an edit creates a new surface, so history steps share it by reference.
 * `id` tells surfaces apart in JSON layer comparison, where the canvas serializes empty.
 */
export interface SharedSurface {
    id: string;
    canvas: OffscreenCanvas;
}

/** Correction or filter over smart object pixels, blended onto the result of the filters below. */
export interface SmartFilter {
    id: string;
    correction: Correction;
    visible: boolean;
    /** Percent. */
    opacity: number;
    blendMode: BlendMode;
}

/**
 * The source keeps its native resolution, so scaling and rotation lose nothing.
 * Smart filters run bottom to top after the matrix, in document pixels.
 */
export interface SmartObjectData {
    source: SharedSurface;
    transform: Affine;
    filters: SmartFilter[];
    /** Eye of the "Smart Filters" row; hides the whole list. */
    filtersVisible: boolean;
    /** Document-sized mask of where the filters apply. */
    filterMask: SharedSurface | null;
    filterMaskEnabled: boolean;
    /** Linked file; `source` holds its last read content, shown while the file is unavailable. */
    link?: SmartLink | null;
}

/** `path` is absolute; only the project builds relative paths. */
export interface SmartLink {
    path: string;
    /** Fallback search paths for a file never read yet, in preference order. */
    candidates?: string[];
}

/**
 * Shows the source layer's pixels (`layerPixels`, with smart filters for a smart object) under
 * its own matrix. The source is never a clone, so there are no chains or cycles.
 */
export interface CloneLayerData {
    sourceId: string;
    /** Source document coordinates to document. */
    transform: Affine;
}

/**
 * Like Krita's Colorize Mask: raster layer pixels are color hints, and flattening shows the
 * line-art regions colored by them as of the last "Update".
 */
export interface ColorizeMask {
    /** Document-sized result without the transparent color; `null` before first computed. */
    result: SharedSurface | null;
    showHints: boolean;
    /** Width of line gaps that color does not cross. */
    gap: number;
    /** Hint color `#rrggbb` whose regions stay transparent (the background). */
    transparent: string | null;
    /** Hint colors at the last "Update". */
    colors: string[];
}

export type BlendMode =
    | 'normal'
    | 'multiply'
    | 'screen'
    | 'overlay'
    | 'darken'
    | 'lighten'
    | 'color-dodge'
    | 'color-burn'
    | 'hard-light'
    | 'soft-light'
    | 'difference'
    | 'exclusion'
    | 'hue'
    | 'saturation'
    | 'color'
    | 'luminosity'
    | CustomBlendMode;

/** A layer blend mode, or Behind and Clear. */
export type PaintMode = BlendMode | 'behind' | 'clear';

/** `pass-through` skips separate flattening: adjustments inside the group affect layers below. */
export type GroupBlendMode = BlendMode | 'pass-through';

/**
 * Only `raster` has a canvas. `text` and `shape` are drawn from parameters, `smart` places its
 * source by matrix, `clone` shows another layer's pixels, `adjustment` edits what is beneath.
 */
export type LayerKind = 'raster' | 'adjustment' | 'text' | 'shape' | 'smart' | 'clone';

/** A disabled effect keeps its parameters. */
export interface StyleEffect {
    enabled: boolean;
    blendMode: BlendMode;
    /** Percent. */
    opacity: number;
}

export type StrokePosition = 'outside' | 'inside' | 'center';

export type StrokeFill = 'color' | 'gradient' | 'pattern';

/** Photoshop preset contours: a curve from coverage (0…1) to effect strength. */
export type ContourId = 'linear' | 'cone' | 'coneInverted' | 'gaussian' | 'ring' | 'halfRound';

export interface ContourShape {
    contour: ContourId;
    antiAliased: boolean;
}

/** Document-wide light angle and altitude for effects with "Use Global Light". */
export interface GlobalLight {
    angle: number;
    altitude: number;
}

/** Centered on the canvas; length is the canvas projection onto the direction times `scale`. */
export interface StyleGradient {
    stops: GradientStop[];
    kind: GradientShape;
    angle: number;
    /** Percent. */
    scale: number;
    reverse: boolean;
}

/** Stroke along the edge of the layer's opaque part; `width` is in document pixels. */
export interface StrokeStyle extends StyleEffect {
    width: number;
    position: StrokePosition;
    fill: StrokeFill;
    color: string;
    gradient: StyleGradient;
    pattern: PatternRef;
    /** Percent. */
    patternScale: number;
}

/**
 * `angle` points at the light, so the shadow falls the opposite way. `spread` is the percent of
 * size the silhouette grows before blur. `knockout` hides the shadow under a translucent fill.
 */
export interface DropShadowStyle extends StyleEffect, ContourShape {
    color: string;
    useGlobalLight: boolean;
    angle: number;
    distance: number;
    spread: number;
    size: number;
    /** Percent. */
    noise: number;
    knockout: boolean;
}

/** Shadow inside the layer from its edge; `choke` shrinks the edge before blur, percent of size. */
export interface InnerShadowStyle extends StyleEffect, ContourShape {
    color: string;
    useGlobalLight: boolean;
    angle: number;
    distance: number;
    choke: number;
    size: number;
    noise: number;
}

/** `range` is the percent of blur fed into the contour: 50 is unchanged, lower is denser. */
export interface OuterGlowStyle extends StyleEffect, ContourShape {
    color: string;
    spread: number;
    size: number;
    noise: number;
    range: number;
}

/** Inner glow origin: from the edge inward or from the center outward. */
export type GlowSource = 'edge' | 'center';

export interface InnerGlowStyle extends StyleEffect, ContourShape {
    color: string;
    source: GlowSource;
    choke: number;
    size: number;
    noise: number;
    range: number;
}

/** Difference of two offset, blurred copies of the silhouette. */
export interface SatinStyle extends StyleEffect, ContourShape {
    color: string;
    angle: number;
    distance: number;
    size: number;
    invert: boolean;
}

export interface ColorOverlayStyle extends StyleEffect {
    color: string;
}

/** Position and opacity are percents. */
export interface GradientStop {
    position: number;
    color: string;
    opacity: number;
}

export interface GradientOverlayStyle extends StyleEffect, StyleGradient {}

export interface PatternOverlayStyle extends StyleEffect {
    pattern: PatternRef;
    /** Percent. */
    scale: number;
}

export type BevelKind = 'inner' | 'outer' | 'emboss' | 'pillow';

/**
 * `smooth` blurs alpha; `chiselHard` uses edge distance for a flat slope with sharp edges;
 * `chiselSoft` is the same slope with rounded edges.
 */
export type BevelTechnique = 'smooth' | 'chiselHard' | 'chiselSoft';

/**
 * Lit from `angle` and `altitude` (degrees above the plane). Highlight and shadow are separate
 * overlays; `contour` is the curve of their strength.
 */
export interface BevelStyle extends ContourShape {
    enabled: boolean;
    kind: BevelKind;
    technique: BevelTechnique;
    useGlobalLight: boolean;
    /** Percent. */
    depth: number;
    direction: 'up' | 'down';
    size: number;
    soften: number;
    angle: number;
    altitude: number;
    highlightColor: string;
    highlightMode: BlendMode;
    highlightOpacity: number;
    shadowColor: string;
    shadowMode: BlendMode;
    shadowOpacity: number;
}

/** Channels a styled layer may write to ("Advanced Blending"). */
export interface StyleChannels {
    red: boolean;
    green: boolean;
    blue: boolean;
}

/**
 * "Blend If" slider on a 0…255 scale: black and white points, each a `[start, end]` transition.
 * Always `black[0] ≤ black[1] ≤ white[0] ≤ white[1]`.
 */
export interface BlendIfRange {
    black: [number, number];
    white: [number, number];
}

export interface BlendIfChannel {
    /** By the layer's own pixels. */
    layer: BlendIfRange;
    /** By what is flattened beneath the layer. */
    underlying: BlendIfRange;
}

export type BlendIfChannelKey = 'gray' | 'red' | 'green' | 'blue';

/** All channel thresholds apply at once; their weights multiply. */
export type BlendIf = Record<BlendIfChannelKey, BlendIfChannel>;

/**
 * Drawn from the layer's alpha when flattening. `fillOpacity` (percent) fades pixels, not effects.
 * `blendInteriorAsGroup` composites overlays, satin and inner glow onto the layer first.
 */
export interface LayerStyle {
    fillOpacity: number;
    blendInteriorAsGroup: boolean;
    channels: StyleChannels;
    blendIf: BlendIf;
    dropShadow: DropShadowStyle;
    outerGlow: OuterGlowStyle;
    innerShadow: InnerShadowStyle;
    innerGlow: InnerGlowStyle;
    satin: SatinStyle;
    colorOverlay: ColorOverlayStyle;
    gradientOverlay: GradientOverlayStyle;
    patternOverlay: PatternOverlayStyle;
    stroke: StrokeStyle;
    bevel: BevelStyle;
}

export interface Layer {
    id: string;
    name: string;
    kind: LayerKind;
    visible: boolean;
    opacity: number;
    blendMode: BlendMode;
    locked: boolean;
    /** Brushes keep the layer's alpha and the eraser erases nothing; absent means `false`. */
    lockTransparency?: boolean;
    /** Move and transform tools leave the layer in place. */
    lockPosition?: boolean;
    /** Layers sharing a `linkId` move and transform together. */
    linkId?: string | null;
    canvas: OffscreenCanvas | null;
    mask: OffscreenCanvas | null;
    maskEnabled: boolean;
    maskVisible: boolean;
    /** 0–100; at 0 the mask hides nothing. Applied at flatten time; absent means 100. */
    maskDensity?: number;
    /** Mask feather radius in document pixels, applied at flatten time. */
    maskFeather?: number;
    groupId: string | null;
    /** `null` unless the layer is an adjustment layer. */
    adjustment: Correction | null;
    /** `null` unless the layer is a text layer. */
    text: TextLayerData | null;
    /** `null` unless the layer is a shape layer. */
    shape: ShapeLayerData | null;
    /** `null` unless the layer is a smart object. */
    smart: SmartObjectData | null;
    /** Absent unless the layer is a clone. */
    clone?: CloneLayerData | null;
    colorize?: ColorizeMask | null;
    /** Clipping mask: clipped to the opaque part of the nearest unclipped layer beneath. */
    clipped: boolean;
    style: LayerStyle | null;
}

export interface LayerGroup {
    id: string;
    name: string;
    visible: boolean;
    collapsed: boolean;
    opacity: number;
    blendMode: GroupBlendMode;
    /** `null` places the group at the document root. */
    parentId: string | null;
}

export interface LayerMetadata {
    kind: LayerKind;
    name: string;
    visible: boolean;
    opacity: number;
    blendMode: BlendMode;
    locked: boolean;
    lockTransparency: boolean;
    lockPosition: boolean;
    linkId: string | null;
    maskEnabled: boolean;
    maskDensity: number;
    maskFeather: number;
    clipped: boolean;
    adjustment: Correction | null;
    text: TextLayerData | null;
    shape: ShapeLayerData | null;
    smart: SmartObjectData | null;
    clone: CloneLayerData | null;
    colorize: ColorizeMask | null;
    style: LayerStyle | null;
    groupId: string | null;
}

/** A square of the layer surface before and after a history step. */
export interface TilePatch {
    x: number;
    y: number;
    before: ImageData;
    after: ImageData;
}

/** Layer surfaces on one side of a history step; `image` is `null` for a layer without raster. */
export interface LayerSurfaces {
    image: ImageData | null;
    mask: ImageData | null;
}

/**
 * `tiles` stores only touched squares, so undoing a stroke costs the stroke's area. `full` is a
 * rebuilt, created or removed layer; a `null` side means no layer there.
 */
export type LayerPixels =
    | { kind: 'unchanged' }
    | { kind: 'tiles'; image: TilePatch[]; mask: TilePatch[] }
    | { kind: 'full'; before: LayerSurfaces | null; after: LayerSurfaces | null };

export interface LayerSnapshot {
    layerId: string;
    /** Layer state after the step; read when jumping to it. */
    metadata: LayerMetadata;
    pixels: LayerPixels;
}

export interface ProjectSnapshot {
    layerOrder: string[];
    activeLayerId: string;
    canvasWidth: number;
    canvasHeight: number;
    /** See `DesignerState.geometryId`. */
    geometryId: string;
    paths: VectorPath[];
    /** `collapsed` is panel view state and is not restored on transition. */
    layerGroups: LayerGroup[];
    guides: Guide[];
    /** An edit replaces the assistant with a new object, so these are references, not copies. */
    assistants: Assistant[];
    globalLight: GlobalLight;
}

/** Key under `designer.history.actions.*` plus substitutions; the list follows language changes. */
export interface HistoryAction {
    key: string;
    values?: Record<string, string | number>;
}

/** Rectangle in document pixels. */
export interface PixelRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface HistoryActionOptions {
    /** Layers whose pixels the step rewrote entirely; empty means tiles of the active layer. */
    layerIds?: string[];
    values?: Record<string, string | number>;
    /** A step with the same key shortly after the previous one replaces it. */
    merge?: string;
}

export interface HistoryEntry {
    id: string;
    timestamp: number;
    action: HistoryAction;
    /** Layers after the step: metadata is absolute, pixels are a diff from the previous step. */
    layerSnapshots: Record<string, LayerSnapshot>;
    projectSnapshot: ProjectSnapshot;
    /** Selections are immutable, so steps share one object. */
    selection: SelectionData | null;
    /** Whether quick mask was on at the step; absent means off. */
    quickMask?: boolean;
    memoryBytes?: number;
    /** [`HistoryActionOptions.merge`] the step was recorded with. */
    mergeKey?: string;
}

/** A whole layer, not a diff against a neighbor. */
export interface SnapshotLayer {
    metadata: LayerMetadata;
    surfaces: LayerSurfaces;
    /** `layerPixelRevision` at capture time; if it still matches, pixels are not re-read. */
    revision: string;
}

/** Full document state. Eviction skips it; its buffers count toward the history memory limit. */
export interface HistorySnapshot {
    id: string;
    name: string;
    timestamp: number;
    /** Layers in stack order, bottom to top. */
    layers: Record<string, SnapshotLayer>;
    projectSnapshot: ProjectSnapshot;
    selection: SelectionData | null;
}

/** History brush source; a step is addressed by id because eviction shifts indexes. */
export type HistorySource =
    { kind: 'step'; entryId: string } | { kind: 'snapshot'; snapshotId: string };

/**
 * `missing`: that state has no such layer, or it has no raster. `size`: the document size there
 * differs, so pixels would not line up.
 */
export type HistorySourcePixels =
    { kind: 'ready'; image: OffscreenCanvas } | { kind: 'missing' } | { kind: 'size' };

/** `read` is a call so the dialog shows the color live. */
export interface ColorPickRequest {
    title: string;
    anchor: DOMRect;
    read: () => string;
    apply: (color: string) => void;
}

export interface Guide {
    id: string;
    orientation: 'horizontal' | 'vertical';
    position: number;
}

export type AssistantKind =
    'ruler' | 'parallel' | 'infinite' | 'perspective' | 'ellipse' | 'concentric' | 'focal';

/**
 * Drawing assistant, as in Krita; `points` are document coordinates. Ellipses take a center,
 * a major-axis end and a point whose distance sets the minor axis.
 */
export interface Assistant {
    id: string;
    kind: AssistantKind;
    points: Point[];
}

/** Explicit `ArrayBuffer`: with the default `ArrayBufferLike`, `new Blob` rejects it. */
export type PngBytes = Uint8Array<ArrayBuffer>;

/** A project file restored into live canvases. */
export interface ProjectDocument {
    canvasWidth: number;
    canvasHeight: number;
    layers: Layer[];
    layerGroups: LayerGroup[];
    activeLayerId: string | null;
    layerCounter: number;
    guides: Guide[];
    assistants: Assistant[];
    selection: SelectionData | null;
    samplingArea: OffscreenCanvas | null;
    savedSelections: SavedSelection[];
    paths: VectorPath[];
    globalLight: GlobalLight;
    foregroundColor: string;
    backgroundColor: string;
    /** Image the document came from; never a write target, as the project may be from elsewhere. */
    sourcePath: string | null;
}

export interface DocumentOrigin {
    /** Target of Save; `null` means Save As only. */
    imagePath: string | null;
    /** Target of Save Project; `null` prompts for a path. */
    projectPath: string | null;
    /** Whether the document is on disk as is (false for a draft). */
    saved: boolean;
}

/**
 * `paste` centers on the selection, or keeps the original place without one; `inPlace` always keeps
 * it; `into` centers on the selection under a mask of it.
 */
export type PastePlacement = 'paste' | 'inPlace' | 'into';

export interface CanvasApi {
    /** Blob URL for the UI (compare mode), freed by the caller. Commands use `getCanvasPng`. */
    getCanvasBlobUrl: () => Promise<string>;
    /** Downscaled flattened document without PNG encoding, taken next frame; `null` if none. */
    getThumbnail: () => Promise<OffscreenCanvas | null>;
    /** Flattened document; `size` scales it for export. */
    getCanvasPng: (size?: { width: number; height: number }) => Promise<PngBytes>;
    /** Applies each step's "before" side going back and "after" side going forward. */
    applyHistoryTransition: (from: number, to: number) => void;
    /** RGBA as tools sample it (`sampleAllLayers`); `null` outside the document. */
    samplePixel: (point: Point) => Uint8ClampedArray | null;
    /** The caller adds the snapshot to history. */
    captureHistorySnapshot: (name: string) => HistorySnapshot;
    /** Restores as a new history step. */
    restoreHistorySnapshot: (snapshot: HistorySnapshot) => void;
    /** Layer pixels in the history brush source (`DesignerState.historySource`). */
    historySourcePixels: (layerId: string) => HistorySourcePixels;
    saveHistoryState: (action: string, options?: HistoryActionOptions) => void;
    /** The only self-initiated selection change: records a pixel-free step if it differs. */
    commitSelection: (selection: SelectionData | null, action: string, merge?: string) => void;
    /** The step diff is built from marks; with no marks the step captures the whole layer. */
    markDirty: (rect: PixelRect, surface?: 'image' | 'mask') => void;
    /** Drops the marks of a started step if the operation never touched pixels. */
    discardStep: () => void;
    copySelection: () => void;
    pasteClipboard: (placement: PastePlacement) => void;
    /** Centered, fitted if larger than the canvas. `link` makes it a linked smart object. */
    placeImage: (
        image: CanvasImageSource,
        imageWidth: number,
        imageHeight: number,
        name: string,
        link?: string
    ) => boolean;
    cutSelection: () => void;
    deleteSelection: () => void;
    layerViaCopy: () => void;
    layerViaCut: () => void;
    invertColors: () => void;
    strokeSelection: () => void;
    copyMerged: () => void;
    /** Copy of the flattened document or of a rectangle of it. */
    snapshotDocument: (rect?: PixelRect) => OffscreenCanvas | null;
    fitToWindow: () => void;
    /** Visible part of the document in its pixels; `null` before the canvas is laid out. */
    viewport: () => PixelRect | null;
    /** Pans so the document point is at the window center. */
    centerOn: (x: number, y: number) => void;
    /** No-op without a selection. */
    zoomToSelection: () => void;
    /** Rotation key pressed: dragging rotates the view instead of using the tool. */
    beginViewRotationHold: () => void;
    /** Returns whether the canvas was dragged while the key was held. */
    endViewRotationHold: () => boolean;
    /** Resets rotation to 0° if one is in progress; returns whether it was. */
    cancelViewRotation: () => boolean;
    /** Space held: left-button drag pans the view instead of using the tool. */
    beginPanHold: () => void;
    /** A started drag continues until the button is released. */
    endPanHold: () => void;
    /** Quarter-turn rotation and flips of the whole document. */
    transformDocument: (options: {
        quarterTurns?: number;
        flipX?: boolean;
        flipY?: boolean;
    }) => void;
    /**
     * With `angle` (degrees), `rect` is in the box frame rotated around the document center.
     * Returns `false` when the frame leaves nothing of the document.
     */
    cropDocument: (
        rect: { x: number; y: number; width: number; height: number },
        angle?: number
    ) => boolean;
    /** Stretches the quad (corners clockwise from top-left) into a rectangle. */
    perspectiveCropDocument: (quad: readonly Point[]) => void;
    resampleDocument: (options: { width: number; height: number; smooth: boolean }) => void;
    /** Returns `false` when the grown canvas would exceed the image side limit. */
    rotateDocument: (options: { angle: number; smooth: boolean }) => boolean;
    loadProject: (document: ProjectDocument, origin: DocumentOrigin) => void;
    selectionFromPath: (pathId: string) => void;
    strokePath: (pathId: string) => void;
    fillPath: (pathId: string) => void;
    modifySelection: (kind: SelectionModifyKind, amount: number) => void;
    /** Local-model "Select Object" by box or point, or the main object when `null`. */
    selectObject: (prompt: ObjectPrompt, mode: SelectionMode) => Promise<void>;
    saveSelection: (name: string) => void;
    loadSelection: (id: string, mode: SelectionMode) => void;
    invertLayerMask: () => void;
    applyLayerMask: () => void;
    selectLayerMask: (mode: SelectionMode) => void;
    /** Enters or leaves quick mask as a history step. */
    toggleQuickMask: () => void;
    /** Downscaled color source for the Color Range dialog. */
    colorRangePixels: (maxSide: number) => ImageData | null;
    /** Samples under a browser-window point; `null` off the canvas or on a transparent pixel. */
    colorRangeSampleAt: (clientX: number, clientY: number) => Rgb | null;
    /** For correction eyedroppers: samples beneath `layerId`; `null` is the active layer. */
    correctionSampleAt: (layerId: string | null, clientX: number, clientY: number) => Rgb | null;
    applyColorRange: (options: ColorRangeOptions, target: ColorRangeTarget) => void;
    /** "Select and Mask"; `null` without a selection. */
    beginRefineEdge: () => RefineEdgeTargets | null;
    previewRefineEdge: (options: RefineEdgeOptions) => void;
    cancelRefineEdge: () => void;
    applyRefineEdge: (apply: RefineEdgeApply) => Promise<void>;
    beginAdjustment: () => boolean;
    previewAdjustment: (adjustment: Correction) => void;
    cancelAdjustment: () => void;
    /** A spatial filter runs off the UI thread and resolves when done. */
    commitAdjustment: (adjustment: Correction) => Promise<void>;
    /** Histograms for auto levels of layer `layerId`; `null` is the active layer. */
    adjustmentHistograms: (layerId: string | null) => ChannelHistograms | null;
    /**
     * Screen-sized flattening copy for editing an adjustment layer; raster corrections create it in
     * `beginAdjustment`. `editing` is the edited layer: everything beneath it is flattened once.
     */
    beginScreenPreview: (editing?: string) => void;
    endScreenPreview: () => void;
    /** Flattened document as a center-cropped `size × size` square. */
    squareThumbnail: (size: number) => ImageData | null;
    /** New canvas size without resampling content. */
    resizeCanvas: (options: {
        width: number;
        height: number;
        anchorX: 0 | 1 | 2;
        anchorY: 0 | 1 | 2;
    }) => void;
    selectAll: () => void;
    deselect: () => void;
    invertSelection: () => void;
    getToolContext?: () => unknown;
    /** Ends the tool press in progress as a release at its last position would. */
    settlePress: () => void;
    /**
     * Finishes the press and the tool's pending edit before the document is read for a file.
     * `false`: the tool still holds layer pixels, and the document must not be written.
     */
    settleEdits: () => Promise<boolean>;
    /** A press is in progress or the tool holds pixels lifted from a layer. */
    editInProgress: () => boolean;
    /**
     * Brings the main canvas up to date first, including a composite still waiting for its frame.
     * While the GPU flattens for display the main canvas lags. Damage keeps the update partial.
     */
    compositeContext?: () => CanvasRenderingContext2D | null;
}

/** Size in document pixels of what the tool drags; `angle` is in degrees if it rotates. */
export interface ToolMeasure {
    width: number;
    height: number;
    angle: number | null;
}

/** `requestId` cancels the operation; `progress` is the completed share. */
export interface ProcessingJob {
    requestId: number;
    progress: number;
}

export interface DesignerState {
    active: boolean;
    currentTool: ToolType;
    toolOptions: ToolOptions;

    foregroundColor: string;
    backgroundColor: string;

    selection: SelectionData | null;
    /** Selection shown as an overlay that mask tools paint on. In history, not in the project. */
    quickMask: boolean;
    isSelecting: boolean;
    /** Saved with the project. */
    savedSelections: SavedSelection[];
    /** Document paths and the active one. */
    paths: VectorPath[];
    activePathId: string | null;

    canvasWidth: number;
    canvasHeight: number;
    /** New after every resize, rotation and flip of the document. History restores it. */
    geometryId: string;
    zoom: number;
    panX: number;
    panY: number;
    /** View rotation in degrees clockwise, `(-180, 180]`; not in history or the project. */
    rotation: number;
    /** Tool-driven rotation on top of `rotation`; crop turns the document under a level box. */
    toolRotation: number;
    viewMirrored: boolean;
    /** Seamless tiling: a stroke crossing an edge wraps modulo the document size. */
    wrapAround: boolean;

    isDrawing: boolean;
    /** In document pixels; `null` outside the canvas. */
    cursor: Point | null;
    /** What the tool is dragging, for the Info palette; `null` if nothing. */
    toolMeasure: ToolMeasure | null;

    history: HistoryEntry[];
    historyIndex: number;

    /** New on every edit; history navigation restores the step's revision, so undo reverts it. */
    readonly revision: number;
    readonly hasUnsavedChanges: boolean;
    /** Paths belong to the document, not the mode: a draft is never written to the source image. */
    imagePath: string | null;
    projectPath: string | null;
    isProcessing: boolean;
    /** Long operation with progress and cancel; `null` otherwise. */
    processingJob: ProcessingJob | null;
    originalImageData: string | null;

    layers: Layer[];
    layerGroups: LayerGroup[];
    activeLayerId: string | null;
    /** Layers a layer command applies to; tools draw only into the single active layer. */
    selectedLayerIds: string[];
    /** Layer whose mask is edited instead of pixels while active. Not in history or the project. */
    maskTargetLayerId: string | null;
    /** Layers created so far; supplies the number in default names. */
    layerCounter: number;

    recentColors: string[];
    /** Where content-aware fill may sample; `null` is a window around the selection. */
    samplingArea: OffscreenCanvas | null;
    guides: Guide[];
    /** Saved in the project and part of history steps. */
    assistants: Assistant[];
    /** Replaced wholesale. */
    globalLight: GlobalLight;
    guidesVisible: boolean;
    /** Hidden assistants do not attract strokes. View state, not document. */
    assistantsVisible: boolean;
    rulersVisible: boolean;
    /** View state: not in history or the project. */
    channelVisibility: ChannelVisibility;
    /** Live set of history step and snapshot buffers; a buffer shared by both counts once. */
    historyMemoryBytes: number;
    /** Newest last. */
    historySnapshots: HistorySnapshot[];
    /** `null` is the document as opened (first step). */
    historySource: HistorySource | null;
}

/** RGB channels the canvas shows; all three is normal display. */
export interface ChannelVisibility {
    red: boolean;
    green: boolean;
    blue: boolean;
}

export function getDefaultToolOptions(): ToolOptions {
    return {
        size: 20,
        hardness: 100,
        opacity: 100,
        flow: 100,
        brushAngle: 0,
        brushRoundness: 100,
        brushSpacing: 25,
        brushScatter: 0,
        brushTip: null,
        brushDynamics: defaultBrushDynamics(),
        mixWetness: 50,
        mixLoad: 50,
        mixBlend: 50,
        mixLoadAfter: true,
        mixCleanAfter: true,
        symmetry: 'off',
        paintMode: 'normal',
        tolerance: 32,
        contiguous: true,
        antiAlias: true,
        feather: 0,
        selectionMode: 'new',
        sampleSize: 1,
        sampleAllLayers: false,
        fillGap: 0,
        fillExpand: 0,
        magneticWidth: 10,
        magneticContrast: 10,
        magneticFrequency: 57,
        gradientType: 'linear',
        gradientReverse: false,
        gradientTransparent: false,
        transformMode: 'free',
        warpColumns: 3,
        warpRows: 3,
        puppetDensity: 'normal',
        puppetShowMesh: true,
        contentAwareAmount: 100,
        contentAwareProtect: '',
        contentAwareSkin: false,
        cropAngle: 0,
        cropStraighten: false,
        quickSelectMode: 'color',
        shapeFill: false,
        shapeStroke: true,
        shapeSides: 6,
        stampAligned: true,
        stampSource: null,
        dodgeBurnRange: 'midtones',
        exposure: 50,
        spongeMode: 'saturate',
        contentMoveMode: 'move',
        contentMoveStructure: 4,
        contentMoveColor: 0,
        contentMoveTransform: false,
        redEyeThreshold: 50,
        liquifyMode: 'push',
        liquifyStrength: 50,
        assistantKind: 'ruler',
        textFont: 'Arial',
        textSize: 32,
        textBold: false,
        textItalic: false,
        textUnderline: false,
        textStrikethrough: false,
        textAlign: 'left',
        textLetterSpacing: 0,
        textOutlineWidth: 0,
        textOutlineColor: '#000000',
        textShadow: false,
        textShadowColor: '#000000',
        textShadowBlur: 4
    };
}
