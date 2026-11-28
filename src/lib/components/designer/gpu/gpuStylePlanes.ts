import type { PixelRect } from '#lib/types/designer.js';
import {
    dilationStep,
    mapPlanes,
    type HeightsRecipe,
    type PlaneRecipe,
    type StylePlanes
} from '../layerStyles';
import type { GpuDevice, ProgramName, Target, Uniform } from './gpuDevice';

/** Programs that build planes and heights; compiled ahead of time together with `style`. */
export const PLANE_PROGRAMS: readonly ProgramName[] = [
    'planeShape',
    'planeDilate',
    'planeBox',
    'planeShift',
    'heightColumns',
    'heightRows',
    'heightBlur'
];

/** Box blur window from `low` to `high` pixels relative to the point. */
type Window = [low: number, high: number];

/**
 * Box windows of the canvas `shadowBlur` as Skia computes them (σ = blur / 2, three passes per
 * axis), bit-exact with Edge. Windows of 255+ differ in Skia but are unreachable. `null`: no blur.
 */
export function shadowBlurWindows(blur: number): { windows: Window[]; divisor: number } | null {
    const sigma = blur / 2;
    const width = Math.floor((sigma * 3 * Math.sqrt(2 * Math.PI)) / 4 + 0.5);
    if (width <= 1) return null;
    const half = Math.floor(width / 2);
    if (width % 2 === 1) {
        return {
            windows: [
                [-half, half],
                [-half, half],
                [-half, half]
            ],
            divisor: width ** 3
        };
    }
    return {
        windows: [
            [-half, half - 1],
            [-half + 1, half],
            [-half, half]
        ],
        divisor: width * width * (width + 1)
    };
}

/** Pixels by which a plane's work texture exceeds the frame; blur and shift read beyond it. */
function marginOf(recipe: PlaneRecipe): number {
    if (!recipe.shadow) return 0;
    const blur = shadowBlurWindows(recipe.shadow.blur);
    const reach = blur
        ? blur.windows.reduce((sum, [low, high]) => sum + Math.max(-low, high), 0)
        : 0;
    const { x, y } = recipe.shadow.offset;
    return reach + Math.ceil(Math.max(Math.abs(x), Math.abs(y))) + 1;
}

/** Planes in a frame-sized `R8` texture array, and the layer index of each. */
export interface GpuPlanes {
    texture: WebGLTexture;
    layers: StylePlanes<number>;
}

/** Effect planes built from the canvas recipes with the same rounding; the array joins `owned`. */
export function buildPlanes(
    device: GpuDevice,
    recipes: StylePlanes<PlaneRecipe>,
    box: PixelRect,
    content: WebGLTexture,
    owned: WebGLTexture[]
): GpuPlanes {
    const { gl } = device;
    const present = Object.values(recipes).filter((recipe) => recipe !== null);
    const texture = present.length
        ? device.textureArray(box.width, box.height, present.length, gl.R8)
        : device.textureArray(1, 1, 1, gl.R8);
    owned.push(texture);
    let next = 0;
    const layers = mapPlanes(recipes, () => next++);
    if (present.length === 0) return { texture, layers };

    const margin = Math.max(...present.map(marginOf));
    const width = box.width + margin * 2;
    const height = box.height + margin * 2;
    const inner: Uniform = { ivec4: [margin, margin, box.width, box.height] };
    const work: WebGLTexture[] = [];
    const targets: Target[] = [];
    try {
        const surfaces = [0, 1].map(() => {
            const created = device.texture(width, height, gl.R32UI);
            work.push(created);
            const target = device.target(created, width, height);
            targets.push(target);
            return { texture: created, target };
        });
        let current = 0;
        const step = (name: ProgramName, uniforms: Record<string, Uniform>) => {
            const into = 1 - current;
            device.draw(name, surfaces[into].target, {
                ...uniforms,
                source: { texture: surfaces[current].texture },
                box: inner
            });
            current = into;
        };

        for (const key of Object.keys(recipes) as (keyof StylePlanes<PlaneRecipe>)[]) {
            const recipe = recipes[key];
            const layer = layers[key];
            if (!recipe || layer === null) continue;
            step('planeShape', {
                content: { texture: content },
                outside: { int: recipe.shape === 'outside' ? 1 : 0 }
            });
            for (let index = 0; index < recipe.grow; index++) {
                const offsets = dilationStep(index);
                const uniforms: Record<string, Uniform> = { count: { int: offsets.length } };
                offsets.forEach(([dx, dy], at) => {
                    uniforms[`steps[${at}]`] = { ivec2: [dx, dy] };
                });
                step('planeDilate', uniforms);
            }
            const blur = recipe.shadow && shadowBlurWindows(recipe.shadow.blur);
            if (blur) {
                for (const axis of [
                    [1, 0],
                    [0, 1]
                ] as [number, number][]) {
                    blur.windows.forEach((range, index) => {
                        const last = index === blur.windows.length - 1;
                        step('planeBox', {
                            axis: { ivec2: axis },
                            window: { ivec2: range },
                            factor: { int: last ? Math.round((1 / blur.divisor) * 2 ** 32) : 0 },
                            rounding: { int: (blur.divisor + 1) >> 1 }
                        });
                    });
                }
            }
            const target = device.target(texture, box.width, box.height, layer);
            targets.push(target);
            const offset = recipe.shadow?.offset ?? { x: 0, y: 0 };
            device.draw('planeShift', target, {
                source: { texture: surfaces[current].texture },
                box: inner,
                offset: { vec2: [offset.x, offset.y] }
            });
        }
    } finally {
        for (const target of targets) device.deleteTarget(target);
        for (const created of work) device.deleteTexture(created);
    }
    return { texture, layers };
}

/** Chisel bevel heights built from the `chiselHeights` recipe; the `R32F` texture joins `owned`. */
export function buildHeights(
    device: GpuDevice,
    recipe: HeightsRecipe,
    box: PixelRect,
    content: WebGLTexture,
    owned: WebGLTexture[]
): WebGLTexture {
    const { gl } = device;
    const heights = device.texture(box.width, box.height, gl.R32F);
    owned.push(heights);
    const work: WebGLTexture[] = [];
    const targets: Target[] = [];
    const targetOf = (texture: WebGLTexture) => {
        const target = device.target(texture, box.width, box.height);
        targets.push(target);
        return target;
    };
    try {
        const columns = device.texture(box.width, box.height, gl.RG32F);
        work.push(columns);
        const reach = { int: Math.ceil(recipe.size) + 1 };
        device.draw('heightColumns', targetOf(columns), { content: { texture: content }, reach });
        device.draw('heightRows', targetOf(heights), {
            content: { texture: content },
            columns: { texture: columns },
            reach,
            shape: { vec2: [recipe.size, recipe.lead] }
        });
        if (recipe.blur >= 1) {
            const across = device.texture(box.width, box.height, gl.R32F);
            work.push(across);
            const radius = { int: recipe.blur };
            device.draw('heightBlur', targetOf(across), {
                source: { texture: heights },
                axis: { ivec2: [1, 0] },
                radius
            });
            device.draw('heightBlur', targetOf(heights), {
                source: { texture: across },
                axis: { ivec2: [0, 1] },
                radius
            });
        }
    } finally {
        for (const target of targets) device.deleteTarget(target);
        for (const created of work) device.deleteTexture(created);
    }
    return heights;
}
