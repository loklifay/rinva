import type { PixelRect } from '#lib/types/designer.js';
import type { DocumentSize } from '../gradientGeometry';
import type { FilterFrame } from '../filters';
import {
    developLuts,
    developPlan,
    grainPlan,
    GRAIN_TILES,
    isBasicNeutral,
    vignetteShape,
    type DevelopPlan
} from '../filters/cameraRaw';
import { gridFor, gridRadius, type Grid } from '../filters/planes';
import type { CameraRawSettings } from '../filters/types';
import type { GpuDevice, Surface, Uniform } from './gpuDevice';

/** Row width of tables in a texture; longer tables wrap onto several rows. */
const TABLE_WIDTH = 1024;

function rectUniform(rect: PixelRect): Uniform {
    return { ivec4: [rect.x, rect.y, rect.width, rect.height] };
}

function sizeRect(width: number, height: number): PixelRect {
    return { x: 0, y: 0, width, height };
}

/** Intermediate filter plane and its size; passes into it run from its corner. */
interface Plane {
    surface: Surface;
    size: PixelRect;
}

const AXES: [number, number][] = [
    [1, 0],
    [0, 1]
];

/** Textures and planes of one filter run; they live until it ends. */
class Scratch {
    private device: GpuDevice;
    private textures: WebGLTexture[] = [];
    private planes: Surface[] = [];

    constructor(device: GpuDevice) {
        this.device = device;
    }

    /** Table of numbers in rows of `TABLE_WIDTH`, read by the shader's `tableAt`. */
    table(values: ArrayLike<number>): WebGLTexture {
        const { gl } = this.device;
        const height = Math.max(1, Math.ceil(values.length / TABLE_WIDTH));
        const data = new Float32Array(TABLE_WIDTH * height);
        data.set(values);
        return this.texture({ width: TABLE_WIDTH, height }, gl.R32F, gl.RED, data);
    }

    /** Three 256-entry tables packed into the channels of one texture. */
    channels(tables: ArrayLike<number>[]): WebGLTexture {
        const { gl } = this.device;
        const data = new Float32Array(256 * 4);
        for (let value = 0; value < 256; value++) {
            for (let channel = 0; channel < 3; channel++) {
                data[value * 4 + channel] = tables[channel][value];
            }
        }
        return this.texture({ width: 256, height: 1 }, gl.RGBA32F, gl.RGBA, data);
    }

    /** Stacks grain tiles of sides `GRAIN_TILES`; returns the texture and each tile's first row. */
    tiles(tiles: Float32Array[]): { texture: WebGLTexture; rows: number[] } {
        const { gl } = this.device;
        const width = Math.max(...GRAIN_TILES);
        const sides = tiles.map((_, index) => GRAIN_TILES[index % GRAIN_TILES.length]);
        const height = sides.reduce((sum, side) => sum + side, 0);
        const data = new Float32Array(width * height);
        const rows: number[] = [];
        let row = 0;
        tiles.forEach((tile, index) => {
            const side = sides[index];
            rows.push(row);
            for (let y = 0; y < side; y++) {
                data.set(tile.subarray(y * side, (y + 1) * side), (row + y) * width);
            }
            row += side;
        });
        return { texture: this.texture({ width, height }, gl.R32F, gl.RED, data), rows };
    }

    plane(width: number, height: number, format: number): Plane {
        const surface = this.device.plane(width, height, format);
        this.planes.push(surface);
        return { surface, size: sizeRect(width, height) };
    }

    dispose(): void {
        for (const texture of this.textures) this.device.deleteTexture(texture);
        for (const plane of this.planes) this.device.discard(plane);
        this.textures = [];
        this.planes = [];
    }

    private texture(
        size: { width: number; height: number },
        internal: number,
        format: number,
        data: Float32Array
    ): WebGLTexture {
        const { device } = this;
        const texture = device.texture(size.width, size.height, internal);
        this.textures.push(texture);
        device.write(texture, size, format, device.gl.FLOAT, data);
        return texture;
    }
}

/** Row pass then column pass of the `program` window with `radius`, in the size of `plane`. */
function separable(
    device: GpuDevice,
    scratch: Scratch,
    program: 'gridBox' | 'gridErode',
    plane: Plane,
    radius: number
): Plane {
    if (radius < 1) return plane;
    let current = plane;
    for (const axis of AXES) {
        const next = scratch.plane(plane.size.width, plane.size.height, device.gl.RGBA32F);
        device.pass(
            program,
            next.surface,
            {
                plane: { texture: current.surface.texture },
                axis: { ivec2: axis },
                radius: { int: radius }
            },
            next.size
        );
        current = next;
    }
    return current;
}

/**
 * Guided filter coefficients on the grid (`guidedCoefficients`); guide and input come from the
 * `pick` channels of `plane`.
 */
function guided(
    device: GpuDevice,
    scratch: Scratch,
    plane: Plane,
    pick: [number, number],
    radius: number,
    epsilon: number
): Plane {
    const { gl } = device;
    const { width, height } = plane.size;
    const moments = scratch.plane(width, height, gl.RGBA32F);
    device.pass(
        'guidedMoments',
        moments.surface,
        { plane: { texture: plane.surface.texture }, pick: { ivec2: pick } },
        moments.size
    );
    const means = separable(device, scratch, 'gridBox', moments, radius);
    const coefficients = scratch.plane(width, height, gl.RGBA32F);
    device.pass(
        'guidedCoefficients',
        coefficients.surface,
        { plane: { texture: means.surface.texture }, epsilon: { float: epsilon } },
        coefficients.size
    );
    return separable(device, scratch, 'gridBox', coefficients, radius);
}

function gridUniform(grid: Grid): Uniform {
    return { ivec4: [grid.factor, grid.originX, grid.originY, 0] };
}

/**
 * Haze transmission (`hazeTransmission`): dark channel and luma on the grid, erosion, guided
 * filter. The shader computes the per-pixel part (`guidedOutput`) from the grid coefficients.
 */
function hazeUniforms(
    device: GpuDevice,
    scratch: Scratch,
    plan: DevelopPlan,
    frame: FilterFrame,
    shared: Record<string, Uniform>
): Record<string, Uniform> {
    const { gl, area } = device;
    const uniforms: Record<string, Uniform> = {
        hazeStrength: { float: plan.haze },
        minTransmission: { float: plan.minTransmission }
    };
    const radius = plan.windows.dehaze;
    if (radius < 1) return { ...uniforms, haze: { int: 2 } };
    const grid = gridFor(
        radius,
        frame.x * frame.scale,
        frame.y * frame.scale,
        area.width,
        area.height
    );
    const pooled = scratch.plane(grid.width, grid.height, gl.RGBA32F);
    device.pass(
        'rawPool',
        pooled.surface,
        { ...shared, mode: { int: 0 }, grid: gridUniform(grid), haze: { int: 0 } },
        pooled.size
    );
    const eroded = separable(
        device,
        scratch,
        'gridErode',
        pooled,
        gridRadius(plan.windows.dark, grid.factor)
    );
    const coefficients = guided(
        device,
        scratch,
        eroded,
        [1, 0],
        gridRadius(radius, grid.factor),
        plan.hazeEpsilon
    );
    return {
        ...uniforms,
        haze: { int: 1 },
        hazeCoefficients: { texture: coefficients.surface.texture },
        hazeGrid: gridUniform(grid)
    };
}

/**
 * Basic settings (`develop`). Without neighbourhood edits or haze the whole development is the
 * `developLuts` tables; otherwise the developed luma goes into a plane over the area, from which
 * the tone base and the texture band are built.
 */
function developUniforms(
    device: GpuDevice,
    scratch: Scratch,
    settings: CameraRawSettings,
    frame: FilterFrame,
    shared: Record<string, Uniform>
): Record<string, Uniform> {
    const { gl, area } = device;
    const plan = developPlan(settings, frame.scale);
    const luts = developLuts(plan);
    if (luts) return { develop: { int: 1 }, luts: { texture: scratch.channels(luts) } };

    const uniforms: Record<string, Uniform> = {
        ...shared,
        develop: { int: 2 },
        channels: { texture: scratch.channels(plan.channels) },
        curve: { texture: scratch.table(plan.curve) },
        gains: { texture: scratch.table(plan.gains) },
        tableLast: { ivec2: [plan.curve.length - 1, plan.gains.length - 1] },
        resolution: { float: plan.resolution },
        clarity: { float: plan.clarity },
        textureAmount: { float: plan.texture },
        localTone: { int: plan.localTone ? 1 : 0 }
    };
    if (plan.haze > 0) {
        Object.assign(uniforms, hazeUniforms(device, scratch, plan, frame, uniforms));
    }
    if (!plan.localTone && plan.texture === 0) return uniforms;

    const luma = scratch.plane(area.width, area.height, gl.R32F);
    device.pass('rawLuma', luma.surface, uniforms, luma.size);
    uniforms.plane = { texture: luma.surface.texture };
    uniforms.textureRadius = { int: plan.texture !== 0 ? plan.windows.texture : 0 };

    const radius = plan.windows.tone;
    if (plan.localTone && radius >= 1) {
        const grid = gridFor(
            radius,
            frame.x * frame.scale,
            frame.y * frame.scale,
            area.width,
            area.height
        );
        const pooled = scratch.plane(grid.width, grid.height, gl.RGBA32F);
        device.pass(
            'rawPool',
            pooled.surface,
            { ...uniforms, mode: { int: 1 }, grid: gridUniform(grid) },
            pooled.size
        );
        const coefficients = guided(
            device,
            scratch,
            pooled,
            [0, 0],
            gridRadius(radius, grid.factor),
            plan.toneEpsilon
        );
        uniforms.toneBase = { int: 1 };
        uniforms.toneCoefficients = { texture: coefficients.surface.texture };
        uniforms.toneGrid = gridUniform(grid);
    }
    return uniforms;
}

function vignetteUniforms(
    scratch: Scratch,
    settings: CameraRawSettings,
    document: DocumentSize
): Record<string, Uniform> {
    const shape = vignetteShape(settings, document);
    return {
        vignette: { int: 1 },
        vignetteAxes: { vec4: [shape.halfWidth, shape.halfHeight, shape.axisX, shape.axisY] },
        vignetteShape: {
            vec4: [shape.power, shape.resolution, shape.amount, shape.weights.length - 1]
        },
        vignetteWeights: { texture: scratch.table(shape.weights) }
    };
}

function grainUniforms(scratch: Scratch, settings: CameraRawSettings): Record<string, Uniform> {
    const { strength, octaves } = grainPlan(settings);
    const { texture, rows } = scratch.tiles(octaves.flatMap((octave) => octave.tiles));
    const octaveUniform = (index: number): Uniform => {
        const octave = octaves[Math.min(index, octaves.length - 1)];
        return {
            vec4: [octave.cell, octave.weight, rows[index * 2] ?? 0, rows[index * 2 + 1] ?? 0]
        };
    };
    return {
        grainOctaves: { int: octaves.length },
        grainStrength: { float: strength },
        grainOctave0: octaveUniform(0),
        grainOctave1: octaveUniform(1),
        grainTiles: { texture }
    };
}

/**
 * Camera Raw over the composite area, as a new surface. `frame` and `document` are as for the
 * canvas `applyCorrection`.
 */
export function cameraRawOnGpu(
    device: GpuDevice,
    source: Surface,
    settings: CameraRawSettings,
    frame: FilterFrame,
    document: DocumentSize
): Surface {
    const scratch = new Scratch(device);
    try {
        const dummy = scratch.table([0]);
        const samplers = [
            'channels',
            'hazeCoefficients',
            'plane',
            'luts',
            'curve',
            'gains',
            'toneCoefficients',
            'vignetteWeights',
            'grainTiles'
        ];
        const shared: Record<string, Uniform> = {
            ...Object.fromEntries(samplers.map((name) => [name, { texture: dummy }])),
            source: { texture: source.texture },
            area: rectUniform(device.area),
            frame: { vec4: [frame.x, frame.y, frame.scale, 0] },
            haze: { int: 0 },
            develop: { int: 0 },
            localTone: { int: 0 },
            toneBase: { int: 0 },
            textureRadius: { int: 0 },
            vibranceOn: { int: 0 },
            vignette: { int: 0 },
            grainOctaves: { int: 0 }
        };
        const uniforms: Record<string, Uniform> = { ...shared };
        if (!isBasicNeutral(settings)) {
            Object.assign(uniforms, developUniforms(device, scratch, settings, frame, shared));
        }
        if (settings.vibrance !== 0 || settings.saturation !== 0) {
            uniforms.vibranceOn = { int: 1 };
            uniforms.vibrance = { vec2: [settings.vibrance / 100, 1 + settings.saturation / 100] };
        }
        if (settings.vignetteAmount !== 0) {
            Object.assign(uniforms, vignetteUniforms(scratch, settings, document));
        }
        if (settings.grainAmount > 0) Object.assign(uniforms, grainUniforms(scratch, settings));
        const result = device.acquire();
        device.pass('cameraRaw', result, uniforms);
        return result;
    } finally {
        scratch.dispose();
    }
}

/**
 * Surface blur over the composite (`surfaceBlur`): straight colour in bytes, a row pass then a
 * column pass. `radius` is in surface pixels.
 */
export function surfaceBlurOnGpu(
    device: GpuDevice,
    source: Surface,
    radius: number,
    weights: Int32Array
): Surface {
    const scratch = new Scratch(device);
    const straight = device.acquire();
    const across = device.acquire();
    try {
        device.pass('unpremultiply', straight, { source: { texture: source.texture } });
        const common: Record<string, Uniform> = {
            area: rectUniform(device.area),
            radius: { int: radius },
            weights: { texture: scratch.table(weights) }
        };
        device.pass('surfaceBlur', across, {
            ...common,
            source: { texture: straight.texture },
            axis: { ivec2: [1, 0] },
            premultiply: { int: 0 }
        });
        const result = device.acquire();
        device.pass('surfaceBlur', result, {
            ...common,
            source: { texture: across.texture },
            axis: { ivec2: [0, 1] },
            premultiply: { int: 1 }
        });
        return result;
    } finally {
        device.release(straight);
        device.release(across);
        scratch.dispose();
    }
}
