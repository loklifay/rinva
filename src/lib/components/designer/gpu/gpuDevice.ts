import type { PixelRect } from '#lib/types/designer.js';
import { GpuMemory } from './gpuMemory';
import { FILTER_PROGRAMS } from './filterShaders';
import {
    ADJUST,
    BLEND,
    BLUR,
    BLUR_RESOLVE,
    COPY,
    DOWNSCALE,
    HEIGHT_BLUR,
    HEIGHT_COLUMNS,
    HEIGHT_ROWS,
    MASK,
    PLANE_BOX,
    PLANE_DILATE,
    PLANE_SHAPE,
    PLANE_SHIFT,
    PRESENT,
    REPLACE,
    SHOW_MASK,
    STYLE,
    UNPREMULTIPLY,
    VERTEX
} from './shaders';

const PROGRAMS = {
    adjust: ADJUST,
    blend: BLEND,
    blur: BLUR,
    blurResolve: BLUR_RESOLVE,
    copy: COPY,
    downscale: DOWNSCALE,
    heightBlur: HEIGHT_BLUR,
    heightColumns: HEIGHT_COLUMNS,
    heightRows: HEIGHT_ROWS,
    mask: MASK,
    planeBox: PLANE_BOX,
    planeDilate: PLANE_DILATE,
    planeShape: PLANE_SHAPE,
    planeShift: PLANE_SHIFT,
    present: PRESENT,
    replace: REPLACE,
    showMask: SHOW_MASK,
    style: STYLE,
    unpremultiply: UNPREMULTIPLY,
    ...FILTER_PROGRAMS
};

export type ProgramName = keyof typeof PROGRAMS;

/**
 * Document-sized surface that passes draw into. `float` is for intermediate blur passes: the
 * canvas composite blurs in floating point and rounds to a byte only at the end.
 */
export interface Surface {
    texture: WebGLTexture;
    framebuffer: WebGLFramebuffer;
    float: boolean;
}

/** Pass target of its own size rather than the document's: a texture or a texture array layer. */
export interface Target {
    framebuffer: WebGLFramebuffer;
    width: number;
    height: number;
}

/** Texture and the document rectangle it covers; outside it the source is transparent. */
export interface Sampled {
    texture: WebGLTexture;
    rect: PixelRect;
}

export type Uniform =
    | { int: number }
    | { float: number }
    | { ivec2: [number, number] }
    | { vec2: [number, number] }
    | { ivec4: [number, number, number, number] }
    | { vec4: [number, number, number, number] }
    | { texture: WebGLTexture }
    | { textureArray: WebGLTexture };

type UniformFields = Partial<{
    texture: WebGLTexture;
    textureArray: WebGLTexture;
    int: number;
    float: number;
    ivec2: [number, number];
    vec2: [number, number];
    ivec4: [number, number, number, number];
    vec4: [number, number, number, number];
}>;

interface Program {
    program: WebGLProgram;
    locations: Map<string, WebGLUniformLocation | null>;
    /** Fragment shader, kept until the program build has been checked. */
    fragment: WebGLShader | null;
}

export class GpuError extends Error {}

/** Accounting key of the canvas drawing buffer, which grows with the document like textures. */
const DRAWING_BUFFER = 'drawingBuffer';

/** With `preserveDrawingBuffer` the browser keeps the shown frame apart from the drawn one. */
const DRAWING_BUFFERS = 2;

function bytesPerPixel(gl: WebGL2RenderingContext, format: number): number {
    if (format === gl.R8) return 1;
    if (format === gl.RGBA16F || format === gl.RG32F) return 8;
    if (format === gl.RGBA32F) return 16;
    return 4;
}

/**
 * How `getImageData` maps a premultiplied byte to straight: row is alpha, column is the
 * premultiplied value. `putImageData` premultiplies by rounding `s·a/255`, so every cell is
 * reachable from some straight `s`.
 */
function unpremultiplyTable(): Uint8Array | null {
    const ctx = new OffscreenCanvas(256, 256).getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const image = new ImageData(256, 256);
    for (let alpha = 0; alpha < 256; alpha++) {
        for (let straight = 0; straight < 256; straight++) {
            const offset = (alpha * 256 + straight) * 4;
            image.data[offset] = straight;
            image.data[offset + 3] = alpha;
        }
    }
    ctx.putImageData(image, 0, 0);
    const back = ctx.getImageData(0, 0, 256, 256).data;
    const table = new Uint8Array(256 * 256);
    for (let alpha = 1; alpha < 256; alpha++) {
        for (let straight = 0; straight < 256; straight++) {
            const premultiplied = Math.round((straight * alpha) / 255);
            table[alpha * 256 + premultiplied] = back[(alpha * 256 + straight) * 4];
        }
    }
    return table;
}

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
    const shader = gl.createShader(type);
    if (!shader) throw new GpuError('createShader failed');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
        throw new GpuError(gl.getShaderInfoLog(shader) ?? 'shader compile failed');
    }
    return shader;
}

/**
 * Wrapper over a WebGL2 context: programs, a pool of document-sized surfaces, passes over the
 * composite rectangle and pixel exchange with the canvas.
 */
export class GpuDevice {
    readonly gl: WebGL2RenderingContext;
    readonly memory: GpuMemory<WebGLTexture | typeof DRAWING_BUFFER>;
    width = 0;
    height = 0;
    /** Where passes write; surface content outside this rectangle is undefined. */
    area: PixelRect = { x: 0, y: 0, width: 0, height: 0 };
    private programs = new Map<ProgramName, Program>();
    private free: Surface[] = [];
    private freeFloat: Surface[] = [];
    private all: Surface[] = [];
    private vertexShader: WebGLShader;
    private readback: OffscreenCanvasRenderingContext2D | null = null;
    private unpremultiply: WebGLTexture;
    private parallel: KHR_parallel_shader_compile | null;

    constructor(gl: WebGL2RenderingContext, limit = Number.POSITIVE_INFINITY) {
        this.gl = gl;
        this.memory = new GpuMemory(limit);
        this.parallel = gl.getExtension('KHR_parallel_shader_compile');
        if (!gl.getExtension('EXT_color_buffer_float')) {
            throw new GpuError('EXT_color_buffer_float is unavailable');
        }
        this.vertexShader = compile(gl, gl.VERTEX_SHADER, VERTEX);
        gl.bindVertexArray(gl.createVertexArray());
        gl.disable(gl.BLEND);
        gl.disable(gl.DEPTH_TEST);
        gl.enable(gl.SCISSOR_TEST);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

        const table = unpremultiplyTable();
        if (!table) throw new GpuError('2d context is unavailable');
        this.unpremultiply = this.texture(256, 256, gl.R8);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 256, gl.RED, gl.UNSIGNED_BYTE, table);
    }

    get maxSize(): number {
        return Math.min(
            this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number,
            this.gl.getParameter(this.gl.MAX_RENDERBUFFER_SIZE) as number
        );
    }

    /**
     * New document size; surfaces of the old size are discarded. The drawing buffer of that size
     * is also accounted, so a document that cannot afford even it fails at once with
     * `GpuMemoryError`.
     */
    resize(width: number, height: number): void {
        if (width === this.width && height === this.height) return;
        for (const surface of this.all) this.deleteSurface(surface);
        this.all = [];
        this.free = [];
        this.freeFloat = [];
        this.readback = null;
        this.memory.free(DRAWING_BUFFER);
        this.width = 0;
        this.height = 0;
        this.memory.allocate(DRAWING_BUFFER, width * height * 4 * DRAWING_BUFFERS);
        this.width = width;
        this.height = height;
    }

    private deleteSurface(surface: Surface): void {
        this.deleteTexture(surface.texture);
        this.gl.deleteFramebuffer(surface.framebuffer);
    }

    acquire(float = false): Surface {
        const surface = (float ? this.freeFloat : this.free).pop();
        if (surface) {
            this.memory.hold(surface.texture);
            return surface;
        }
        const { gl } = this;
        const texture = this.texture(this.width, this.height, float ? gl.RGBA16F : gl.RGBA8);
        const framebuffer = gl.createFramebuffer();
        if (!framebuffer) throw new GpuError('createFramebuffer failed');
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        const created = { texture, framebuffer, float };
        this.all.push(created);
        return created;
    }

    /**
     * Surface of its own size and format outside the pool: an intermediate filter plane. Passes
     * into it use a rectangle from its corner; `discard` deletes it.
     */
    plane(width: number, height: number, format: number): Surface {
        const { gl } = this;
        const texture = this.texture(width, height, format);
        const framebuffer = gl.createFramebuffer();
        if (!framebuffer) {
            this.deleteTexture(texture);
            throw new GpuError('createFramebuffer failed');
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        return { texture, framebuffer, float: true };
    }

    discard(surface: Surface): void {
        this.deleteSurface(surface);
    }

    release(surface: Surface): void {
        const free = surface.float ? this.freeFloat : this.free;
        free.push(surface);
        this.memory.idle(surface.texture, () => {
            free.splice(free.indexOf(surface), 1);
            this.all.splice(this.all.indexOf(surface), 1);
            this.gl.deleteTexture(surface.texture);
            this.gl.deleteFramebuffer(surface.framebuffer);
        });
    }

    /** Empty immutable texture without filtering; read with `texelFetch` only. */
    texture(width: number, height: number, format: number): WebGLTexture {
        const { gl } = this;
        const texture = gl.createTexture();
        if (!texture) throw new GpuError('createTexture failed');
        const pixels = Math.max(1, width) * Math.max(1, height);
        try {
            this.memory.allocate(texture, pixels * bytesPerPixel(gl, format));
        } catch (error) {
            gl.deleteTexture(texture);
            throw error;
        }
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texStorage2D(gl.TEXTURE_2D, 1, format, Math.max(1, width), Math.max(1, height));
        return texture;
    }

    /** Empty array of `layers` same-size textures; read with `texelFetch` only. */
    textureArray(width: number, height: number, layers: number, format: number): WebGLTexture {
        const { gl } = this;
        const texture = gl.createTexture();
        if (!texture) throw new GpuError('createTexture failed');
        const pixels = Math.max(1, width) * Math.max(1, height) * Math.max(1, layers);
        try {
            this.memory.allocate(texture, pixels * bytesPerPixel(gl, format));
        } catch (error) {
            gl.deleteTexture(texture);
            throw error;
        }
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texStorage3D(
            gl.TEXTURE_2D_ARRAY,
            1,
            format,
            Math.max(1, width),
            Math.max(1, height),
            Math.max(1, layers)
        );
        return texture;
    }

    /**
     * Writes an in-memory array into the whole texture. Rows are tightly packed because the
     * width of a one-byte texture need not be a multiple of four.
     */
    write(
        texture: WebGLTexture,
        size: { width: number; height: number },
        format: number,
        type: number,
        data: ArrayBufferView
    ): void {
        const { gl } = this;
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, size.width, size.height, format, type, data);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    }

    /**
     * Runs `copy` with `from` attached to a temporary framebuffer as the read source. Afterwards
     * the default framebuffer is bound and the temporary one deleted, even if `copy` throws.
     */
    private readingFrom(from: WebGLTexture, copy: () => void): void {
        const { gl } = this;
        const framebuffer = gl.createFramebuffer();
        if (!framebuffer) throw new GpuError('createFramebuffer failed');
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        try {
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, from, 0);
            copy();
        } finally {
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.deleteFramebuffer(framebuffer);
        }
    }

    deleteTexture(texture: WebGLTexture): void {
        this.memory.free(texture);
        this.gl.deleteTexture(texture);
    }

    /** Copies document `rect` from `from` (covering `fromRect`) into `to` (covering `toRect`). */
    copyTexture(
        from: WebGLTexture,
        fromRect: PixelRect,
        to: WebGLTexture,
        toRect: PixelRect,
        rect: PixelRect
    ): void {
        if (rect.width <= 0 || rect.height <= 0) return;
        const { gl } = this;
        this.readingFrom(from, () => {
            gl.bindTexture(gl.TEXTURE_2D, to);
            gl.copyTexSubImage2D(
                gl.TEXTURE_2D,
                0,
                rect.x - toRect.x,
                rect.y - toRect.y,
                rect.x - fromRect.x,
                rect.y - fromRect.y,
                rect.width,
                rect.height
            );
        });
    }

    /** Surface as a source covering the whole document. */
    whole(surface: Surface): Sampled {
        return {
            texture: surface.texture,
            rect: { x: 0, y: 0, width: this.width, height: this.height }
        };
    }

    clear(surface: Surface): void {
        const { gl } = this;
        gl.bindFramebuffer(gl.FRAMEBUFFER, surface.framebuffer);
        this.scissor();
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
    }

    /** Runs a program over the composite area; a `null` `target` is the drawing buffer. */
    pass(
        name: ProgramName,
        target: Surface | null,
        uniforms: Record<string, Uniform>,
        rect: PixelRect = this.area,
        flipped = false
    ): void {
        const { gl } = this;
        gl.bindFramebuffer(gl.FRAMEBUFFER, target?.framebuffer ?? null);
        gl.viewport(0, 0, this.width, this.height);
        this.scissor(rect, flipped);
        this.run(name, uniforms);
    }

    /** Framebuffer over a `width`×`height` texture or over layer `layer` of a texture array. */
    target(texture: WebGLTexture, width: number, height: number, layer?: number): Target {
        const { gl } = this;
        const framebuffer = gl.createFramebuffer();
        if (!framebuffer) throw new GpuError('createFramebuffer failed');
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        if (layer === undefined) {
            gl.framebufferTexture2D(
                gl.FRAMEBUFFER,
                gl.COLOR_ATTACHMENT0,
                gl.TEXTURE_2D,
                texture,
                0
            );
        } else {
            gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, texture, 0, layer);
        }
        return { framebuffer, width, height };
    }

    /** Deletes only the target's framebuffer; the texture belongs to whoever created it. */
    deleteTarget(target: Target): void {
        this.gl.deleteFramebuffer(target.framebuffer);
    }

    /** Runs a program over the whole target; `gl_FragCoord` is the target pixel. */
    draw(name: ProgramName, target: Target, uniforms: Record<string, Uniform>): void {
        const { gl } = this;
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        gl.viewport(0, 0, target.width, target.height);
        gl.scissor(0, 0, target.width, target.height);
        this.run(name, uniforms);
    }

    private run(name: ProgramName, uniforms: Record<string, Uniform>): void {
        const { gl } = this;
        const { program, locations } = this.program(name);
        gl.useProgram(program);
        let unit = 0;
        const all = { ...uniforms, unpremultiplyTable: { texture: this.unpremultiply } };
        for (const [key, value] of Object.entries(all)) {
            let location = locations.get(key);
            if (location === undefined) {
                location = gl.getUniformLocation(program, key);
                locations.set(key, location);
            }
            if (location === null) continue;
            const field: UniformFields = value;
            if (field.texture) {
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D, field.texture);
                gl.uniform1i(location, unit);
                unit += 1;
            } else if (field.textureArray) {
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D_ARRAY, field.textureArray);
                gl.uniform1i(location, unit);
                unit += 1;
            } else if (field.int !== undefined) gl.uniform1i(location, field.int);
            else if (field.float !== undefined) gl.uniform1f(location, field.float);
            else if (field.ivec2) gl.uniform2iv(location, field.ivec2);
            else if (field.vec2) gl.uniform2fv(location, field.vec2);
            else if (field.ivec4) gl.uniform4iv(location, field.ivec4);
            else if (field.vec4) gl.uniform4fv(location, field.vec4);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    /**
     * Uploads canvas pixels into a texture: `rect` is the source region to copy, placed at `at`
     * in the texture. The canvas stores premultiplied colour and `UNPACK_PREMULTIPLY_ALPHA_WEBGL`
     * transfers it without recomputation.
     */
    upload(
        texture: WebGLTexture,
        source: TexImageSource,
        rect: PixelRect,
        at: { x: number; y: number } = rect
    ): void {
        if (rect.width <= 0 || rect.height <= 0) return;
        const { gl } = this;
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, rect.x);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, rect.y);
        gl.texSubImage2D(
            gl.TEXTURE_2D,
            0,
            at.x,
            at.y,
            rect.width,
            rect.height,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            source
        );
        gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
        gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    }

    /** Writes only `rect` of the surface into a CPU canvas as straight colour ([`readStraight`]). */
    download(
        surface: Surface,
        target: OffscreenCanvasRenderingContext2D,
        rect: PixelRect,
        via?: Surface
    ): void {
        const pixels = this.readStraight(surface, rect, via);
        target.putImageData(new ImageData(pixels, rect.width, rect.height), rect.x, rect.y);
    }

    /**
     * Straight colour of the surface in bytes, as `getImageData` would return it. `via` is an
     * intermediate that holds `rect`, a document-sized one from the pool by default.
     */
    readStraight(surface: Surface, rect: PixelRect, via?: Surface): Uint8ClampedArray<ArrayBuffer> {
        const { gl } = this;
        const pixels = new Uint8ClampedArray(rect.width * rect.height * 4);
        const straight = via ?? this.acquire();
        try {
            this.pass('unpremultiply', straight, { source: { texture: surface.texture } }, rect);
            gl.bindFramebuffer(gl.FRAMEBUFFER, straight.framebuffer);
            gl.readPixels(
                rect.x,
                rect.y,
                rect.width,
                rect.height,
                gl.RGBA,
                gl.UNSIGNED_BYTE,
                pixels
            );
        } finally {
            if (!via) this.release(straight);
        }
        return pixels;
    }

    /** Premultiplied surface bytes, for comparison with the reference. */
    readPremultiplied(surface: Surface, rect: PixelRect): Uint8Array {
        const { gl } = this;
        const pixels = new Uint8Array(rect.width * rect.height * 4);
        gl.bindFramebuffer(gl.FRAMEBUFFER, surface.framebuffer);
        gl.readPixels(rect.x, rect.y, rect.width, rect.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        return pixels;
    }

    /** Document-sized CPU canvas for nodes the GPU does not execute. */
    cpuCanvas(): OffscreenCanvasRenderingContext2D | null {
        const current = this.readback;
        if (
            current &&
            current.canvas.width === this.width &&
            current.canvas.height === this.height
        ) {
            return current;
        }
        this.readback = new OffscreenCanvas(this.width, this.height).getContext('2d', {
            willReadFrequently: true
        });
        return this.readback;
    }

    destroy(): void {
        this.resize(0, 0);
        for (const { program, fragment } of this.programs.values()) {
            this.gl.deleteProgram(program);
            if (fragment) this.gl.deleteShader(fragment);
        }
        this.programs.clear();
    }

    private scissor(rect: PixelRect = this.area, flipped = false): void {
        const y = flipped ? this.height - rect.y - rect.height : rect.y;
        this.gl.scissor(rect.x, y, rect.width, rect.height);
    }

    /**
     * Starts building a program without waiting. With `KHR_parallel_shader_compile` the driver
     * builds it in the background and the first pass using it waits for completion.
     */
    prepare(name: ProgramName): void {
        if (this.programs.has(name)) return;
        const { gl } = this;
        const program = gl.createProgram();
        if (!program) throw new GpuError('createProgram failed');
        const fragment = gl.createShader(gl.FRAGMENT_SHADER);
        if (!fragment) throw new GpuError('createShader failed');
        gl.shaderSource(fragment, PROGRAMS[name]);
        gl.compileShader(fragment);
        gl.attachShader(program, this.vertexShader);
        gl.attachShader(program, fragment);
        gl.linkProgram(program);
        this.programs.set(name, { program, locations: new Map(), fragment });
    }

    /** Builds a program ahead of time if the driver can build in the background. */
    warm(name: ProgramName): void {
        if (this.parallel) this.prepare(name);
    }

    /**
     * Whether the program is built. The style shader takes seconds to compile under Direct3D, and
     * a frame waiting for it would stall. Without the extension readiness is unknown and the
     * program counts as ready.
     */
    ready(name: ProgramName): boolean {
        this.prepare(name);
        const entry = this.programs.get(name);
        if (!entry || !this.parallel || !entry.fragment) return true;
        return this.gl.getProgramParameter(entry.program, this.parallel.COMPLETION_STATUS_KHR);
    }

    private program(name: ProgramName): Program {
        this.prepare(name);
        const entry = this.programs.get(name);
        if (!entry) throw new GpuError(`program ${name} is missing`);
        const { fragment } = entry;
        if (!fragment) return entry;
        const { gl } = this;
        entry.fragment = null;
        const lost = gl.isContextLost();
        if (!gl.getShaderParameter(fragment, gl.COMPILE_STATUS) && !lost) {
            throw new GpuError(gl.getShaderInfoLog(fragment) ?? 'shader compile failed');
        }
        gl.deleteShader(fragment);
        if (!gl.getProgramParameter(entry.program, gl.LINK_STATUS) && !lost) {
            throw new GpuError(gl.getProgramInfoLog(entry.program) ?? `link ${name} failed`);
        }
        return entry;
    }
}
