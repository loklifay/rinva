import type {
    BlendIfRange,
    BlendMode,
    LayerStyle,
    StyleChannels,
    StyleGradient
} from '#lib/types/designer.js';
import { hexToRgb } from '#lib/utils.js';
import type { GradientShape } from '../gradientGeometry';
import { BLEND_IF_CHANNELS } from '../layerStyleFormat';
import {
    prepareStylePass,
    styleGradientTable,
    type StyleFrame,
    type StyleParts,
    type StylePass,
    type StylePlanes,
    type StyleResponses,
    type StyleScratch
} from '../layerStyles';
import { patternSampler, type PatternRef } from '../patterns';
import type { PlacedPixels } from '../placedPixels';
import type { GpuDevice, Surface, Uniform } from './gpuDevice';
import { buildHeights, buildPlanes } from './gpuStylePlanes';
import { blendModeCode, STYLE_EFFECT, STYLE_PLANE, STYLE_RESPONSE } from './shaders';

/** How a styled layer is placed over the backdrop. */
export interface StylePlacement {
    mode: BlendMode;
    /** Layer opacity, 0..1. */
    opacity: number;
    channels: StyleChannels;
    /** Prepared clipping-base body used instead of the layer pixels and interior effects. */
    body: Surface | null;
}

const GRADIENT_KIND: Record<GradientShape, number> = {
    linear: 0,
    radial: 1,
    reflected: 2,
    diamond: 3,
    angle: 4
};

const PLANE_KEYS = Object.keys(STYLE_PLANE) as (keyof StylePlanes<WebGLTexture>)[];

function paint(color: string, opacity: number): Uniform {
    const { r, g, b } = hexToRgb(color);
    return { vec4: [r / 255, g / 255, b / 255, opacity / 100] };
}

function geometry(gradient: StyleGradient): Uniform {
    return {
        vec4: [
            GRADIENT_KIND[gradient.kind],
            (gradient.angle * Math.PI) / 180,
            gradient.scale,
            gradient.reverse ? 1 : 0
        ]
    };
}

function range({ black, white }: BlendIfRange): Uniform {
    return { vec4: [black[0], black[1], white[0], white[1]] };
}

/**
 * Places a styled layer over `base` with the `STYLE` shader as a new surface; `null` if the layer
 * is empty in the area. Recipes come from `prepareStylePass`, built by [`buildPlanes`] and
 * [`buildHeights`].
 */
export function placeStyle(
    device: GpuDevice,
    base: Surface,
    source: PlacedPixels,
    layerStyle: LayerStyle,
    context: { frame: StyleFrame; scratch: StyleScratch },
    parts: StyleParts,
    placement: StylePlacement
): Surface | null {
    const { gl } = device;
    const owned: WebGLTexture[] = [];
    const built: { content?: WebGLTexture; planes?: WebGLTexture } = {};
    try {
        const pass = prepareStylePass(
            source,
            layerStyle,
            context.frame,
            context.scratch,
            parts,
            (recipes, { box, content }) => {
                const pixels = device.texture(box.width, box.height, gl.RGBA8);
                owned.push(pixels);
                device.write(pixels, box, gl.RGBA, gl.UNSIGNED_BYTE, content);
                const planes = buildPlanes(device, recipes.planes, box, pixels, owned);
                built.content = pixels;
                built.planes = planes.texture;
                return {
                    planes: planes.layers,
                    heights:
                        recipes.heights && buildHeights(device, recipes.heights, box, pixels, owned)
                };
            }
        );
        if (!pass || !built.content || !built.planes) return null;
        const textures = { content: built.content, planes: built.planes };
        return stylePass(device, base, pass, textures, context.frame, placement, owned);
    } finally {
        for (const created of owned) device.deleteTexture(created);
    }
}

function stylePass(
    device: GpuDevice,
    base: Surface,
    pass: StylePass<number, WebGLTexture>,
    built: { content: WebGLTexture; planes: WebGLTexture },
    frame: StyleFrame,
    placement: StylePlacement,
    owned: WebGLTexture[]
): Surface {
    const { gl } = device;
    const { box, style } = pass;
    const texture = (
        size: { width: number; height: number },
        internal: number,
        format: number,
        type: number,
        data: ArrayBufferView
    ): WebGLTexture => {
        const created = device.texture(size.width, size.height, internal);
        owned.push(created);
        device.write(created, size, format, type, data);
        return created;
    };
    const bytes = (size: { width: number; height: number }, data: ArrayBufferView) =>
        texture(size, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, data);
    const single = { width: 1, height: 1 };
    const { content, planes } = built;

    const planeLayers: Record<string, Uniform> = {};
    for (const key of PLANE_KEYS) {
        planeLayers[`planeLayers[${STYLE_PLANE[key]}]`] = { int: pass.planes[key] ?? -1 };
    }

    const heights = pass.heights ?? texture(single, gl.R32F, gl.RED, gl.FLOAT, new Float32Array(1));

    const responses = new Float32Array(256 * 6);
    for (const [key, row] of Object.entries(STYLE_RESPONSE)) {
        responses.set(pass.responses[key as keyof StyleResponses], row * 256);
    }
    const tables = texture({ width: 256, height: 6 }, gl.R32F, gl.RED, gl.FLOAT, responses);

    const { gradientOverlay, patternOverlay, stroke, bevel } = style;
    const gradientRows = new Uint8Array(256 * 4 * 2);
    if (gradientOverlay.enabled) gradientRows.set(styleGradientTable(gradientOverlay), 0);
    if (stroke.fill === 'gradient') {
        gradientRows.set(styleGradientTable(stroke.gradient), 256 * 4);
    }
    const gradients = bytes({ width: 256, height: 2 }, gradientRows);

    const tile = (enabled: boolean, id: PatternRef, scale: number) => {
        if (!enabled) return { texture: bytes(single, new Uint8Array(4)), cell: 1 };
        const sampler = patternSampler(id, scale);
        return { texture: bytes(sampler.tile, sampler.tile.data), cell: sampler.size };
    };
    const overlayTile = tile(patternOverlay.enabled, patternOverlay.pattern, patternOverlay.scale);
    const strokeTile = tile(stroke.fill === 'pattern', stroke.pattern, stroke.patternScale);

    const effects: [number, string, number, BlendMode][] = [
        [
            STYLE_EFFECT.dropShadow,
            style.dropShadow.color,
            style.dropShadow.opacity,
            style.dropShadow.blendMode
        ],
        [
            STYLE_EFFECT.outerGlow,
            style.outerGlow.color,
            style.outerGlow.opacity,
            style.outerGlow.blendMode
        ],
        [
            STYLE_EFFECT.innerShadow,
            style.innerShadow.color,
            style.innerShadow.opacity,
            style.innerShadow.blendMode
        ],
        [
            STYLE_EFFECT.innerGlow,
            style.innerGlow.color,
            style.innerGlow.opacity,
            style.innerGlow.blendMode
        ],
        [STYLE_EFFECT.satin, style.satin.color, style.satin.opacity, style.satin.blendMode],
        [
            STYLE_EFFECT.colorOverlay,
            style.colorOverlay.color,
            style.colorOverlay.opacity,
            style.colorOverlay.blendMode
        ],
        [
            STYLE_EFFECT.gradientOverlay,
            '#000000',
            gradientOverlay.opacity,
            gradientOverlay.blendMode
        ],
        [STYLE_EFFECT.patternOverlay, '#000000', patternOverlay.opacity, patternOverlay.blendMode],
        [STYLE_EFFECT.stroke, stroke.color, stroke.opacity, stroke.blendMode],
        [STYLE_EFFECT.highlight, bevel.highlightColor, bevel.highlightOpacity, bevel.highlightMode],
        [STYLE_EFFECT.lowlight, bevel.shadowColor, bevel.shadowOpacity, bevel.shadowMode]
    ];
    const effectUniforms: Record<string, Uniform> = {};
    for (const [index, color, opacity, mode] of effects) {
        effectUniforms[`paints[${index}]`] = paint(color, opacity);
        effectUniforms[`modes[${index}]`] = { int: blendModeCode(mode) };
    }
    const blendIf: Record<string, Uniform> = {};
    BLEND_IF_CHANNELS.forEach((key, index) => {
        blendIf[`blendIfLayer[${index}]`] = range(style.blendIf[key].layer);
        blendIf[`blendIfUnderlying[${index}]`] = range(style.blendIf[key].underlying);
    });

    const dissolve = placement.mode === 'dissolve';
    const next = device.acquire();
    device.pass('style', next, {
        base: { texture: base.texture },
        content: { texture: content },
        body: { texture: placement.body?.texture ?? base.texture },
        hasBody: { int: placement.body ? 1 : 0 },
        planes: { textureArray: planes },
        ...planeLayers,
        heights: { texture: heights },
        bevelInside: { int: pass.bevelInside ? 1 : 0 },
        bevelOutside: { int: pass.bevelOutside ? 1 : 0 },
        pillow: { int: bevel.kind === 'pillow' ? 1 : 0 },
        light: { vec4: [pass.light.x, pass.light.y, pass.light.z, 0] },
        bevelShape: { vec4: [pass.slope, pass.lit, pass.dark, 0] },
        tables: { texture: tables },
        gradients: { texture: gradients },
        overlayPattern: { texture: overlayTile.texture },
        overlayCell: { float: overlayTile.cell },
        strokePattern: { texture: strokeTile.texture },
        strokeCell: { float: strokeTile.cell },
        overlayGeometry: geometry(gradientOverlay),
        strokeGeometry: geometry(stroke.gradient),
        box: { ivec4: [box.x, box.y, box.width, box.height] },
        frame: { vec4: [frame.x, frame.y, frame.scale, 0] },
        documentSize: { vec2: [frame.documentWidth, frame.documentHeight] },
        ...effectUniforms,
        noise: {
            vec4: [
                style.dropShadow.noise,
                style.outerGlow.noise,
                style.innerShadow.noise,
                style.innerGlow.noise
            ]
        },
        satinShift: { ivec2: [pass.satinShift.x, pass.satinShift.y] },
        knockout: { int: style.dropShadow.knockout ? 1 : 0 },
        satinInvert: { int: style.satin.invert ? 1 : 0 },
        innerGlowEdge: { int: style.innerGlow.source === 'edge' ? 1 : 0 },
        strokeFill: { int: stroke.fill === 'gradient' ? 1 : stroke.fill === 'pattern' ? 2 : 0 },
        enabled: {
            ivec4: [
                style.colorOverlay.enabled ? 1 : 0,
                gradientOverlay.enabled ? 1 : 0,
                patternOverlay.enabled ? 1 : 0,
                style.blendInteriorAsGroup ? 1 : 0
            ]
        },
        layerMode: { int: dissolve ? 0 : blendModeCode(placement.mode) },
        dissolve: { int: dissolve ? 1 : 0 },
        fill: { float: style.fillOpacity / 100 },
        opacity: { float: placement.opacity },
        channels: {
            ivec4: [
                placement.channels.red ? 1 : 0,
                placement.channels.green ? 1 : 0,
                placement.channels.blue ? 1 : 0,
                0
            ]
        },
        ...blendIf
    });
    return next;
}
