import type { IconName } from '#lib/icons.js';
import type { ToolOptions, ToolType } from '#lib/types/designer.js';
import type { DesignerShortcutSettings } from '#lib/types/settings.js';

/** Top bar option; the id is a `ToolOptions` field except grouped `text`, `shape` and `arrange`. */
export type ToolOptionId =
    | 'arrange'
    | 'selectionMode'
    | 'size'
    | 'hardness'
    | 'opacity'
    | 'flow'
    | 'brushShape'
    | 'symmetry'
    | 'quickShape'
    | 'paintMode'
    | 'tolerance'
    | 'contiguous'
    | 'antiAlias'
    | 'feather'
    | 'gradientType'
    | 'gradientReverse'
    | 'gradientTransparent'
    | 'transformMode'
    | 'warpGrid'
    | 'puppetDensity'
    | 'puppetShowMesh'
    | 'contentAwareAmount'
    | 'contentAwareProtect'
    | 'contentAwareSkin'
    | 'cropStraighten'
    | 'cropAngle'
    | 'quickSelectMode'
    | 'stampAligned'
    | 'dodgeBurn'
    | 'spongeMode'
    | 'contentMoveMode'
    | 'contentMoveStructure'
    | 'contentMoveColor'
    | 'contentMoveTransform'
    | 'sampleSize'
    | 'sampleAllLayers'
    | 'fillGap'
    | 'fillExpand'
    | 'magneticWidth'
    | 'magneticContrast'
    | 'magneticFrequency'
    | 'redEyeThreshold'
    | 'liquifyMode'
    | 'liquifyStrength'
    | 'mix'
    | 'assistantKind'
    | 'snapToAssistants'
    | 'shape'
    | 'text';

/** Everything the UI knows about one tool. */
export interface ToolDef {
    labelKey: string;
    icon: IconName;
    /** Top bar options; an empty list means none. */
    options: ToolOptionId[];
    /** Shortcut setting; absent for tools invoked only from the panel. */
    shortcut?: keyof DesignerShortcutSettings;
    /** Toolbar section; without one the tool has no toolbar button. */
    section?: string;
    /** Toolbar button shared with neighboring tools. */
    group?: string;
    /** Shows the brush-radius ring and honors stroke smoothing. */
    brushCursor?: boolean;
    /** Strokes snap to drawing assistants; the canvas does the snapping, not the tool. */
    followsAssistants?: boolean;
    /** Scrolls the canvas when a drag leaves the window edge. */
    autoScroll?: boolean;
    /** Edits active layer pixels; a vector layer is first offered for rasterizing. */
    paintsPixels?: boolean;
}

/** The single tool table; labels, icons, options, shortcuts and toolbar buttons derive from it. */
export const TOOL_DEFS = {
    move: {
        labelKey: 'designer.tools.move',
        icon: 'toolMove',
        options: ['arrange'],
        shortcut: 'toolMove',
        section: 'select'
    },
    'select-rectangle': {
        labelKey: 'designer.tools.rectangleSelect',
        icon: 'toolRect',
        options: ['selectionMode', 'feather', 'antiAlias'],
        shortcut: 'toolSelectRectangle',
        section: 'select',
        group: 'marquee',
        autoScroll: true
    },
    'select-ellipse': {
        labelKey: 'designer.tools.ellipseSelect',
        icon: 'toolEllipse',
        options: ['selectionMode', 'feather', 'antiAlias'],
        shortcut: 'toolSelectEllipse',
        section: 'select',
        group: 'marquee',
        autoScroll: true
    },
    lasso: {
        labelKey: 'designer.tools.lasso',
        icon: 'toolLasso',
        options: ['selectionMode', 'feather', 'antiAlias'],
        shortcut: 'toolLasso',
        section: 'select',
        group: 'lasso',
        autoScroll: true
    },
    'polygon-lasso': {
        labelKey: 'designer.tools.polygonLasso',
        icon: 'toolPolygonLasso',
        options: ['selectionMode', 'feather', 'antiAlias'],
        shortcut: 'toolPolygonLasso',
        section: 'select',
        group: 'lasso',
        autoScroll: true
    },
    'magnetic-lasso': {
        labelKey: 'designer.tools.magneticLasso',
        icon: 'toolMagneticLasso',
        options: [
            'selectionMode',
            'feather',
            'antiAlias',
            'magneticWidth',
            'magneticContrast',
            'magneticFrequency',
            'sampleAllLayers'
        ],
        shortcut: 'toolMagneticLasso',
        section: 'select',
        group: 'lasso',
        autoScroll: true
    },
    'selection-brush': {
        labelKey: 'designer.tools.selectionBrush',
        icon: 'toolSelectionBrush',
        options: ['selectionMode', 'size', 'hardness', 'feather', 'antiAlias'],
        section: 'select',
        group: 'lasso',
        brushCursor: true,
        autoScroll: true
    },
    'magic-wand': {
        labelKey: 'designer.tools.magicWand',
        icon: 'toolWand',
        options: [
            'selectionMode',
            'tolerance',
            'contiguous',
            'antiAlias',
            'feather',
            'sampleAllLayers'
        ],
        shortcut: 'toolMagicWand',
        section: 'select',
        group: 'wand',
        autoScroll: true
    },
    'quick-select': {
        labelKey: 'designer.tools.quickSelect',
        icon: 'toolQuickSelect',
        options: [
            'quickSelectMode',
            'selectionMode',
            'size',
            'tolerance',
            'antiAlias',
            'sampleAllLayers'
        ],
        shortcut: 'toolQuickSelect',
        section: 'select',
        group: 'wand',
        brushCursor: true,
        autoScroll: true
    },
    crop: {
        labelKey: 'designer.tools.crop',
        icon: 'toolCrop',
        options: ['cropStraighten', 'cropAngle'],
        shortcut: 'toolCrop',
        section: 'select',
        group: 'crop',
        autoScroll: true
    },
    'perspective-crop': {
        labelKey: 'designer.tools.perspectiveCrop',
        icon: 'toolPerspectiveCrop',
        options: [],
        section: 'select',
        group: 'crop',
        autoScroll: true
    },

    eyedropper: {
        labelKey: 'designer.tools.eyedropper',
        icon: 'toolEyedropper',
        options: ['sampleSize'],
        shortcut: 'toolEyedropper',
        section: 'paint'
    },
    brush: {
        labelKey: 'designer.tools.brush',
        paintsPixels: true,
        icon: 'toolBrush',
        options: [
            'paintMode',
            'size',
            'hardness',
            'opacity',
            'flow',
            'brushShape',
            'symmetry',
            'quickShape'
        ],
        shortcut: 'toolBrush',
        section: 'paint',
        group: 'brush',
        brushCursor: true,
        followsAssistants: true
    },
    pencil: {
        labelKey: 'designer.tools.pencil',
        paintsPixels: true,
        icon: 'toolPencil',
        options: ['paintMode', 'size', 'opacity', 'flow', 'brushShape', 'symmetry', 'quickShape'],
        shortcut: 'toolPencil',
        section: 'paint',
        group: 'brush',
        brushCursor: true,
        followsAssistants: true
    },
    'color-replace': {
        labelKey: 'designer.tools.colorReplace',
        paintsPixels: true,
        icon: 'toolColorReplace',
        options: ['size', 'hardness', 'opacity', 'flow'],
        section: 'paint',
        group: 'brush',
        brushCursor: true,
        followsAssistants: true
    },
    'mix-brush': {
        labelKey: 'designer.tools.mixBrush',
        paintsPixels: true,
        icon: 'toolMixBrush',
        options: ['size', 'hardness', 'flow', 'mix', 'brushShape', 'sampleAllLayers'],
        section: 'paint',
        group: 'brush',
        brushCursor: true,
        followsAssistants: true
    },
    stamp: {
        labelKey: 'designer.tools.stamp',
        paintsPixels: true,
        icon: 'toolStamp',
        options: ['size', 'hardness', 'opacity', 'flow', 'stampAligned', 'brushShape'],
        shortcut: 'toolStamp',
        section: 'paint',
        brushCursor: true,
        followsAssistants: true
    },
    'history-brush': {
        labelKey: 'designer.tools.historyBrush',
        paintsPixels: true,
        icon: 'toolHistoryBrush',
        options: ['size', 'hardness', 'opacity', 'flow', 'brushShape'],
        shortcut: 'toolHistoryBrush',
        section: 'paint',
        brushCursor: true,
        followsAssistants: true
    },
    'healing-brush': {
        labelKey: 'designer.tools.healingBrush',
        paintsPixels: true,
        icon: 'toolHealingBrush',
        options: ['size', 'opacity'],
        shortcut: 'toolHealingBrush',
        section: 'paint',
        group: 'healing',
        brushCursor: true,
        followsAssistants: true
    },
    // Hard edge: a pixel under the stroke is either removed or not.
    remove: {
        labelKey: 'designer.tools.remove',
        paintsPixels: true,
        icon: 'toolRemove',
        options: ['size', 'sampleAllLayers'],
        section: 'paint',
        group: 'healing',
        brushCursor: true
    },
    patch: {
        labelKey: 'designer.tools.patch',
        paintsPixels: true,
        icon: 'toolPatch',
        options: ['size', 'hardness', 'opacity', 'flow', 'stampAligned', 'brushShape'],
        section: 'paint',
        group: 'healing',
        brushCursor: true
    },
    'content-aware-move': {
        labelKey: 'designer.tools.contentAwareMove',
        paintsPixels: true,
        icon: 'toolContentAwareMove',
        options: [
            'contentMoveMode',
            'contentMoveStructure',
            'contentMoveColor',
            'contentMoveTransform'
        ],
        section: 'paint',
        group: 'healing',
        autoScroll: true
    },
    eraser: {
        labelKey: 'designer.tools.eraser',
        paintsPixels: true,
        icon: 'toolEraser',
        options: ['size', 'hardness', 'opacity', 'flow', 'brushShape', 'symmetry', 'quickShape'],
        shortcut: 'toolEraser',
        section: 'paint',
        group: 'eraser',
        brushCursor: true,
        followsAssistants: true
    },
    'bg-eraser': {
        labelKey: 'designer.tools.bgEraser',
        paintsPixels: true,
        icon: 'toolBgEraser',
        options: ['size', 'tolerance'],
        section: 'paint',
        group: 'eraser',
        brushCursor: true,
        followsAssistants: true
    },
    'magic-eraser': {
        labelKey: 'designer.tools.magicEraser',
        paintsPixels: true,
        icon: 'toolMagicEraser',
        options: ['tolerance', 'contiguous', 'sampleAllLayers'],
        section: 'paint',
        group: 'eraser',
        brushCursor: true
    },
    fill: {
        labelKey: 'designer.tools.fill',
        paintsPixels: true,
        icon: 'toolFill',
        options: ['tolerance', 'fillGap', 'fillExpand', 'contiguous', 'sampleAllLayers'],
        shortcut: 'toolFill',
        section: 'paint',
        group: 'fill'
    },
    gradient: {
        labelKey: 'designer.tools.gradient',
        paintsPixels: true,
        icon: 'toolGradient',
        options: ['gradientType', 'opacity', 'gradientReverse', 'gradientTransparent'],
        shortcut: 'toolGradient',
        section: 'paint',
        group: 'fill'
    },
    // Hard edge: the area is either allowed or not, with no partial values.
    'sampling-brush': {
        labelKey: 'designer.tools.samplingBrush',
        icon: 'toolSamplingBrush',
        options: ['size'],
        section: 'paint',
        group: 'fill',
        brushCursor: true
    },

    blur: {
        labelKey: 'designer.tools.blur',
        paintsPixels: true,
        icon: 'toolBlur',
        options: ['size', 'hardness', 'opacity'],
        shortcut: 'toolBlur',
        section: 'retouch',
        group: 'focus',
        brushCursor: true,
        followsAssistants: true
    },
    sharpen: {
        labelKey: 'designer.tools.sharpen',
        paintsPixels: true,
        icon: 'toolSharpen',
        options: ['size', 'hardness', 'opacity'],
        shortcut: 'toolSharpen',
        section: 'retouch',
        group: 'focus',
        brushCursor: true,
        followsAssistants: true
    },
    smudge: {
        labelKey: 'designer.tools.smudge',
        paintsPixels: true,
        icon: 'toolSmudge',
        options: ['size', 'hardness', 'opacity'],
        section: 'retouch',
        group: 'focus',
        brushCursor: true,
        followsAssistants: true
    },
    liquify: {
        labelKey: 'designer.tools.liquify',
        paintsPixels: true,
        icon: 'toolLiquify',
        options: ['size', 'liquifyMode', 'liquifyStrength'],
        section: 'retouch',
        group: 'focus',
        brushCursor: true
    },
    dodge: {
        labelKey: 'designer.tools.dodge',
        paintsPixels: true,
        icon: 'toolDodge',
        options: ['size', 'hardness', 'dodgeBurn'],
        shortcut: 'toolDodge',
        section: 'retouch',
        group: 'tone',
        brushCursor: true,
        followsAssistants: true
    },
    burn: {
        labelKey: 'designer.tools.burn',
        paintsPixels: true,
        icon: 'toolBurn',
        options: ['size', 'hardness', 'dodgeBurn'],
        section: 'retouch',
        group: 'tone',
        brushCursor: true,
        followsAssistants: true
    },
    sponge: {
        labelKey: 'designer.tools.sponge',
        paintsPixels: true,
        icon: 'toolSponge',
        options: ['size', 'hardness', 'spongeMode', 'flow', 'opacity'],
        section: 'retouch',
        group: 'tone',
        brushCursor: true,
        followsAssistants: true
    },
    'red-eye': {
        labelKey: 'designer.tools.redEye',
        paintsPixels: true,
        icon: 'toolRedEye',
        options: ['size', 'redEyeThreshold'],
        shortcut: 'toolRedEye',
        section: 'retouch'
    },

    pen: {
        labelKey: 'designer.tools.pen',
        icon: 'toolPen',
        options: [],
        section: 'vector'
    },
    text: {
        labelKey: 'designer.tools.text',
        icon: 'toolText',
        options: ['text'],
        shortcut: 'toolText',
        section: 'vector'
    },
    'shape-rectangle': {
        labelKey: 'designer.tools.shapeRectangle',
        icon: 'toolShapeRect',
        options: ['size', 'opacity', 'shape'],
        shortcut: 'toolShapeRectangle',
        section: 'vector',
        group: 'shape'
    },
    'shape-ellipse': {
        labelKey: 'designer.tools.shapeEllipse',
        icon: 'toolShapeEllipse',
        options: ['size', 'opacity', 'shape'],
        section: 'vector',
        group: 'shape'
    },
    'shape-triangle': {
        labelKey: 'designer.tools.shapeTriangle',
        icon: 'toolShapeTriangle',
        options: ['size', 'opacity', 'shape'],
        section: 'vector',
        group: 'shape'
    },
    'shape-polygon': {
        labelKey: 'designer.tools.shapePolygon',
        icon: 'toolShapePolygon',
        options: ['size', 'opacity', 'shape'],
        section: 'vector',
        group: 'shape'
    },
    'shape-star': {
        labelKey: 'designer.tools.shapeStar',
        icon: 'toolShapeStar',
        options: ['size', 'opacity', 'shape'],
        section: 'vector',
        group: 'shape'
    },
    'shape-line': {
        labelKey: 'designer.tools.shapeLine',
        icon: 'toolShapeLine',
        options: ['size', 'opacity'],
        section: 'vector',
        group: 'shape'
    },

    hand: {
        labelKey: 'designer.tools.hand',
        icon: 'toolHand',
        options: [],
        shortcut: 'toolHand',
        section: 'view'
    },
    zoom: {
        labelKey: 'designer.tools.zoom',
        icon: 'toolZoom',
        options: [],
        shortcut: 'toolZoom',
        section: 'view'
    },
    assistant: {
        labelKey: 'designer.tools.assistant',
        icon: 'toolAssistant',
        options: ['assistantKind', 'snapToAssistants'],
        section: 'view'
    },

    rotate: {
        labelKey: 'designer.tools.rotate',
        icon: 'rotateRight',
        options: []
    },
    flip: {
        labelKey: 'designer.tools.flip',
        icon: 'flipHorizontal',
        options: []
    },
    transform: {
        labelKey: 'designer.tools.transform',
        icon: 'transformFree',
        options: [
            'transformMode',
            'warpGrid',
            'puppetDensity',
            'puppetShowMesh',
            'contentAwareAmount',
            'contentAwareProtect',
            'contentAwareSkin'
        ]
    }
} satisfies Record<ToolType, ToolDef>;

const defs: Record<ToolType, ToolDef> = TOOL_DEFS;
const entries = Object.entries(defs) as [ToolType, ToolDef][];

export const TOOL_LABEL_KEYS: Record<ToolType, string> = Object.fromEntries(
    entries.map(([type, def]) => [type, def.labelKey])
) as Record<ToolType, string>;

export const TOOL_ICONS: Record<ToolType, IconName> = Object.fromEntries(
    entries.map(([type, def]) => [type, def.icon])
) as Record<ToolType, IconName>;

export const TOOL_OPTIONS: Record<ToolType, ToolOptionId[]> = Object.fromEntries(
    entries.map(([type, def]) => [type, def.options])
) as Record<ToolType, ToolOptionId[]>;

/** Options meaningless in object mode, where the model sees the flattened document only. */
const OBJECT_MODE_HIDDEN: ReadonlySet<ToolOptionId> = new Set([
    'size',
    'tolerance',
    'sampleAllLayers'
]);

/** Transform options that exist only in their own mode. */
const TRANSFORM_MODE_OPTIONS: Partial<Record<ToolOptionId, ToolOptions['transformMode']>> = {
    warpGrid: 'warp',
    puppetDensity: 'puppet',
    puppetShowMesh: 'puppet',
    contentAwareAmount: 'contentAware',
    contentAwareProtect: 'contentAware',
    contentAwareSkin: 'contentAware'
};

/** Tool options shown in the bar for the tool's current mode. */
export function shownToolOptions(tool: ToolType, options: ToolOptions): ToolOptionId[] {
    const all = TOOL_OPTIONS[tool];
    if (tool === 'transform') {
        return all.filter(
            (id) => (TRANSFORM_MODE_OPTIONS[id] ?? options.transformMode) === options.transformMode
        );
    }
    if (tool !== 'quick-select' || options.quickSelectMode !== 'object') return all;
    return all.filter((id) => !OBJECT_MODE_HIDDEN.has(id));
}

/** Tools with a brush-radius ring, which also get smoothing and snapping. */
export const BRUSH_CURSOR_TOOLS: ReadonlySet<ToolType> = new Set(
    entries.filter(([, def]) => def.brushCursor).map(([type]) => type)
);

export const PIXEL_TOOLS: ReadonlySet<ToolType> = new Set(
    entries.filter(([, def]) => def.paintsPixels).map(([type]) => type)
);

export const ASSISTANT_TOOLS: ReadonlySet<ToolType> = new Set(
    entries.filter(([, def]) => def.followsAssistants).map(([type]) => type)
);

export const AUTO_SCROLL_TOOLS: ReadonlySet<ToolType> = new Set(
    entries.filter(([, def]) => def.autoScroll).map(([type]) => type)
);

export type ToolGroup = ToolType[] | 'separator';

/** Toolbar buttons in order: tools with one `group` share a button; a new section adds a gap. */
export const TOOL_GROUPS: ToolGroup[] = (() => {
    const groups: ToolGroup[] = [];
    let section: string | null = null;
    let group: string | null = null;

    for (const [type, def] of entries) {
        if (!def.section) continue;
        if (section !== null && def.section !== section) groups.push('separator');
        const last = groups.at(-1);
        if (def.group && def.group === group && Array.isArray(last)) last.push(type);
        else groups.push([type]);
        section = def.section;
        group = def.group ?? null;
    }
    return groups;
})();

/** Tool shortcut from settings; an empty string means unassigned. */
export function toolShortcut(
    shortcuts: DesignerShortcutSettings,
    tool: ToolType
): string | undefined {
    const key = defs[tool].shortcut;
    if (!key) return undefined;
    return shortcuts[key] || undefined;
}

/**
 * Next tool of a button on Shift plus its letter, the unmodified shortcut of any of its tools.
 * Call after [`toolForShortcut`], since an explicit shortcut outranks cycling.
 */
export function cycledToolForShortcut(
    shortcuts: DesignerShortcutSettings,
    current: ToolType,
    matches: (shortcut: string) => boolean
): ToolType | undefined {
    for (const group of TOOL_GROUPS) {
        if (group === 'separator' || group.length < 2) continue;
        const keyed = group.find((tool) => {
            const shortcut = toolShortcut(shortcuts, tool);
            return (
                shortcut !== undefined && !shortcut.includes('+') && matches(`Shift+${shortcut}`)
            );
        });
        if (!keyed) continue;
        const index = group.indexOf(current);
        return index === -1 ? keyed : group[(index + 1) % group.length];
    }
    return undefined;
}

/** Tool assigned to the shortcut, or `undefined`. */
export function toolForShortcut(
    shortcuts: DesignerShortcutSettings,
    matches: (shortcut: string) => boolean
): ToolType | undefined {
    for (const [type, def] of entries) {
        if (!def.shortcut) continue;
        const shortcut = shortcuts[def.shortcut];
        if (shortcut && matches(shortcut)) return type;
    }
    return undefined;
}
