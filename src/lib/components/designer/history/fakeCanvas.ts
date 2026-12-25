/**
 * Typed-array canvas for tests (jsdom has no 2D context): `drawImage` with alpha, blend modes and
 * shadow, `fillRect`, `ImageData`, rectangular `clip`, translate and scale. The rest is a stub.
 */

interface Surface {
    width: number;
    height: number;
    data: Uint8ClampedArray;
}

/** Pixel rectangle; left and top are inclusive, right and bottom exclusive. */
interface Box {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

interface DrawState {
    globalAlpha: number;
    globalCompositeOperation: string;
    fillStyle: unknown;
    shadowColor: string;
    shadowBlur: number;
    shadowOffsetX: number;
    shadowOffsetY: number;
    clip: Box | null;
    shiftX: number;
    shiftY: number;
    scaleX: number;
    scaleY: number;
}

function surfaceOf(source: unknown): Surface | null {
    if (source instanceof FakeCanvas) return source;
    if (source instanceof FakeContext) return source.canvas;
    return null;
}

function intersect(a: Box, b: Box): Box {
    return {
        left: Math.max(a.left, b.left),
        top: Math.max(a.top, b.top),
        right: Math.min(a.right, b.right),
        bottom: Math.min(a.bottom, b.bottom)
    };
}

/** Parses `#rrggbb` and `rgba(r, g, b, a)`; anything else, including gradients, is opaque black. */
function parseColor(style: unknown): [number, number, number, number] {
    const text = typeof style === 'string' ? style.trim() : '';
    if (text === 'transparent') return [0, 0, 0, 0];
    if (/^#[0-9a-f]{6}$/i.test(text)) {
        return [
            Number.parseInt(text.slice(1, 3), 16),
            Number.parseInt(text.slice(3, 5), 16),
            Number.parseInt(text.slice(5, 7), 16),
            1
        ];
    }
    const rgba = /^rgba?\(([^)]*)\)$/i.exec(text);
    if (rgba) {
        const [r = 0, g = 0, b = 0, a = 1] = rgba[1].split(',').map((part) => Number(part));
        return [r, g, b, a];
    }
    return [0, 0, 0, 1];
}

/** Separable blend modes on a channel in 0..1. */
function blendChannel(mode: string, backdrop: number, source: number): number {
    switch (mode) {
        case 'multiply':
            return backdrop * source;
        case 'screen':
            return backdrop + source - backdrop * source;
        case 'darken':
            return Math.min(backdrop, source);
        case 'lighten':
            return Math.max(backdrop, source);
        case 'difference':
            return Math.abs(backdrop - source);
        case 'exclusion':
            return backdrop + source - 2 * backdrop * source;
        case 'hard-light':
            return source <= 0.5
                ? 2 * backdrop * source
                : blendChannel('screen', backdrop, 2 * source - 1);
        case 'overlay':
            return blendChannel('hard-light', source, backdrop);
        default:
            return source;
    }
}

/** Result channel of a composite operation; channels and alphas are in 0..1. */
function compositeChannel(
    operation: string,
    source: number,
    backdrop: number,
    sa: number,
    da: number,
    alpha: number
): number {
    switch (operation) {
        case 'destination-in':
        case 'destination-out':
            return backdrop;
        case 'source-in':
        case 'copy':
            return source;
    }
    if (alpha === 0) return 0;
    switch (operation) {
        case 'lighter':
            return Math.min(1, source * sa + backdrop * da) / alpha;
        case 'destination-over':
            return (backdrop * da + source * sa * (1 - da)) / alpha;
        case 'source-atop':
            return source * sa + backdrop * (1 - sa);
        default:
            return (
                (sa * (1 - da) * source +
                    sa * da * blendChannel(operation, backdrop, source) +
                    (1 - sa) * da * backdrop) /
                alpha
            );
    }
}

/**
 * Composites one source pixel onto a target pixel; `sa` already includes `globalAlpha`.
 * Opaque and empty sources under `source-over` skip the arithmetic with the same result.
 */
function compositePixel(
    data: Uint8ClampedArray,
    offset: number,
    operation: string,
    sr: number,
    sg: number,
    sb: number,
    sa: number
): void {
    const daByte = data[offset + 3];
    if (operation === 'source-over') {
        if (sa >= 1) {
            data[offset] = sr;
            data[offset + 1] = sg;
            data[offset + 2] = sb;
            data[offset + 3] = 255;
            return;
        }
        if (sa <= 0) {
            if (daByte === 0) data.fill(0, offset, offset + 4);
            return;
        }
    }
    const da = daByte / 255;

    let alpha: number;
    switch (operation) {
        case 'destination-in':
        case 'source-in':
            alpha = da * sa;
            break;
        case 'destination-out':
            alpha = da * (1 - sa);
            break;
        case 'copy':
            alpha = sa;
            break;
        case 'lighter':
            alpha = Math.min(1, sa + da);
            break;
        case 'destination-over':
            alpha = da + sa * (1 - da);
            break;
        case 'source-atop':
            alpha = da;
            break;
        default:
            alpha = sa + da * (1 - sa);
    }

    const r = compositeChannel(operation, sr / 255, data[offset] / 255, sa, da, alpha);
    const g = compositeChannel(operation, sg / 255, data[offset + 1] / 255, sa, da, alpha);
    const b = compositeChannel(operation, sb / 255, data[offset + 2] / 255, sa, da, alpha);
    data[offset] = r * 255;
    data[offset + 1] = g * 255;
    data[offset + 2] = b * 255;
    data[offset + 3] = alpha * 255;
}

/** Separable Gaussian blur of a plane; zero beyond its edge. */
function gaussianBlur(
    plane: Float32Array,
    width: number,
    height: number,
    sigma: number,
    radius: number
): Float32Array {
    const kernel = new Float32Array(radius * 2 + 1);
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
        kernel[i + radius] = Math.exp(-(i * i) / (2 * sigma * sigma));
        sum += kernel[i + radius];
    }
    for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

    const pass = (from: Float32Array, stepX: number, stepY: number): Float32Array => {
        const to = new Float32Array(from.length);
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                let value = 0;
                for (let i = -radius; i <= radius; i++) {
                    const sx = x + i * stepX;
                    const sy = y + i * stepY;
                    if (sx < 0 || sx >= width || sy < 0 || sy >= height) continue;
                    value += from[sy * width + sx] * kernel[i + radius];
                }
                to[y * width + x] = value;
            }
        }
        return to;
    };
    return pass(pass(plane, 1, 0), 0, 1);
}

/** Radial gradient; only the concentric form is rendered, which tools use to feather brush dabs. */
class FakeRadialGradient {
    private readonly stops: { offset: number; color: [number, number, number, number] }[] = [];
    private readonly x0: number;
    private readonly y0: number;
    private readonly r0: number;
    private readonly x1: number;
    private readonly y1: number;
    private readonly r1: number;

    constructor(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number) {
        this.x0 = x0;
        this.y0 = y0;
        this.r0 = r0;
        this.x1 = x1;
        this.y1 = y1;
        this.r1 = r1;
    }

    addColorStop(offset: number, color: string): void {
        this.stops.push({ offset, color: parseColor(color) });
        this.stops.sort((a, b) => a.offset - b.offset);
    }

    /** Colour at a point; `null` if the gradient is not concentric. */
    colorAt(x: number, y: number): [number, number, number, number] | null {
        if (this.x0 !== this.x1 || this.y0 !== this.y1 || this.r1 <= this.r0) return null;
        const first = this.stops[0];
        const last = this.stops[this.stops.length - 1];
        if (!first || !last) return [0, 0, 0, 0];
        const t = (Math.hypot(x - this.x0, y - this.y0) - this.r0) / (this.r1 - this.r0);
        if (t <= first.offset) return first.color;
        if (t >= last.offset) return last.color;
        const next = this.stops.findIndex((stop) => stop.offset >= t);
        const from = this.stops[next - 1];
        const to = this.stops[next];
        const share = (t - from.offset) / (to.offset - from.offset || 1);
        return from.color.map((value, i) => value + (to.color[i] - value) * share) as [
            number,
            number,
            number,
            number
        ];
    }
}

export class FakeContext {
    readonly canvas: FakeCanvas;
    globalAlpha = 1;
    globalCompositeOperation = 'source-over';
    fillStyle: unknown = '#000000';
    strokeStyle: unknown = '#000000';
    lineWidth = 1;
    lineCap = 'butt';
    lineJoin = 'miter';
    lineDashOffset = 0;
    font = '';
    textAlign = 'start';
    textBaseline = 'alphabetic';
    shadowColor = '';
    shadowBlur = 0;
    shadowOffsetX = 0;
    shadowOffsetY = 0;

    private stack: DrawState[] = [];
    private clipBox: Box | null = null;
    /** Rectangles of the current path; the only shape `clip` understands. */
    private pathBoxes: Box[] = [];
    /** Translation and scale of the matrix; a matrix with rotation, skew or flip is ignored. */
    private shiftX = 0;
    private shiftY = 0;
    private scaleX = 1;
    private scaleY = 1;

    constructor(canvas: FakeCanvas) {
        this.canvas = canvas;
    }

    save(): void {
        this.stack.push({
            globalAlpha: this.globalAlpha,
            globalCompositeOperation: this.globalCompositeOperation,
            fillStyle: this.fillStyle,
            shadowColor: this.shadowColor,
            shadowBlur: this.shadowBlur,
            shadowOffsetX: this.shadowOffsetX,
            shadowOffsetY: this.shadowOffsetY,
            clip: this.clipBox,
            shiftX: this.shiftX,
            shiftY: this.shiftY,
            scaleX: this.scaleX,
            scaleY: this.scaleY
        });
    }
    restore(): void {
        const state = this.stack.pop();
        if (!state) return;
        this.globalAlpha = state.globalAlpha;
        this.globalCompositeOperation = state.globalCompositeOperation;
        this.fillStyle = state.fillStyle;
        this.shadowColor = state.shadowColor;
        this.shadowBlur = state.shadowBlur;
        this.shadowOffsetX = state.shadowOffsetX;
        this.shadowOffsetY = state.shadowOffsetY;
        this.clipBox = state.clip;
        this.shiftX = state.shiftX;
        this.shiftY = state.shiftY;
        this.scaleX = state.scaleX;
        this.scaleY = state.scaleY;
    }
    setLineDash(): void {}
    getLineDash(): number[] {
        return [];
    }
    beginPath(): void {
        this.pathBoxes = [];
    }
    closePath(): void {}
    moveTo(): void {}
    lineTo(): void {}
    arc(): void {}
    arcTo(): void {}
    ellipse(): void {}
    bezierCurveTo(): void {}
    quadraticCurveTo(): void {}
    roundRect(): void {}
    rect(x: number, y: number, width: number, height: number): void {
        const left = x * this.scaleX + this.shiftX;
        const top = y * this.scaleY + this.shiftY;
        this.pathBoxes.push({
            left,
            top,
            right: left + width * this.scaleX,
            bottom: top + height * this.scaleY
        });
    }
    stroke(): void {}
    strokeRect(): void {}
    /** Fills the rectangles of a path object. */
    fill(path?: unknown): void {
        if (!(path instanceof FakePath2D)) return;
        for (const [x, y, width, height] of path.rects) this.fillRect(x, y, width, height);
    }
    /** Clips to the common bounds of the path rectangles. */
    clip(): void {
        if (this.pathBoxes.length === 0) return;
        const bounds = this.pathBoxes.reduce((into, box) => ({
            left: Math.min(into.left, box.left),
            top: Math.min(into.top, box.top),
            right: Math.max(into.right, box.right),
            bottom: Math.max(into.bottom, box.bottom)
        }));
        this.clipBox = this.clipBox ? intersect(this.clipBox, bounds) : bounds;
    }
    isPointInPath(): boolean {
        return false;
    }
    isPointInStroke(): boolean {
        return false;
    }
    translate(x: number, y: number): void {
        this.shiftX += x * this.scaleX;
        this.shiftY += y * this.scaleY;
    }
    rotate(): void {}
    scale(x: number, y: number): void {
        this.transform(x, 0, 0, y, 0, 0);
    }
    transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
        if (b !== 0 || c !== 0 || a <= 0 || d <= 0) return;
        this.translate(e, f);
        this.scaleX *= a;
        this.scaleY *= d;
    }
    setTransform(a = 1, b = 0, c = 0, d = 1, e = 0, f = 0): void {
        this.resetTransform();
        this.transform(a, b, c, d, e, f);
    }
    resetTransform(): void {
        this.shiftX = 0;
        this.shiftY = 0;
        this.scaleX = 1;
        this.scaleY = 1;
    }
    getTransform(): DOMMatrix {
        return {
            a: this.scaleX,
            b: 0,
            c: 0,
            d: this.scaleY,
            e: this.shiftX,
            f: this.shiftY
        } as DOMMatrix;
    }
    fillText(): void {}
    strokeText(): void {}
    /** Glyphs are not drawn, so they have no ink. */
    measureText(): Pick<
        TextMetrics,
        | 'width'
        | 'actualBoundingBoxLeft'
        | 'actualBoundingBoxRight'
        | 'actualBoundingBoxAscent'
        | 'actualBoundingBoxDescent'
    > {
        return {
            width: 0,
            actualBoundingBoxLeft: 0,
            actualBoundingBoxRight: 0,
            actualBoundingBoxAscent: 0,
            actualBoundingBoxDescent: 0
        };
    }
    createRadialGradient(
        x0: number,
        y0: number,
        r0: number,
        x1: number,
        y1: number,
        r1: number
    ): FakeRadialGradient {
        return new FakeRadialGradient(x0, y0, r0, x1, y1, r1);
    }
    createLinearGradient(): { addColorStop(): void } {
        return { addColorStop() {} };
    }
    createConicGradient(): { addColorStop(): void } {
        return { addColorStop() {} };
    }
    createPattern(): null {
        return null;
    }

    /** Transformed rectangle intersected with the canvas and the current clip. */
    private visible(x: number, y: number, width: number, height: number): Box {
        const left = Math.round(x * this.scaleX + this.shiftX);
        const top = Math.round(y * this.scaleY + this.shiftY);
        let box: Box = {
            left: Math.max(0, left),
            top: Math.max(0, top),
            right: Math.min(this.canvas.width, left + Math.round(width * this.scaleX)),
            bottom: Math.min(this.canvas.height, top + Math.round(height * this.scaleY))
        };
        if (this.clipBox) box = intersect(box, this.clipBox);
        return box;
    }

    /**
     * `drawImage` shadow: offset source alpha blurred with σ = `shadowBlur / 2`, drawn before
     * the source, even where the source is off canvas.
     */
    private drawShadow(alphaAt: (x: number, y: number) => number, source: Box): void {
        if (!this.shadowColor) return;
        const [r, g, b, a] = parseColor(this.shadowColor);
        const offsetX = Math.round(this.shadowOffsetX);
        const offsetY = Math.round(this.shadowOffsetY);
        if (a <= 0 || (this.shadowBlur <= 0 && offsetX === 0 && offsetY === 0)) return;

        const sigma = this.shadowBlur / 2;
        const radius = Math.ceil(sigma * 3);
        let box: Box = intersect(
            { left: 0, top: 0, right: this.canvas.width, bottom: this.canvas.height },
            {
                left: source.left + offsetX - radius,
                top: source.top + offsetY - radius,
                right: source.right + offsetX + radius,
                bottom: source.bottom + offsetY + radius
            }
        );
        if (this.clipBox) box = intersect(box, this.clipBox);
        if (box.right <= box.left || box.bottom <= box.top) return;
        const width = box.right - box.left + radius * 2;
        const height = box.bottom - box.top + radius * 2;
        let plane: Float32Array = new Float32Array(width * height);
        for (let row = 0; row < height; row++) {
            for (let column = 0; column < width; column++) {
                plane[row * width + column] = alphaAt(
                    box.left - radius + column - offsetX,
                    box.top - radius + row - offsetY
                );
            }
        }
        if (radius > 0) plane = gaussianBlur(plane, width, height, sigma, radius);

        const { data, width: stride } = this.canvas;
        for (let row = box.top; row < box.bottom; row++) {
            for (let column = box.left; column < box.right; column++) {
                const coverage =
                    plane[(row - box.top + radius) * width + (column - box.left + radius)];
                if (coverage <= 0) continue;
                compositePixel(
                    data,
                    (row * stride + column) * 4,
                    this.globalCompositeOperation,
                    r,
                    g,
                    b,
                    a * coverage * this.globalAlpha
                );
            }
        }
    }

    clearRect(x: number, y: number, width: number, height: number): void {
        const box = this.visible(x, y, width, height);
        const { data, width: stride } = this.canvas;
        if (box.right <= box.left) return;
        for (let row = box.top; row < box.bottom; row++) {
            data.fill(0, (row * stride + box.left) * 4, (row * stride + box.right) * 4);
        }
    }

    fillRect(x: number, y: number, width: number, height: number): void {
        const gradient = this.fillStyle instanceof FakeRadialGradient ? this.fillStyle : null;
        let [r, g, b, a] = parseColor(this.fillStyle);
        const box = this.visible(x, y, width, height);
        const { data, width: stride } = this.canvas;
        for (let row = box.top; row < box.bottom; row++) {
            for (let column = box.left; column < box.right; column++) {
                const color = gradient?.colorAt(
                    (column + 0.5 - this.shiftX) / this.scaleX,
                    (row + 0.5 - this.shiftY) / this.scaleY
                );
                if (color) [r, g, b, a] = color;
                compositePixel(
                    data,
                    (row * stride + column) * 4,
                    this.globalCompositeOperation,
                    r,
                    g,
                    b,
                    a * this.globalAlpha
                );
            }
        }
    }

    getImageData(x: number, y: number, width: number, height: number): ImageData {
        const out = new Uint8ClampedArray(width * height * 4);
        const source = this.canvas;
        const firstColumn = Math.max(0, -x);
        const endColumn = Math.min(width, source.width - x);
        if (endColumn <= firstColumn)
            return { data: out, width, height, colorSpace: 'srgb' } as ImageData;
        for (let row = Math.max(0, -y); row < Math.min(height, source.height - y); row++) {
            const from = ((y + row) * source.width + x) * 4;
            out.set(
                source.data.subarray(from + firstColumn * 4, from + endColumn * 4),
                (row * width + firstColumn) * 4
            );
        }
        return { data: out, width, height, colorSpace: 'srgb' } as ImageData;
    }

    /** Ignores clip, alpha and blend mode, as browsers do. */
    putImageData(image: ImageData, x: number, y: number): void {
        const target = this.canvas;
        const firstColumn = Math.max(0, -x);
        const endColumn = Math.min(image.width, target.width - x);
        if (endColumn <= firstColumn) return;
        for (let row = Math.max(0, -y); row < Math.min(image.height, target.height - y); row++) {
            const from = row * image.width * 4;
            target.data.set(
                image.data.subarray(from + firstColumn * 4, from + endColumn * 4),
                ((y + row) * target.width + x + firstColumn) * 4
            );
        }
    }

    createImageData(width: number, height: number): ImageData {
        return {
            data: new Uint8ClampedArray(width * height * 4),
            width,
            height,
            colorSpace: 'srgb'
        } as ImageData;
    }

    /** All three `drawImage` forms; scaling is nearest-pixel and fractional offsets are rounded. */
    drawImage(source: unknown, ...args: number[]): void {
        const from = surfaceOf(source);
        if (!from) return;

        let [sx, sy, sw, sh] = [0, 0, from.width, from.height];
        let [dx, dy, dw, dh] = [args[0] ?? 0, args[1] ?? 0, from.width, from.height];
        if (args.length === 4) [dx, dy, dw, dh] = args;
        if (args.length === 8) [sx, sy, sw, sh, dx, dy, dw, dh] = args;
        if (sw <= 0 || sh <= 0 || dw <= 0 || dh <= 0) return;

        const left = Math.round(dx * this.scaleX + this.shiftX);
        const top = Math.round(dy * this.scaleY + this.shiftY);
        const box = this.visible(dx, dy, dw, dh);
        dw = Math.round(dw * this.scaleX);
        dh = Math.round(dh * this.scaleY);
        if (dw <= 0 || dh <= 0) return;
        const sample = (x: number, y: number): number => {
            if (x < left || x >= left + dw || y < top || y >= top + dh) return 0;
            const sourceRow = Math.floor(sy + ((y - top + 0.5) * sh) / dh);
            const sourceColumn = Math.floor(sx + ((x - left + 0.5) * sw) / dw);
            if (sourceRow < 0 || sourceRow >= from.height) return 0;
            if (sourceColumn < 0 || sourceColumn >= from.width) return 0;
            return from.data[(sourceRow * from.width + sourceColumn) * 4 + 3] / 255;
        };
        this.drawShadow(sample, { left, top, right: left + dw, bottom: top + dh });

        if (dw === sw && dh === sh && Number.isInteger(sx) && Number.isInteger(sy)) {
            this.drawUnscaled(from, box, sx - left, sy - top);
            return;
        }

        const { data, width: stride } = this.canvas;
        const sourceColumns = new Int32Array(Math.max(0, box.right - box.left));
        for (let column = box.left; column < box.right; column++) {
            sourceColumns[column - box.left] = Math.floor(sx + ((column - left + 0.5) * sw) / dw);
        }
        for (let row = box.top; row < box.bottom; row++) {
            const sourceRow = Math.floor(sy + ((row - top + 0.5) * sh) / dh);
            if (sourceRow < 0 || sourceRow >= from.height) continue;
            for (let column = box.left; column < box.right; column++) {
                const sourceColumn = sourceColumns[column - box.left];
                if (sourceColumn < 0 || sourceColumn >= from.width) continue;
                const offset = (sourceRow * from.width + sourceColumn) * 4;
                compositePixel(
                    data,
                    (row * stride + column) * 4,
                    this.globalCompositeOperation,
                    from.data[offset],
                    from.data[offset + 1],
                    from.data[offset + 2],
                    (from.data[offset + 3] / 255) * this.globalAlpha
                );
            }
        }
    }

    /** Fast path of unscaled `drawImage`; target `(x, y)` reads source `(x + columnShift, ...)`. */
    private drawUnscaled(from: Surface, box: Box, columnShift: number, rowShift: number): void {
        const { data, width: stride } = this.canvas;
        const source = from.data;
        const operation = this.globalCompositeOperation;
        const alphaScale = this.globalAlpha;
        const firstColumn = Math.max(box.left, -columnShift);
        const endColumn = Math.min(box.right, from.width - columnShift);
        const firstRow = Math.max(box.top, -rowShift);
        const endRow = Math.min(box.bottom, from.height - rowShift);
        if (endColumn <= firstColumn) return;
        const plainCopy = operation === 'copy' && alphaScale >= 1;
        const plainOver = operation === 'source-over' && alphaScale >= 1;

        for (let row = firstRow; row < endRow; row++) {
            let target = (row * stride + firstColumn) * 4;
            let offset = ((row + rowShift) * from.width + firstColumn + columnShift) * 4;
            if (plainCopy) {
                data.set(source.subarray(offset, offset + (endColumn - firstColumn) * 4), target);
                continue;
            }
            for (let column = firstColumn; column < endColumn; column++) {
                const alpha = source[offset + 3];
                if (plainOver && alpha === 255) {
                    data[target] = source[offset];
                    data[target + 1] = source[offset + 1];
                    data[target + 2] = source[offset + 2];
                    data[target + 3] = 255;
                } else if (!(plainOver && alpha === 0 && data[target + 3] !== 0)) {
                    compositePixel(
                        data,
                        target,
                        operation,
                        source[offset],
                        source[offset + 1],
                        source[offset + 2],
                        (alpha / 255) * alphaScale
                    );
                }
                target += 4;
                offset += 4;
            }
        }
    }
}

export class FakeCanvas {
    width: number;
    height: number;
    data: Uint8ClampedArray;
    private context: FakeContext | null = null;

    constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        this.data = new Uint8ClampedArray(width * height * 4);
    }

    getContext(kind: string): FakeContext | null {
        if (kind !== '2d') return null;
        if (!this.context) {
            if (contextsLeft <= 0) return null;
            contextsLeft -= 1;
            this.context = new FakeContext(this);
        }
        return this.context;
    }
}

let contextsLeft = Number.POSITIVE_INFINITY;

/**
 * Runs `run` with only `allowed` new 2D contexts available, like a browser out of memory.
 * Canvases that already have a context keep it.
 */
export function withContextLimit<T>(allowed: number, run: () => T): T {
    contextsLeft = allowed;
    try {
        return run();
    } finally {
        contextsLeft = Number.POSITIVE_INFINITY;
    }
}

/**
 * Path object. Only rectangles are remembered and filled; other commands are accepted and
 * ignored. A closed outline of four axis-aligned corners, drawn with lines or curves, counts as a
 * rectangle (how the pen tool builds one).
 */
class FakePath2D {
    readonly rects: [number, number, number, number][] = [];
    private outline: [number, number][] = [];

    addPath(path: unknown): void {
        if (path instanceof FakePath2D) this.rects.push(...path.rects);
    }
    closePath(): void {
        const rect = outlineRect(this.outline);
        if (rect) this.rects.push(rect);
        this.outline = [];
    }
    moveTo(x: number, y: number): void {
        this.outline = [[x, y]];
    }
    lineTo(x: number, y: number): void {
        this.outline.push([x, y]);
    }
    bezierCurveTo(...args: number[]): void {
        this.outline.push([args[4], args[5]]);
    }
    quadraticCurveTo(): void {}
    arc(): void {}
    arcTo(): void {}
    ellipse(): void {}
    rect(x: number, y: number, width: number, height: number): void {
        this.rects.push([x, y, width, height]);
    }
    roundRect(): void {}
}

/** Both constructor forms. Like the browser, it wraps the given array without copying. */
class FakeImageData {
    readonly data: Uint8ClampedArray<ArrayBuffer>;
    readonly width: number;
    readonly height: number;
    readonly colorSpace = 'srgb';

    constructor(
        dataOrWidth: Uint8ClampedArray<ArrayBuffer> | number,
        widthOrHeight: number,
        height?: number
    ) {
        if (typeof dataOrWidth === 'number') {
            this.width = dataOrWidth;
            this.height = widthOrHeight;
            this.data = new Uint8ClampedArray(dataOrWidth * widthOrHeight * 4);
            return;
        }
        this.width = widthOrHeight;
        this.height = height ?? dataOrWidth.length / 4 / widthOrHeight;
        if (dataOrWidth.length !== this.width * this.height * 4) {
            throw new RangeError('ImageData length does not match its size');
        }
        this.data = dataOrWidth;
    }
}

/** Bounds of an outline whose vertices are the four corners of an axis-aligned rectangle. */
function outlineRect(points: [number, number][]): [number, number, number, number] | null {
    const [first] = points;
    const last = points.at(-1);
    const corners =
        first && last && first[0] === last[0] && first[1] === last[1]
            ? points.slice(0, -1)
            : points;
    if (corners.length !== 4) return null;
    const alongAxes = corners.every(([x, y], index) => {
        const [nextX, nextY] = corners[(index + 1) % corners.length];
        return x === nextX || y === nextY;
    });
    const xs = corners.map(([x]) => x);
    const ys = corners.map(([, y]) => y);
    if (!alongAxes || new Set(xs).size !== 2 || new Set(ys).size !== 2) return null;
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    return [left, top, Math.max(...xs) - left, Math.max(...ys) - top];
}

/** Replaces `OffscreenCanvas` and `Path2D` for the test run. */
export function installFakeCanvas(): void {
    globalThis.OffscreenCanvas = FakeCanvas as unknown as typeof OffscreenCanvas;
    globalThis.Path2D ??= FakePath2D as unknown as typeof Path2D;
    globalThis.ImageData ??= FakeImageData as unknown as typeof ImageData;
}
