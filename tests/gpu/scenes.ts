import { designerStore } from '#lib/stores/designer.svelte.js';
import {
    getDefaultToolOptions,
    type BlendMode,
    type Layer,
    type LayerStyle
} from '#lib/types/designer.js';
import { newShape } from '#lib/components/designer/vectorOptions.js';
import { newSmartFilter, newSmartObject } from '#lib/components/designer/smartObjects.js';
import { DEFAULT_LAYER_STYLE } from '#lib/components/designer/layerStyleFormat.js';
import { defaultCorrection, type Correction } from '#lib/components/designer/corrections.js';
import { neutralHueRanges, type Adjustment } from '#lib/components/designer/adjustments/types.js';
import type { CameraRawSettings } from '#lib/components/designer/filters/types.js';
import { bumpAllLayerPixels } from '#lib/components/designer/pixelRevisions.js';

/** Scene pixels use deterministic noise, so a frame is identical on any machine. */
export interface Scene {
    name: string;
    /**
     * Timing scene at 6000×4000. The comparison is only printed: rounding accumulates over
     * twenty layers, so a one-step tolerance does not apply.
     */
    bench?: boolean;
    /**
     * Fraction of channels allowed beyond the tolerance. Only for darker/lighter color: at
     * equal luminance the canvas decides by `double` rounding.
     */
    tolerated?: number;
    /** A unit falling back to the CPU fails the scene. */
    onGpu?: boolean;
    build(width: number, height: number): void;
    damagedLayer?(): string;
    /**
     * Video memory limit one and a half layers below a full build: the frame composites with
     * all layers clipped, and a partial build has to evict.
     */
    tightMemory?: boolean;
}

function hash(x: number, y: number, salt: number): number {
    let h = (x * 374761393 + y * 668265263 + salt * 2246822519) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function photo(width: number, height: number): OffscreenCanvas {
    const image = new ImageData(width, height);
    const data = image.data;
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const grain = hash(x, y, 1) * 24 - 12;
            data[i] = 40 + (x / width) * 180 + grain;
            data[i + 1] = 60 + (y / height) * 140 + grain;
            data[i + 2] = 170 - (x / width) * 90 + Math.sin(x / 37 + y / 53) * 30;
            data[i + 3] = 255;
        }
    }
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d')?.putImageData(image, 0, 0);
    return canvas;
}

function start(width: number, height: number): string {
    designerStore.activate('', width, height);
    designerStore.initLayers(width, height, photo(width, height), 'bg');
    bumpAllLayerPixels();
    return designerStore.state.activeLayerId ?? '';
}

function activeLayer(): Layer {
    const id = designerStore.state.activeLayerId;
    const layer = designerStore.state.layers.find((item) => item.id === id);
    if (!layer) throw new Error('no active layer');
    return layer;
}

function paintEllipse(
    layer: Layer,
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    color: string,
    alpha = 1
): void {
    const ctx = layer.canvas?.getContext('2d');
    if (!ctx) return;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
}

function paintMask(layer: Layer, width: number, height: number): void {
    designerStore.addLayerMask(layer.id);
    const mask = designerStore.state.layers.find((item) => item.id === layer.id)?.mask;
    const ctx = mask?.getContext('2d');
    if (!ctx) return;
    const gradient = ctx.createLinearGradient(0, 0, width, 0);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(1, 'rgba(255,255,255,0.1)');
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, width, height);
}

function addPixels(name: string): Layer {
    designerStore.addLayer(name);
    return activeLayer();
}

function addCorrection(correction: Correction, name: string): Layer {
    designerStore.addAdjustmentLayer(correction, name);
    return activeLayer();
}

function curves(): Adjustment {
    const base = defaultCorrection('curves') as Extract<Adjustment, { kind: 'curves' }>;
    return {
        ...base,
        channels: {
            ...base.channels,
            rgb: [
                { input: 0, output: 0 },
                { input: 64, output: 40 },
                { input: 190, output: 220 },
                { input: 255, output: 255 }
            ],
            red: [
                { input: 0, output: 10 },
                { input: 255, output: 240 }
            ]
        }
    };
}

function innerStyle(): LayerStyle {
    const style = structuredClone(DEFAULT_LAYER_STYLE);
    style.innerShadow.enabled = true;
    style.innerGlow.enabled = true;
    style.satin.enabled = true;
    style.colorOverlay.enabled = true;
    style.colorOverlay.opacity = 30;
    style.gradientOverlay.enabled = true;
    style.gradientOverlay.opacity = 40;
    style.patternOverlay.enabled = true;
    style.patternOverlay.opacity = 20;
    style.stroke.enabled = true;
    style.stroke.position = 'inside';
    style.bevel.enabled = true;
    return style;
}

/** An opaque and a translucent ellipse exercise both the edge and shape translucency. */
function styledLayer(
    width: number,
    height: number,
    edit: (style: LayerStyle) => void,
    name = 'styled'
): Layer {
    const layer = addPixels(name);
    paintEllipse(layer, width * 0.45, height * 0.5, width * 0.25, height * 0.3, '#d08040');
    paintEllipse(layer, width * 0.7, height * 0.4, width * 0.12, height * 0.2, '#4080e0', 0.5);
    const style = structuredClone(DEFAULT_LAYER_STYLE);
    edit(style);
    designerStore.setLayerStyle(layer.id, style);
    return layer;
}

function startHalfClear(width: number, height: number): void {
    start(width, height);
    designerStore.state.layers[0].canvas?.getContext('2d')?.clearRect(0, 0, width / 2, height / 2);
}

function styleScene(
    name: string,
    edit: (style: LayerStyle) => void,
    layer: (layer: Layer) => void = () => {},
    onGpu = true
): Scene {
    return {
        name: `style-${name}`,
        onGpu,
        build(width, height) {
            startHalfClear(width, height);
            layer(styledLayer(width, height, edit));
        }
    };
}

const STYLE_SCENES: Scene[] = [
    styleScene(
        'overlays-fill',
        (style) => {
            style.fillOpacity = 50;
            Object.assign(style.colorOverlay, {
                enabled: true,
                blendMode: 'multiply',
                opacity: 50,
                color: '#30c0a0'
            });
            Object.assign(style.gradientOverlay, {
                enabled: true,
                blendMode: 'screen',
                opacity: 60,
                kind: 'radial',
                angle: 30,
                reverse: true
            });
            Object.assign(style.patternOverlay, {
                enabled: true,
                blendMode: 'overlay',
                opacity: 40,
                scale: 250
            });
        },
        (layer) => designerStore.setLayerOpacity(layer.id, 80)
    ),
    styleScene(
        'overlays-group',
        (style) => {
            style.fillOpacity = 0;
            style.blendInteriorAsGroup = true;
            Object.assign(style.colorOverlay, { enabled: true, color: '#e04050' });
            Object.assign(style.gradientOverlay, {
                enabled: true,
                opacity: 50,
                kind: 'angle',
                angle: 75
            });
        },
        (layer) => designerStore.setLayerBlendMode(layer.id, 'multiply')
    ),
    ...(['linear', 'reflected', 'diamond'] as const).map((kind) =>
        styleScene(`gradient-${kind}`, (style) => {
            Object.assign(style.gradientOverlay, {
                enabled: true,
                opacity: 90,
                kind,
                angle: 120,
                scale: 70
            });
        })
    ),
    styleScene(
        'stroke-outside-gradient',
        (style) => {
            Object.assign(style.stroke, {
                enabled: true,
                width: 6,
                position: 'outside',
                fill: 'gradient',
                opacity: 80
            });
        },
        (layer) => designerStore.setLayerBlendMode(layer.id, 'screen')
    ),
    styleScene('stroke-center-pattern', (style) => {
        style.fillOpacity = 70;
        Object.assign(style.stroke, {
            enabled: true,
            width: 5,
            position: 'center',
            fill: 'pattern',
            patternScale: 300,
            blendMode: 'hard-light'
        });
    }),
    styleScene('stroke-inside', (style) => {
        Object.assign(style.stroke, {
            enabled: true,
            width: 4,
            position: 'inside',
            color: '#2040f0',
            blendMode: 'linear-burn',
            opacity: 70
        });
    }),
    styleScene('shadow-glow', (style) => {
        style.fillOpacity = 60;
        Object.assign(style.dropShadow, {
            enabled: true,
            size: 8,
            distance: 6,
            spread: 20,
            noise: 20,
            contour: 'cone',
            antiAliased: true
        });
        Object.assign(style.outerGlow, {
            enabled: true,
            size: 10,
            range: 70,
            spread: 10,
            contour: 'gaussian'
        });
    }),
    styleScene(
        'outer-canvas',
        (style) => {
            Object.assign(style.dropShadow, { enabled: true, size: 7, distance: 6, spread: 10 });
            Object.assign(style.outerGlow, { enabled: true, size: 5, blendMode: 'linear-dodge' });
            Object.assign(style.stroke, { enabled: true, width: 3, opacity: 80 });
        },
        (layer) => designerStore.setLayerOpacity(layer.id, 75),
        false
    ),
    styleScene(
        'shadow-no-knockout',
        (style) => {
            style.fillOpacity = 40;
            Object.assign(style.dropShadow, {
                enabled: true,
                knockout: false,
                size: 6,
                distance: 9,
                color: '#600020'
            });
        },
        (layer) => designerStore.setLayerOpacity(layer.id, 70)
    ),
    styleScene('inner', (style) => {
        Object.assign(style.innerShadow, {
            enabled: true,
            choke: 20,
            noise: 10,
            size: 7,
            contour: 'halfRound'
        });
        Object.assign(style.innerGlow, {
            enabled: true,
            source: 'center',
            range: 40,
            size: 9,
            noise: 15
        });
        Object.assign(style.satin, { enabled: true, contour: 'ring', antiAliased: true });
    }),
    ...(
        [
            ['smooth', 'inner', 'up'],
            ['smooth', 'outer', 'down'],
            ['chiselHard', 'emboss', 'up'],
            ['chiselSoft', 'pillow', 'down']
        ] as const
    ).map(([technique, kind, direction]) =>
        styleScene(`bevel-${technique}-${kind}`, (style) => {
            Object.assign(style.bevel, {
                enabled: true,
                technique,
                kind,
                direction,
                size: 7,
                soften: 2,
                contour: 'cone'
            });
        })
    ),
    styleScene(
        'blend-if-channels',
        (style) => {
            style.blendIf.gray.layer = { black: [20, 60], white: [255, 255] };
            style.blendIf.red.underlying = { black: [0, 0], white: [180, 230] };
            style.channels.green = false;
            Object.assign(style.colorOverlay, { enabled: true, opacity: 60 });
            Object.assign(style.outerGlow, { enabled: true, size: 6 });
        },
        (layer) => designerStore.setLayerBlendMode(layer.id, 'overlay')
    ),
    styleScene(
        'dissolve',
        (style) => {
            style.fillOpacity = 60;
            Object.assign(style.innerGlow, { enabled: true, blendMode: 'dissolve', size: 8 });
            Object.assign(style.outerGlow, { enabled: true, blendMode: 'dissolve', size: 8 });
        },
        (layer) => {
            designerStore.setLayerBlendMode(layer.id, 'dissolve');
            designerStore.setLayerOpacity(layer.id, 70);
        }
    ),
    styleScene('effect-modes', (style) => {
        Object.assign(style.colorOverlay, {
            enabled: true,
            blendMode: 'luminosity',
            opacity: 70,
            color: '#a0d020'
        });
        Object.assign(style.innerGlow, { enabled: true, blendMode: 'vivid-light', size: 6 });
        Object.assign(style.dropShadow, { enabled: true, blendMode: 'linear-burn' });
        Object.assign(style.stroke, {
            enabled: true,
            blendMode: 'color',
            position: 'center',
            color: '#20a0ff'
        });
    }),
    {
        name: 'style-masked',
        onGpu: true,
        build(width, height) {
            startHalfClear(width, height);
            const layer = styledLayer(width, height, (style) => {
                Object.assign(style.dropShadow, { enabled: true, size: 6 });
                Object.assign(style.stroke, { enabled: true, position: 'inside' });
                Object.assign(style.colorOverlay, { enabled: true, opacity: 40 });
            });
            paintMask(layer, width, height);
        }
    },
    {
        name: 'style-clipped',
        onGpu: true,
        build(width, height) {
            startHalfClear(width, height);
            const base = addPixels('base');
            paintEllipse(base, width * 0.5, height * 0.5, width * 0.3, height * 0.35, '#e0e0e0');
            const layer = styledLayer(width, height, (style) => {
                Object.assign(style.dropShadow, { enabled: true, size: 6, distance: 8 });
                Object.assign(style.stroke, { enabled: true, width: 4 });
                Object.assign(style.colorOverlay, { enabled: true, opacity: 50 });
            });
            designerStore.toggleLayerClipped(layer.id);
            designerStore.setLayerBlendMode(layer.id, 'overlay');
        }
    },
    {
        name: 'style-clip-base',
        onGpu: true,
        build(width, height) {
            startHalfClear(width, height);
            const base = styledLayer(
                width,
                height,
                (style) => {
                    style.fillOpacity = 70;
                    Object.assign(style.dropShadow, { enabled: true, size: 6 });
                    Object.assign(style.innerShadow, { enabled: true });
                    Object.assign(style.stroke, { enabled: true, position: 'center' });
                },
                'base'
            );
            designerStore.setLayerOpacity(base.id, 85);
            const tone = addCorrection({ kind: 'invert' }, 'tone');
            designerStore.toggleLayerClipped(tone.id);
            const top = addPixels('top');
            paintEllipse(top, width * 0.55, height * 0.45, width * 0.2, height * 0.2, '#30c060');
            designerStore.toggleLayerClipped(top.id);
            designerStore.setLayerBlendMode(top.id, 'multiply');
        }
    },
    {
        name: 'style-clip-base-plain-body',
        onGpu: true,
        build(width, height) {
            startHalfClear(width, height);
            const base = styledLayer(
                width,
                height,
                (style) => {
                    Object.assign(style.dropShadow, { enabled: true, size: 6 });
                },
                'base'
            );
            designerStore.setLayerBlendMode(base.id, 'screen');
            designerStore.toggleLayerClipped(addCorrection(curves(), 'tone').id);
            const top = addPixels('top');
            paintEllipse(top, width * 0.55, height * 0.45, width * 0.2, height * 0.2, '#30c060');
            designerStore.toggleLayerClipped(top.id);
        }
    },
    {
        name: 'style-wide-at-edge',
        onGpu: true,
        build(width, height) {
            startHalfClear(width, height);
            const layer = styledLayer(width, height, (style) => {
                Object.assign(style.dropShadow, {
                    enabled: true,
                    size: 40,
                    spread: 50,
                    distance: 23,
                    angle: 37,
                    useGlobalLight: false,
                    contour: 'cone'
                });
                Object.assign(style.outerGlow, { enabled: true, size: 1, spread: 100 });
                Object.assign(style.innerShadow, {
                    enabled: true,
                    size: 30,
                    choke: 40,
                    distance: 17,
                    angle: 180,
                    useGlobalLight: false,
                    contour: 'ring'
                });
                Object.assign(style.innerGlow, { enabled: true, size: 25, choke: 30, range: 60 });
                Object.assign(style.stroke, { enabled: true, width: 12, position: 'outside' });
                Object.assign(style.bevel, {
                    enabled: true,
                    technique: 'chiselSoft',
                    kind: 'outer',
                    size: 30,
                    soften: 8,
                    depth: 300
                });
            });
            paintEllipse(
                layer,
                width * 0.95,
                height * 0.15,
                width * 0.12,
                height * 0.25,
                '#40c080'
            );
        }
    }
];

const MODES: BlendMode[] = [
    'normal',
    'multiply',
    'screen',
    'overlay',
    'darken',
    'lighten',
    'color-dodge',
    'color-burn',
    'hard-light',
    'soft-light',
    'difference',
    'exclusion',
    'hue',
    'saturation',
    'color',
    'luminosity',
    'linear-burn',
    'darker-color',
    'linear-dodge',
    'lighter-color',
    'vivid-light',
    'linear-light',
    'pin-light',
    'hard-mix',
    'subtract',
    'divide',
    'dissolve'
];

/**
 * Modes with a discontinuity or steep slope inflate a one-level input difference into a step
 * at the output, so they are compared in dedicated scenes only.
 */
const STEEP_MODES: ReadonlySet<BlendMode> = new Set<BlendMode>([
    'hard-mix',
    'darker-color',
    'lighter-color',
    'divide',
    'color-dodge',
    'color-burn',
    'vivid-light',
    'hue',
    'saturation',
    'dissolve'
]);

const STACKED_MODES = MODES.filter((mode) => !STEEP_MODES.has(mode));

/** Corrections for stacks; a lookup table steeper than one amplifies earlier differences. */
const GENTLE_ADJUSTMENTS: ReadonlySet<string> = new Set(['curves', 'invert', 'colorBalance']);

const COLORS = ['#e04050', '#40c070', '#3060e0', '#f0c020', '#a040d0', '#20c0c0', '#ffffff'];

function modeLayers(width: number, height: number, count: number, offset = 0): void {
    for (let index = 0; index < count; index++) {
        const layer = addPixels(`m${index}`);
        const cx = width * (0.2 + 0.6 * hash(index, 0, 7));
        const cy = height * (0.2 + 0.6 * hash(index, 1, 7));
        paintEllipse(
            layer,
            cx,
            cy,
            width * 0.25,
            height * 0.3,
            COLORS[index % COLORS.length],
            0.55 + 0.45 * hash(index, 2, 7)
        );
        designerStore.setLayerBlendMode(
            layer.id,
            STACKED_MODES[(index + offset) % STACKED_MODES.length]
        );
        designerStore.setLayerOpacity(layer.id, 60 + ((index * 13) % 41));
    }
}

const lastLayer = () => designerStore.state.layers.at(-1)?.id ?? '';
const firstLayer = () => designerStore.state.layers[0]?.id ?? '';

function modeScene(mode: BlendMode): Scene {
    return {
        name: `mode-${mode}`,
        build(width, height) {
            start(width, height);
            const ctx = designerStore.state.layers[0].canvas?.getContext('2d');
            ctx?.clearRect(0, 0, width, height / 4);
            const layer = addPixels(mode);
            const paint = layer.canvas?.getContext('2d');
            if (!paint) return;
            const gradient = paint.createLinearGradient(0, 0, width, height);
            ['#000000', '#ff2040', '#20ff60', '#ffffff', '#3040ff', '#808080'].forEach(
                (color, index, all) => gradient.addColorStop(index / (all.length - 1), color)
            );
            paint.fillStyle = gradient;
            paint.globalAlpha = 0.85;
            paint.fillRect(width * 0.05, height * 0.1, width * 0.9, height * 0.8);
            designerStore.setLayerBlendMode(layer.id, mode);
            designerStore.setLayerOpacity(layer.id, 75);
        },
        tolerated: mode === 'darker-color' || mode === 'lighter-color' ? 0.0001 : 0
    };
}

const ADJUSTMENTS: Correction[] = [
    curves(),
    {
        kind: 'levels',
        channels: {
            rgb: { inputBlack: 20, inputWhite: 230, gamma: 1.3, outputBlack: 10, outputWhite: 250 },
            red: { inputBlack: 0, inputWhite: 255, gamma: 0.8, outputBlack: 0, outputWhite: 255 },
            green: { inputBlack: 0, inputWhite: 255, gamma: 1, outputBlack: 0, outputWhite: 255 },
            blue: { inputBlack: 30, inputWhite: 255, gamma: 1, outputBlack: 0, outputWhite: 255 }
        }
    },
    {
        kind: 'hueSaturation',
        hue: 40,
        saturation: 30,
        lightness: -10,
        colorize: false,
        ranges: neutralHueRanges()
    },
    {
        kind: 'hueSaturation',
        hue: 200,
        saturation: -20,
        lightness: 15,
        colorize: true,
        ranges: neutralHueRanges()
    },
    { kind: 'brightnessContrast', brightness: 20, contrast: 30 },
    { kind: 'posterize', levels: 6 },
    { kind: 'exposure', exposure: 0.5, offset: 0.02, gamma: 1.2 },
    {
        kind: 'channelMixer',
        red: { red: 80, green: 30, blue: -10, constant: 5 },
        green: { red: 10, green: 90, blue: 0, constant: 0 },
        blue: { red: 0, green: 20, blue: 70, constant: -4 },
        monochrome: false
    },
    {
        kind: 'colorBalance',
        shadows: { redCyan: 20, greenMagenta: -10, blueYellow: 5 },
        midtones: { redCyan: -15, greenMagenta: 25, blueYellow: 0 },
        highlights: { redCyan: 0, greenMagenta: 5, blueYellow: -30 },
        preserveLuminosity: true
    },
    { kind: 'threshold', level: 120 },
    { kind: 'desaturate' },
    defaultCorrection('gradientMap'),
    { kind: 'invert' }
];

function cameraRaw(settings: Partial<CameraRawSettings>): Correction {
    return { ...defaultCorrection('cameraRaw'), seed: 7, ...settings } as Correction;
}

/** Local adjustments, dehaze, vignette and grain: every Camera Raw pass. */
const CAMERA_RAW_LOCAL = cameraRaw({
    exposure: 0.4,
    temperature: 25,
    contrast: 30,
    highlights: -60,
    shadows: 50,
    whites: 20,
    blacks: -15,
    texture: 40,
    clarity: 35,
    dehaze: 45,
    vibrance: 30,
    saturation: -10,
    vignetteAmount: -40,
    vignetteFeather: 60,
    grainAmount: 35,
    grainRoughness: 60
});

/** Full-strength correction, so layer opacity does not hide differences. */
function correctionScene(name: string, correction: Correction, onGpu = false): Scene {
    return {
        name,
        onGpu,
        build(width, height) {
            adjustmentScene(correction, 0).build(width, height);
            designerStore.setLayerOpacity(lastLayer(), 100);
        }
    };
}

function adjustmentScene(correction: Correction, index: number): Scene {
    return {
        name: `adjust-${index}-${correction.kind}`,
        build(width, height) {
            start(width, height);
            const ctx = designerStore.state.layers[0].canvas?.getContext('2d');
            if (ctx) {
                ctx.clearRect(0, 0, width, height / 6);
                ctx.globalCompositeOperation = 'destination-out';
                ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
                ctx.fillRect(0, height / 3, width, height / 6);
                ctx.globalCompositeOperation = 'source-over';
            }
            const layer = addCorrection(correction, correction.kind);
            designerStore.setLayerOpacity(layer.id, 35);
        }
    };
}

export const SCENES: Scene[] = [
    ...MODES.map(modeScene),
    ...STYLE_SCENES,
    {
        name: 'bench-style-inner',
        bench: true,
        build(width, height) {
            start(width, height);
            const layer = addPixels('styled');
            paintEllipse(layer, width / 2, height / 2, width * 0.42, height * 0.375, '#d08040');
            designerStore.setLayerStyle(layer.id, innerStyle());
        },
        damagedLayer: lastLayer
    },
    {
        name: 'bench-style-all',
        bench: true,
        build(width, height) {
            start(width, height);
            const layer = addPixels('styled');
            paintEllipse(layer, width / 2, height / 2, width * 0.42, height * 0.375, '#d08040');
            const style = innerStyle();
            style.dropShadow.enabled = true;
            style.outerGlow.enabled = true;
            Object.assign(style.stroke, { position: 'center', width: 6 });
            designerStore.setLayerStyle(layer.id, style);
        },
        damagedLayer: lastLayer
    },
    {
        name: 'bench-curves',
        bench: true,
        build(width, height) {
            start(width, height);
            addCorrection(curves(), 'curves');
        },
        damagedLayer: firstLayer
    },
    {
        name: 'bench-gaussian',
        bench: true,
        build(width, height) {
            start(width, height);
            addCorrection({ kind: 'gaussianBlur', radius: 10 }, 'blur');
        },
        damagedLayer: firstLayer
    },
    {
        name: 'bench-camera-raw',
        bench: true,
        build(width, height) {
            start(width, height);
            addCorrection(CAMERA_RAW_LOCAL, 'raw');
        },
        damagedLayer: firstLayer
    },
    {
        name: 'bench-surface-blur',
        bench: true,
        build(width, height) {
            start(width, height);
            addCorrection({ kind: 'surfaceBlur', radius: 10, threshold: 30 }, 'surface');
        },
        damagedLayer: firstLayer
    },
    {
        name: 'bench-modes-20',
        bench: true,
        build(width, height) {
            start(width, height);
            modeLayers(width, height, 20);
        },
        damagedLayer: lastLayer
    },
    {
        name: 'modes',
        build(width, height) {
            start(width, height);
            modeLayers(width, height, 6);
        }
    },
    {
        name: 'modes-on-transparent',
        build(width, height) {
            start(width, height);
            const ctx = designerStore.state.layers[0].canvas?.getContext('2d');
            ctx?.clearRect(0, 0, width / 2, height);
            modeLayers(width, height, 6, 6);
        }
    },
    {
        name: 'masks-and-clipping',
        build(width, height) {
            start(width, height);
            const base = addPixels('base');
            paintEllipse(
                base,
                width * 0.4,
                height * 0.5,
                width * 0.3,
                height * 0.35,
                '#c03030',
                0.8
            );
            paintMask(base, width, height);
            const clipped = addPixels('clipped');
            paintEllipse(clipped, width * 0.6, height * 0.5, width * 0.3, height * 0.3, '#30c0f0');
            designerStore.toggleLayerClipped(clipped.id);
            designerStore.setLayerBlendMode(clipped.id, 'multiply');
            const second = addPixels('clipped2');
            paintEllipse(second, width * 0.5, height * 0.3, width * 0.2, height * 0.2, '#f0f030');
            designerStore.toggleLayerClipped(second.id);
            designerStore.setLayerBlendMode(second.id, 'screen');
            designerStore.setLayerOpacity(base.id, 70);
            designerStore.setLayerBlendMode(base.id, 'hard-light');
        }
    },
    {
        name: 'groups',
        build(width, height) {
            start(width, height);
            const inside = addPixels('inside');
            paintEllipse(
                inside,
                width * 0.5,
                height * 0.5,
                width * 0.3,
                height * 0.3,
                '#20a060',
                0.9
            );
            const tone = addCorrection(curves(), 'tone');
            const pass = designerStore.addLayerGroup('pass');
            designerStore.assignLayerToGroup(inside.id, pass.id);
            designerStore.assignLayerToGroup(tone.id, pass.id);
            designerStore.setGroupOpacity(pass.id, 60);
            const isolated = addPixels('isolated');
            paintEllipse(isolated, width * 0.3, height * 0.6, width * 0.2, height * 0.3, '#f08020');
            const group = designerStore.addLayerGroup('isolated');
            designerStore.assignLayerToGroup(isolated.id, group.id);
            designerStore.setGroupBlendMode(group.id, 'screen');
            designerStore.setGroupOpacity(group.id, 80);
        }
    },
    {
        name: 'vector-clipped-to-raster',
        build(width, height) {
            start(width, height);
            const base = addPixels('base');
            paintEllipse(
                base,
                width * 0.5,
                height * 0.5,
                width * 0.3,
                height * 0.3,
                '#e0e0e0',
                0.8
            );
            const options = { ...getDefaultToolOptions(), shapeFill: true, shapeStroke: false };
            designerStore.addVectorLayer('shape', {
                kind: 'shape',
                shape: {
                    ...newShape('ellipse', options, '#c03080', {
                        x: Math.round(width * 0.35),
                        y: Math.round(height * 0.2),
                        width: Math.round(width * 0.4),
                        height: Math.round(height * 0.5)
                    }),
                    opacity: 70
                }
            });
            const shape = activeLayer();
            designerStore.toggleLayerClipped(shape.id);
            designerStore.setLayerBlendMode(shape.id, 'overlay');
            designerStore.addVectorLayer('free', {
                kind: 'shape',
                shape: newShape('rectangle', options, '#2080f0', {
                    x: Math.round(width * 0.1),
                    y: Math.round(height * 0.6),
                    width: Math.round(width * 0.3),
                    height: Math.round(height * 0.2)
                })
            });
            designerStore.setLayerBlendMode(activeLayer().id, 'multiply');
        }
    },
    {
        name: 'smart-object-filters',
        build(width, height) {
            start(width, height);
            const source = new OffscreenCanvas(Math.round(width / 4), Math.round(height / 4));
            const ctx = source.getContext('2d');
            if (ctx) {
                ctx.fillStyle = '#20c0a0';
                ctx.fillRect(0, 0, source.width, source.height);
                ctx.fillStyle = '#f04060';
                ctx.fillRect(
                    source.width / 4,
                    source.height / 4,
                    source.width / 2,
                    source.height / 2
                );
            }
            designerStore.addVectorLayer('smart', {
                kind: 'smart',
                smart: {
                    ...newSmartObject(source, [2, 0, 0, 2, width * 0.2, height * 0.2]),
                    filters: [
                        newSmartFilter({ kind: 'gaussianBlur', radius: 3 }),
                        {
                            ...newSmartFilter({ kind: 'invert' }),
                            opacity: 60,
                            blendMode: 'multiply'
                        }
                    ]
                }
            });
            designerStore.setLayerBlendMode(activeLayer().id, 'overlay');
            const top = addPixels('top');
            paintEllipse(top, width / 2, height / 2, width / 5, height / 5, '#3050f0', 0.6);
        }
    },
    {
        name: 'mask-density-feather',
        build(width, height) {
            start(width, height);
            const layer = addPixels('masked');
            paintEllipse(layer, width / 2, height / 2, width / 3, height / 3, '#f0a020');
            paintMask(layer, width, height);
            designerStore.setLayerMaskProperties(layer.id, { density: 70, feather: 6 });
            const tone = addCorrection(defaultCorrection('invert'), 'tone');
            paintMask(tone, width, height);
            designerStore.setLayerMaskProperties(tone.id, { feather: 3 });
        }
    },
    {
        name: 'mask-visible',
        build(width, height) {
            start(width, height);
            const layer = addPixels('masked');
            paintEllipse(layer, width / 2, height / 2, width / 3, height / 3, '#8040f0');
            paintMask(layer, width, height);
            designerStore.toggleMaskVisible(layer.id);
        }
    },
    ...ADJUSTMENTS.map(adjustmentScene),
    {
        name: 'adjustments-stacked',
        build(width, height) {
            start(width, height);
            const stacked = ADJUSTMENTS.filter((item) => GENTLE_ADJUSTMENTS.has(item.kind));
            for (const [index, correction] of stacked.entries()) {
                const layer = addCorrection(correction, `a${index}`);
                designerStore.setLayerOpacity(layer.id, 35);
            }
        }
    },
    {
        name: 'adjustment-masked-modes',
        build(width, height) {
            start(width, height);
            const layer = addCorrection(curves(), 'masked');
            paintMask(layer, width, height);
            designerStore.setLayerOpacity(layer.id, 70);
            const screen = addCorrection(defaultCorrection('invert'), 'screen');
            designerStore.setLayerBlendMode(screen.id, 'screen');
            designerStore.setLayerOpacity(screen.id, 40);
            const custom = addCorrection(defaultCorrection('invert'), 'custom');
            designerStore.setLayerBlendMode(custom.id, 'linear-light');
            designerStore.setLayerOpacity(custom.id, 30);
        }
    },
    {
        name: 'adjustment-dissolve',
        build(width, height) {
            adjustmentScene(curves(), 0).build(width, height);
            const masked = designerStore.state.layers.at(-1);
            if (!masked) return;
            paintMask(masked, width, height);
            designerStore.setLayerBlendMode(masked.id, 'dissolve');
            designerStore.setLayerOpacity(masked.id, 60);
        }
    },
    {
        name: 'fill-dissolve',
        build(width, height) {
            adjustmentScene(curves(), 0).build(width, height);
            const fill = addCorrection({ kind: 'solidFill', color: '#20c0a0' }, 'fill');
            designerStore.setLayerBlendMode(fill.id, 'dissolve');
            designerStore.setLayerOpacity(fill.id, 25);
        }
    },
    {
        name: 'gaussian',
        build(width, height) {
            start(width, height);
            const layer = addPixels('dot');
            paintEllipse(layer, width / 2, height / 2, width / 5, height / 5, '#ffffff', 0.7);
            addCorrection({ kind: 'gaussianBlur', radius: 2 }, 'small');
            addCorrection({ kind: 'gaussianBlur', radius: 12 }, 'large');
        }
    },
    correctionScene(
        'camera-raw-tables',
        cameraRaw({
            exposure: -0.6,
            tint: -20,
            contrast: 40,
            whites: -30,
            blacks: 25,
            dehaze: -35,
            vibrance: 40,
            saturation: 15,
            vignetteAmount: 50,
            vignetteRoundness: -50,
            grainAmount: 60,
            grainSize: 70
        }),
        true
    ),
    correctionScene('camera-raw-local', CAMERA_RAW_LOCAL, true),
    correctionScene('surface-blur', { kind: 'surfaceBlur', radius: 6, threshold: 40 }, true),
    {
        name: 'memory-pressure',
        tightMemory: true,
        build(width, height) {
            start(width, height);
            for (const [index, color] of COLORS.slice(0, 3).entries()) {
                const layer = addPixels(`e${index}`);
                paintEllipse(
                    layer,
                    width * (0.3 + index * 0.2),
                    height / 2,
                    width / 5,
                    height / 4,
                    color,
                    0.8
                );
            }
            addCorrection(curves(), 'curves');
            const corner = addPixels('corner');
            paintEllipse(corner, width / 8, height / 8, width / 12, height / 12, '#2040f0', 0.7);
        }
    },
    {
        name: 'bench-canvas-run',
        bench: true,
        build(width, height) {
            start(width, height);
            for (const [index, color] of ['#20c0a0', '#c04020', '#2040c0', '#c0c020'].entries()) {
                const fill = addCorrection({ kind: 'solidFill', color }, `fill-${index}`);
                designerStore.setLayerBlendMode(fill.id, 'multiply');
                designerStore.setLayerOpacity(fill.id, 20);
            }
            const top = addPixels('top');
            paintEllipse(top, width / 3, height / 3, width / 6, height / 6, '#2040f0', 0.6);
        },
        damagedLayer: lastLayer
    },
    {
        name: 'style-and-filters-fallback',
        build(width, height) {
            start(width, height);
            const layer = addPixels('styled');
            paintEllipse(layer, width / 2, height / 2, width / 4, height / 4, '#d08040');
            designerStore.setLayerStyle(layer.id, innerStyle());
            addCorrection(defaultCorrection('median'), 'median');
            const top = addPixels('top');
            paintEllipse(top, width / 3, height / 3, width / 6, height / 6, '#2040f0', 0.6);
            designerStore.setLayerBlendMode(top.id, 'overlay');
        }
    }
];
