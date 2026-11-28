import type { BlendMode } from '#lib/types/designer.js';

/**
 * GPU compositing shaders. Texture row `y` is document row `y`, so `gl_FragCoord` is the document
 * pixel; only `present` flips. Colour is premultiplied RGBA. `unpremultiplied8` uses a table
 * captured from the browser (`unpremultiplyTable`), since `getImageData` rounds its own way.
 */

/** Blend mode number in the blend shader is the index in this list. */
export const GPU_BLEND_MODES: readonly BlendMode[] = [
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

export function blendModeCode(mode: BlendMode): number {
    return Math.max(0, GPU_BLEND_MODES.indexOf(mode));
}

export const VERTEX = `#version 300 es
void main() {
    vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
    gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

export const HEADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
out vec4 color;

ivec2 here() {
    return ivec2(gl_FragCoord.xy);
}

vec4 placed(sampler2D image, ivec4 rect, ivec2 point) {
    ivec2 local = point - rect.xy;
    if (local.x < 0 || local.y < 0 || local.x >= rect.z || local.y >= rect.w) return vec4(0.0);
    return texelFetch(image, local, 0);
}

uniform sampler2D unpremultiplyTable;

vec3 unpremultiplied8(vec4 pixel) {
    int alpha = int(pixel.a * 255.0 + 0.5);
    if (alpha == 0) return vec3(0.0);
    ivec3 bytes = min(ivec3(pixel.rgb * 255.0 + 0.5), ivec3(alpha));
    return vec3(
        texelFetch(unpremultiplyTable, ivec2(bytes.r, alpha), 0).r,
        texelFetch(unpremultiplyTable, ivec2(bytes.g, alpha), 0).r,
        texelFetch(unpremultiplyTable, ivec2(bytes.b, alpha), 0).r
    ) * 255.0;
}
`;

const NOISE = `
float noiseAt(ivec2 point, uint salt) {
    uint h = (uint(point.x) * 0x27d4eb2du) ^ (uint(point.y) * 0x165667b1u) ^ (salt * 0x9e3779b1u);
    h = (h ^ (h >> 15u)) * 0x85ebca6bu;
    h = (h ^ (h >> 13u)) * 0xc2b2ae35u;
    h ^= h >> 16u;
    return float(h) / 4294967296.0;
}
`;

const BLEND_FUNCTIONS = `${NOISE}
float screenChannel(float b, float s) {
    return b + s - b * s;
}

float hardLightChannel(float b, float s) {
    return s <= 0.5 ? 2.0 * b * s : screenChannel(b, 2.0 * s - 1.0);
}

float mixChannel(int mode, float b, float s) {
    switch (mode) {
        case 1: return b * s;
        case 2: return screenChannel(b, s);
        case 3: return hardLightChannel(s, b);
        case 4: return min(b, s);
        case 5: return max(b, s);
        case 6:
            if (b <= 0.0) return 0.0;
            return s >= 1.0 ? 1.0 : min(1.0, b / (1.0 - s));
        case 7:
            if (b >= 1.0) return 1.0;
            return s <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - b) / s);
        case 8: return hardLightChannel(b, s);
        case 9: {
            if (s <= 0.5) return b - (1.0 - 2.0 * s) * b * (1.0 - b);
            float d = b <= 0.25 ? ((16.0 * b - 12.0) * b + 4.0) * b : sqrt(b);
            return b + (2.0 * s - 1.0) * (d - b);
        }
        case 10: return abs(b - s);
        case 11: return b + s - 2.0 * b * s;
        case 16: return max(0.0, b + s - 1.0);
        case 18: return min(1.0, b + s);
        case 20:
            if (s <= 0.0) return 0.0;
            if (s >= 1.0) return 1.0;
            if (s <= 0.5) return 1.0 - min(1.0, (1.0 - b) / (2.0 * s));
            return min(1.0, b / (2.0 * (1.0 - s)));
        case 21: return clamp(b + 2.0 * s - 1.0, 0.0, 1.0);
        case 22: return s <= 0.5 ? min(b, 2.0 * s) : max(b, 2.0 * s - 1.0);
        case 23: return floor(b * 255.0 + 0.5) + floor(s * 255.0 + 0.5) >= 255.0 ? 1.0 : 0.0;
        case 24: return max(0.0, b - s);
        case 25:
            if (s <= 0.0) return b <= 0.0 ? 0.0 : 1.0;
            return min(1.0, b / s);
    }
    return s;
}

float lum(vec3 c) {
    return 0.3 * c.r + 0.59 * c.g + 0.11 * c.b;
}

int lumOrder(vec3 s, vec3 b) {
    ivec3 delta = ivec3(floor(s * 255.0 + 0.5)) - ivec3(floor(b * 255.0 + 0.5));
    return 30 * delta.r + 59 * delta.g + 11 * delta.b;
}

vec3 clipColor(vec3 c) {
    float l = lum(c);
    float low = min(c.r, min(c.g, c.b));
    float high = max(c.r, max(c.g, c.b));
    if (low < 0.0) c = l + (c - l) * l / (l - low);
    if (high > 1.0) c = l + (c - l) * (1.0 - l) / (high - l);
    return c;
}

vec3 withLum(vec3 c, float l) {
    return clipColor(c + (l - lum(c)));
}

float satOf(vec3 c) {
    return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
}

vec3 withSat(vec3 c, float s) {
    float low = min(c.r, min(c.g, c.b));
    float high = max(c.r, max(c.g, c.b));
    if (high <= low) return vec3(0.0);
    return (c - low) * s / (high - low);
}

vec3 mixColor(int mode, vec3 b, vec3 s) {
    switch (mode) {
        case 12: return withLum(withSat(s, satOf(b)), lum(b));
        case 13: return withLum(withSat(b, satOf(s)), lum(b));
        case 14: return withLum(s, lum(b));
        case 15: return withLum(b, lum(s));
        case 17: return lumOrder(s, b) < 0 ? s : b;
        case 19: return lumOrder(s, b) > 0 ? s : b;
    }
    return vec3(mixChannel(mode, b.r, s.r), mixChannel(mode, b.g, s.g), mixChannel(mode, b.b, s.b));
}

vec4 blend(int mode, ivec2 point, vec4 base, vec4 raw, float opacity) {
    if (mode == 26) {
        float coverage = raw.a * opacity;
        if (coverage <= 0.0 || noiseAt(point, 7u) >= coverage) return base;
        return vec4(unpremultiplied8(raw) / 255.0, 1.0);
    }
    vec4 source = raw * (mode < 16 ? floor(opacity * 255.0 + 0.5) / 255.0 : opacity);
    float as = source.a;
    float ab = base.a;
    if (as <= 0.0) return base;
    if (mode == 0) return source + base * (1.0 - as);
    bool bytes = mode >= 16;
    vec3 cs = bytes ? unpremultiplied8(raw) / 255.0 : source.rgb / as;
    vec3 cb = bytes ? unpremultiplied8(base) / 255.0 : (ab > 0.0 ? base.rgb / ab : vec3(0.0));
    vec3 mixed = clamp(mixColor(mode, cb, cs), 0.0, 1.0);
    vec3 rgb = (1.0 - ab) * as * cs + (1.0 - as) * ab * cb + as * ab * mixed;
    return vec4(rgb, as + ab * (1.0 - as));
}
`;

/**
 * Places a source over the base with the blend mode. Per-pixel modes (16 and up) work on straight
 * bytes as the canvas does. Dissolve uses the same hash as `noiseAt` in `customBlend.ts`.
 */
export const BLEND = `${HEADER}${BLEND_FUNCTIONS}
uniform sampler2D base;
uniform sampler2D source;
uniform ivec4 sourceRect;
uniform int mode;
uniform float opacity;

void main() {
    ivec2 point = here();
    color = blend(mode, point, texelFetch(base, point, 0), placed(source, sourceRect, point), opacity);
}`;

/** Source multiplied by the coverage of up to two masks (`destination-in`). */
export const MASK = `${HEADER}
uniform sampler2D source;
uniform ivec4 sourceRect;
uniform sampler2D mask0;
uniform ivec4 mask0Rect;
uniform sampler2D mask1;
uniform ivec4 mask1Rect;
uniform int masks;

void main() {
    ivec2 point = here();
    vec4 pixel = placed(source, sourceRect, point);
    if (masks > 0) pixel *= placed(mask0, mask0Rect, point).a;
    if (masks > 1) pixel *= placed(mask1, mask1Rect, point).a;
    color = pixel;
}`;

/** Mask over black, shown while the mask is being edited. */
export const SHOW_MASK = `${HEADER}
uniform sampler2D mask0;
uniform ivec4 mask0Rect;

void main() {
    color = vec4(placed(mask0, mask0Rect, here()).rgb, 1.0);
}`;

/**
 * Replaces the base by the layer result at coverage times opacity (`placeCorrection`), rounding
 * to bytes per step like the canvas overlays. `dissolve` uses the noise of `dissolveReplace`.
 */
export const REPLACE = `${HEADER}
uniform sampler2D base;
uniform sampler2D corrected;
uniform sampler2D mask0;
uniform ivec4 mask0Rect;
uniform sampler2D mask1;
uniform ivec4 mask1Rect;
uniform int masks;
uniform float opacity;
uniform int dissolve;

${NOISE}

void main() {
    ivec2 point = here();
    float weight = dissolve == 1 ? opacity : floor(opacity * 255.0 + 0.5) / 255.0;
    if (masks > 0) weight *= placed(mask0, mask0Rect, point).a;
    if (masks > 1) weight *= placed(mask1, mask1Rect, point).a;
    if (dissolve == 1) {
        color = weight > 0.0 && noiseAt(point, 7u) < weight
            ? texelFetch(corrected, point, 0)
            : texelFetch(base, point, 0);
        return;
    }
    vec4 kept = floor(texelFetch(base, point, 0) * (1.0 - weight) * 255.0 + 0.5) / 255.0;
    vec4 added = floor(texelFetch(corrected, point, 0) * weight * 255.0 + 0.5) / 255.0;
    color = min(kept + added, vec4(1.0));
}`;

export const COPY = `${HEADER}
uniform sampler2D source;
uniform ivec4 sourceRect;

void main() {
    color = placed(source, sourceRect, here());
}`;

/** Straight colour in bytes for CPU reads: `readPixels` returns it as `ImageData` would. */
export const UNPREMULTIPLY = `${HEADER}
uniform sampler2D source;

void main() {
    vec4 pixel = texelFetch(source, here(), 0);
    color = vec4(unpremultiplied8(pixel) / 255.0, pixel.a);
}`;

/** Presents to the drawing buffer, whose rows run bottom to top. */
export const PRESENT = `${HEADER}
uniform sampler2D source;
uniform int height;

void main() {
    ivec2 point = here();
    color = texelFetch(source, ivec2(point.x, height - 1 - point.y), 0);
}`;

/**
 * Downscaled copy: the mean over a source cell, the document pixels covered by one copy pixel,
 * as `drawImage` does with high smoothing quality.
 */
export const DOWNSCALE = `${HEADER}
uniform sampler2D source;
uniform vec2 ratio;
uniform ivec2 sourceSize;

void main() {
    ivec2 point = here();
    ivec2 from = ivec2(floor(vec2(point) * ratio));
    ivec2 to = max(from + 1, ivec2(ceil(vec2(point + 1) * ratio)));
    to = min(to, sourceSize);
    vec4 sum = vec4(0.0);
    for (int y = from.y; y < to.y; y++) {
        for (int x = from.x; x < to.x; x++) sum += texelFetch(source, ivec2(x, y), 0);
    }
    vec2 cells = vec2(to - from);
    color = sum / (cells.x * cells.y);
}`;

/** Correction numbers in the shader. */
export const ADJUST_KIND = {
    lut: 0,
    hueSaturation: 1,
    channelMixer: 2,
    threshold: 3,
    desaturate: 4,
    gradientMap: 5,
    colorBalance: 6
} as const;

/**
 * Per-pixel corrections. The colour before a correction is straight and in whole bytes as
 * `getImageData` returns it, and it is rounded to a byte afterwards, as the canvas composite does;
 * the tables come from the same code.
 */
export const ADJUST = `${HEADER}
uniform sampler2D source;
uniform sampler2D table;
uniform int kind;
uniform vec4 params0;
uniform vec4 params1;
uniform vec4 params2;
uniform vec4 params3;

float luminance(vec3 c) {
    return 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
}

float tableAt(float index, int channel) {
    return texelFetch(table, ivec2(int(clamp(index, 0.0, 255.0)), 0), 0)[channel] * 255.0;
}

vec3 rgbToHsl(vec3 c) {
    vec3 n = c / 255.0;
    float high = max(n.r, max(n.g, n.b));
    float low = min(n.r, min(n.g, n.b));
    float l = (high + low) / 2.0;
    if (high == low) return vec3(0.0, 0.0, l);
    float d = high - low;
    float s = l > 0.5 ? d / (2.0 - high - low) : d / (high + low);
    float h;
    if (high == n.r) h = ((n.g - n.b) / d + (n.g < n.b ? 6.0 : 0.0)) / 6.0;
    else if (high == n.g) h = ((n.b - n.r) / d + 2.0) / 6.0;
    else h = ((n.r - n.g) / d + 4.0) / 6.0;
    return vec3(h, s, l);
}

float hueToRgb(float p, float q, float t) {
    if (t < 0.0) t += 1.0;
    if (t > 1.0) t -= 1.0;
    if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
    if (t < 0.5) return q;
    if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
    return p;
}

vec3 hslToRgb(vec3 hsl) {
    float h = hsl.x;
    float s = hsl.y;
    float l = hsl.z;
    if (s == 0.0) return vec3(l);
    float q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
    float p = 2.0 * l - q;
    return vec3(hueToRgb(p, q, h + 1.0 / 3.0), hueToRgb(p, q, h), hueToRgb(p, q, h - 1.0 / 3.0));
}

vec3 hueSaturation(vec3 c) {
    vec3 hsl = rgbToHsl(c);
    float hue = params0.x;
    float saturation = params0.y;
    float lightness = params0.z;
    bool colorize = params0.w > 0.5;
    float sourceHue = hsl.x * 360.0;
    float nextHue = colorize ? mod(mod(hue, 360.0) + 360.0, 360.0) : mod(mod(sourceHue + hue, 360.0) + 360.0, 360.0);
    float nextSaturation = colorize ? clamp(50.0 + saturation, 0.0, 100.0) : clamp(hsl.y * 100.0 + saturation, 0.0, 100.0);
    float nextLightness = clamp(hsl.z * 100.0 + lightness, 0.0, 100.0);
    return trunc(hslToRgb(vec3(nextHue / 360.0, nextSaturation / 100.0, nextLightness / 100.0)) * 255.0);
}

float mixOf(vec4 mix, vec3 c) {
    return (mix.x * c.r + mix.y * c.g + mix.z * c.b) / 100.0 + mix.w / 100.0 * 255.0;
}

vec3 colorBalance(vec3 c) {
    float before = luminance(c);
    float normalized = before / 255.0;
    float shadows = max(0.0, 1.0 - normalized * 2.0);
    float highlights = max(0.0, normalized * 2.0 - 1.0);
    float midtones = 1.0 - shadows - highlights;
    vec3 shift = (params0.xyz * shadows + params1.xyz * midtones + params2.xyz * highlights) * 1.275;
    vec3 next = clamp(c + shift, 0.0, 255.0);
    if (params3.x > 0.5) next = clamp(next + (before - luminance(next)), 0.0, 255.0);
    return next;
}

void main() {
    vec4 pixel = texelFetch(source, here(), 0);
    if (pixel.a <= 0.0) {
        color = vec4(0.0);
        return;
    }
    vec3 c = unpremultiplied8(pixel);
    vec3 next;
    switch (kind) {
        case 0:
            next = vec3(tableAt(c.r, 0), tableAt(c.g, 1), tableAt(c.b, 2));
            break;
        case 1:
            next = hueSaturation(c);
            break;
        case 2:
            next = params3.x > 0.5
                ? vec3(clamp(mixOf(params0, c), 0.0, 255.0))
                : clamp(vec3(mixOf(params0, c), mixOf(params1, c), mixOf(params2, c)), 0.0, 255.0);
            break;
        case 3:
            next = vec3(luminance(c) >= params0.x ? 255.0 : 0.0);
            break;
        case 4:
            next = vec3(clamp(luminance(c), 0.0, 255.0));
            break;
        case 5: {
            float index = floor(luminance(c) + 0.5);
            next = vec3(tableAt(index, 0), tableAt(index, 1), tableAt(index, 2));
            break;
        }
        default:
            next = colorBalance(c);
    }
    color = vec4(floor(next + 0.5) / 255.0 * pixel.a, pixel.a);
}`;

/**
 * One blur pass along an axis: a kernel or a moving average with a `2·radius + 1` window. The
 * edge pixel repeats past the composite area, as in the canvas composite, which blurs only the
 * read area.
 */
export const BLUR = `${HEADER}
uniform sampler2D source;
uniform ivec4 area;
uniform ivec2 axis;
uniform int radius;
uniform int useKernel;
uniform sampler2D kernel;

void main() {
    ivec2 point = here();
    ivec2 low = area.xy;
    ivec2 high = area.xy + area.zw - 1;
    vec4 sum = vec4(0.0);
    for (int k = -radius; k <= radius; k++) {
        ivec2 at = clamp(point + axis * k, low, high);
        float weight = useKernel == 1 ? texelFetch(kernel, ivec2(k + radius, 0), 0).r : 1.0;
        sum += texelFetch(source, at, 0) * weight;
    }
    color = useKernel == 1 ? sum : sum / float(2 * radius + 1);
}`;

/** Effect numbers in the `paints` and `modes` arrays of the style shader. */
export const STYLE_EFFECT = {
    dropShadow: 0,
    outerGlow: 1,
    innerShadow: 2,
    innerGlow: 3,
    satin: 4,
    colorOverlay: 5,
    gradientOverlay: 6,
    patternOverlay: 7,
    stroke: 8,
    highlight: 9,
    lowlight: 10
} as const;

/** Plane array layers and strength table rows of the style shader. */
export const STYLE_PLANE = {
    shadow: 0,
    glow: 1,
    outerStroke: 2,
    innerStroke: 3,
    satin: 4,
    innerGlow: 5,
    innerShadow: 6,
    bevel: 7
} as const;

export const STYLE_RESPONSE = {
    shadow: 0,
    glow: 1,
    innerShadow: 2,
    innerGlow: 3,
    satin: 4,
    gloss: 5
} as const;

/** Effect planes live in an `R32UI` work texture over `box` plus a blur margin; zero outside. */
const PLANE_HEADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp usampler2D;
out uvec4 color;
uniform ivec4 box;

ivec2 here() {
    return ivec2(gl_FragCoord.xy);
}

bool inBox(ivec2 point) {
    return all(greaterThanEqual(point, box.xy)) && all(lessThan(point, box.xy + box.zw));
}
`;

/** Layer alpha or its inverse within the frame: the plane silhouette before growing. */
export const PLANE_SHAPE = `${PLANE_HEADER}
uniform sampler2D content;
uniform int outside;

void main() {
    ivec2 point = here();
    uint level = 0u;
    if (inBox(point)) {
        uint alpha = uint(texelFetch(content, point - box.xy, 0).a * 255.0 + 0.5);
        level = outside == 1 ? 255u - alpha : alpha;
    }
    color = uvec4(level, 0u, 0u, 1u);
}`;

/** Growth step `dilate`: shifted copies layered like Skia `source-over`, `s + ⌊d·(256-s)/256⌋`. */
export const PLANE_DILATE = `${PLANE_HEADER}
uniform usampler2D source;
uniform ivec2 steps[8];
uniform int count;

uint at(ivec2 point) {
    return inBox(point) ? texelFetch(source, point, 0).r : 0u;
}

void main() {
    ivec2 point = here();
    uint level = at(point);
    if (inBox(point)) {
        for (int i = 0; i < count; i++) {
            uint copy = at(point - steps[i]);
            level = copy + ((level * (256u - copy)) >> 8);
        }
    }
    color = uvec4(level, 0u, 0u, 1u);
}`;

/** One `shadowBlur` box along an axis; the last pass divides like Skia. */
export const PLANE_BOX = `${PLANE_HEADER}
uniform usampler2D source;
uniform ivec2 axis;
uniform ivec2 window;
uniform int factor;
uniform int rounding;

uint mulhi(uint a, uint b) {
    uint aLow = a & 0xFFFFu;
    uint aHigh = a >> 16;
    uint bLow = b & 0xFFFFu;
    uint bHigh = b >> 16;
    uint low = aLow * bLow;
    uint across = aHigh * bLow;
    uint down = aLow * bHigh;
    uint middle = (low >> 16) + (across & 0xFFFFu) + (down & 0xFFFFu);
    return aHigh * bHigh + (across >> 16) + (down >> 16) + (middle >> 16);
}

void main() {
    ivec2 point = here();
    ivec2 size = textureSize(source, 0);
    uint sum = 0u;
    for (int k = window.x; k <= window.y; k++) {
        ivec2 at = point + axis * k;
        if (all(greaterThanEqual(at, ivec2(0))) && all(lessThan(at, size))) {
            sum += texelFetch(source, at, 0).r;
        }
    }
    color = uvec4(factor > 0 ? mulhi(sum + uint(rounding), uint(factor)) : sum, 0u, 0u, 1u);
}`;

/** Finished plane: the work texture shifted by `offset` bilinearly; may differ by one level. */
export const PLANE_SHIFT = `${HEADER}
precision highp usampler2D;
uniform usampler2D source;
uniform ivec4 box;
uniform vec2 offset;

float at(ivec2 point, ivec2 size) {
    bool inside = all(greaterThanEqual(point, ivec2(0))) && all(lessThan(point, size));
    return inside ? float(texelFetch(source, point, 0).r) : 0.0;
}

void main() {
    ivec2 size = textureSize(source, 0);
    vec2 from = vec2(here() + box.xy) - offset;
    ivec2 corner = ivec2(floor(from));
    vec2 f = from - floor(from);
    float top = mix(at(corner, size), at(corner + ivec2(1, 0), size), f.x);
    float bottom = mix(at(corner + ivec2(0, 1), size), at(corner + ivec2(1, 1), size), f.x);
    color = vec4(floor(mix(top, bottom, f.y) + 0.5) / 255.0, 0.0, 0.0, 1.0);
}`;

/** Chisel heights; distance is exact only up to `reach`, as column then row passes. */
const HEIGHT_HEADER = `${HEADER}
uniform sampler2D content;
uniform int reach;

const float FAR = 1e30;

bool solid(ivec2 point) {
    return texelFetch(content, point, 0).a * 255.0 + 0.5 >= 128.0;
}
`;

/** Squared distance along a column: `r` to the nearest transparent (below 128), `g` to opaque. */
export const HEIGHT_COLUMNS = `${HEIGHT_HEADER}
void main() {
    ivec2 point = here();
    int rows = textureSize(content, 0).y;
    vec2 nearest = vec2(FAR);
    for (int dy = -reach; dy <= reach; dy++) {
        int y = point.y + dy;
        if (y < 0 || y >= rows) continue;
        float squared = float(dy * dy);
        if (solid(ivec2(point.x, y))) nearest.y = min(nearest.y, squared);
        else nearest.x = min(nearest.x, squared);
    }
    color = vec4(nearest, 0.0, 1.0);
}`;

/** Height `(signed distance + lead) / size` clamped to 0..1, as `chiselHeights`. */
export const HEIGHT_ROWS = `${HEIGHT_HEADER}
uniform sampler2D columns;
uniform vec2 shape;

void main() {
    ivec2 point = here();
    int width = textureSize(columns, 0).x;
    vec2 nearest = vec2(FAR);
    for (int dx = -reach; dx <= reach; dx++) {
        int x = point.x + dx;
        if (x < 0 || x >= width) continue;
        nearest = min(nearest, texelFetch(columns, ivec2(x, point.y), 0).rg + float(dx * dx));
    }
    float signed = solid(point) ? sqrt(nearest.x) - 0.5 : 0.5 - sqrt(nearest.y);
    color = vec4(clamp((signed + shape.y) / shape.x, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;

/** `boxBlur` mean window along an axis; the window is shorter past the frame edge. */
export const HEIGHT_BLUR = `${HEADER}
uniform sampler2D source;
uniform ivec2 axis;
uniform int radius;

void main() {
    ivec2 point = here();
    ivec2 size = textureSize(source, 0);
    float sum = 0.0;
    float count = 0.0;
    for (int k = -radius; k <= radius; k++) {
        ivec2 at = point + axis * k;
        if (all(greaterThanEqual(at, ivec2(0))) && all(lessThan(at, size))) {
            sum += texelFetch(source, at, 0).r;
            count += 1.0;
        }
    }
    color = vec4(sum / count, 0.0, 0.0, 1.0);
}`;

/**
 * Per-pixel composite of a styled layer, ported from `stylePass` in `layerStyles.ts`. Inputs are
 * straight bytes, the result is rounded and premultiplied like `putImageData`. Effects are
 * blended in one loop because ANGLE under Direct3D inlines every call, growing compilation to
 * tens of seconds.
 */
export const STYLE = `${HEADER}${BLEND_FUNCTIONS}
uniform sampler2D base;
uniform sampler2D content;
uniform sampler2D body;
uniform int hasBody;
uniform highp sampler2DArray planes;
uniform int planeLayers[8];
uniform sampler2D heights;
uniform int bevelInside;
uniform int bevelOutside;
uniform int pillow;
uniform vec4 light;
uniform vec4 bevelShape;
uniform sampler2D tables;
uniform sampler2D gradients;
uniform sampler2D overlayPattern;
uniform float overlayCell;
uniform sampler2D strokePattern;
uniform float strokeCell;
uniform vec4 overlayGeometry;
uniform vec4 strokeGeometry;
uniform ivec4 box;
uniform vec4 frame;
uniform vec2 documentSize;
uniform vec4 paints[11];
uniform int modes[11];
uniform vec4 noise;
uniform ivec2 satinShift;
uniform int knockout;
uniform int satinInvert;
uniform int innerGlowEdge;
uniform int strokeFill;
uniform ivec4 enabled;
uniform int layerMode;
uniform int dissolve;
uniform float fill;
uniform float opacity;
uniform ivec4 channels;
uniform vec4 blendIfLayer[4];
uniform vec4 blendIfUnderlying[4];

const float TAU = 6.283185307179586;

vec3 styleMix(int mode, vec3 b, vec3 s) {
    if (mode == 17) return lum(s) < lum(b) ? s : b;
    if (mode == 19) return lum(s) > lum(b) ? s : b;
    if (mode == 23) return vec3(greaterThanEqual(b + s, vec3(1.0)));
    return mixColor(mode, b, s);
}

void paintOver(inout vec4 px, vec3 c, float as, int mode) {
    if (as <= 0.0) return;
    float ab = px.a;
    float ao = as + ab * (1.0 - as);
    float own = (1.0 - as) * ab;
    if (mode == 0 || ab <= 0.0) {
        px = vec4((own * px.rgb + as * c) / ao, ao);
        return;
    }
    float bare = (1.0 - ab) * as;
    float mixed = as * ab;
    vec3 m = styleMix(mode, px.rgb, c);
    px = vec4((own * px.rgb + bare * c + mixed * m) / ao, ao);
}

vec4 lerpPixel(vec4 from, vec4 to, float t) {
    float fa = from.a * (1.0 - t);
    float ta = to.a * t;
    float alpha = fa + ta;
    if (alpha <= 0.0) return vec4(0.0);
    return vec4((from.rgb * fa + to.rgb * ta) / alpha, alpha);
}

float tableAt(int row, int index) {
    return texelFetch(tables, ivec2(index, row), 0).r;
}

int planeAt(int plane, ivec2 local) {
    int layer = planeLayers[plane];
    if (layer < 0) return 0;
    return int(texelFetch(planes, ivec3(local, layer), 0).r * 255.0 + 0.5);
}

bool insideBox(ivec2 local) {
    return local.x >= 0 && local.y >= 0 && local.x < box.z && local.y < box.w;
}

float gradientPosition(vec4 geometry, vec2 doc) {
    int kind = int(geometry.x);
    float angle = geometry.y;
    float c = cos(angle);
    float s = sin(angle);
    float span = max(1e-6, (abs(c) * documentSize.x + abs(s) * documentSize.y) * geometry.z / 100.0);
    float halfSpan = span / 2.0;
    vec2 d = doc - documentSize / 2.0;
    if (kind == 0) return 0.5 + (d.x * c - d.y * s) / span;
    if (kind == 1) return length(d) / halfSpan;
    if (kind == 2) return abs(d.x * c - d.y * s) / halfSpan;
    if (kind == 3) return (abs(d.x * c - d.y * s) + abs(d.x * s + d.y * c)) / halfSpan;
    float turn = atan(-d.y, d.x) - angle;
    return fract(turn / TAU);
}

vec4 gradientPaint(int row, vec4 geometry, vec2 doc) {
    float t = clamp(gradientPosition(geometry, doc), 0.0, 1.0);
    if (geometry.w > 0.5) t = 1.0 - t;
    return texelFetch(gradients, ivec2(int(floor(t * 255.0 + 0.5)), row), 0);
}

vec4 patternPaint(sampler2D tile, float cell, vec2 doc) {
    vec2 size = vec2(textureSize(tile, 0));
    vec2 at = floor(doc / cell);
    at -= size * floor(at / size);
    return vec4(texelFetch(tile, ivec2(at), 0).rgb, 1.0);
}

vec4 solidPaint(int effect) {
    return vec4(paints[effect].rgb, 1.0);
}

vec4 strokePaint(vec2 doc) {
    if (strokeFill == 1) return gradientPaint(1, strokeGeometry, doc);
    if (strokeFill == 2) return patternPaint(strokePattern, strokeCell, doc);
    return solidPaint(8);
}

const int INNER = 0;
const int KNOCKED = 1;
const int OWN = 2;
const int MAX_OPS = 20;
const int COPY_OP = -1;

int opTarget[MAX_OPS];
int opSource[MAX_OPS];
vec3 opColor[MAX_OPS];
float opAmount[MAX_OPS];
int opMode[MAX_OPS];
int opCount = 0;

void push(int target, int source, vec3 c, float amount, int mode) {
    opTarget[opCount] = target;
    opSource[opCount] = source;
    opColor[opCount] = c;
    opAmount[opCount] = amount;
    opMode[opCount] = mode;
    opCount++;
}

void lay(int target, vec4 paint, ivec2 cell, float coverage, int effect) {
    if (coverage <= 0.0) return;
    float amount = paint.a * coverage * paints[effect].w;
    int mode = modes[effect];
    if (mode == 26) {
        if (noiseAt(cell, 7u) < amount) push(target, -1, paint.rgb, 1.0, 0);
        return;
    }
    push(target, -1, paint.rgb, amount, mode);
}

float withNoise(float value, float amount, ivec2 cell, uint salt) {
    return amount > 0.0 ? value * (1.0 - amount / 100.0 * noiseAt(cell, salt)) : value;
}

float heightAt(ivec2 local) {
    ivec2 at = clamp(local, ivec2(0), box.zw - 1);
    if (planeLayers[7] >= 0) return float(planeAt(7, at)) / 255.0;
    return texelFetch(heights, at, 0).r;
}

float bevelShade(ivec2 local) {
    float slope = bevelShape.x;
    float gx = ((heightAt(local + ivec2(1, 0)) - heightAt(local - ivec2(1, 0))) / 2.0) * slope;
    float gy = ((heightAt(local + ivec2(0, 1)) - heightAt(local - ivec2(0, 1))) / 2.0) * slope;
    float size = sqrt(gx * gx + gy * gy + 1.0);
    return (-gx * light.x - gy * light.y + light.z) / size - light.z;
}

void shade(int target, float amount, ivec2 cell) {
    if (amount == 0.0) return;
    int effect = amount > 0.0 ? 9 : 10;
    float reach = amount > 0.0 ? amount / bevelShape.y : -amount / bevelShape.z;
    float strength = tableAt(5, int(floor(min(1.0, reach) * 255.0 + 0.5)));
    lay(target, solidPaint(effect), cell, strength, effect);
}

float satinAt(ivec2 local) {
    return insideBox(local) ? float(planeAt(4, local)) / 255.0 : 0.0;
}

void groupEffects(int target, ivec2 local, ivec2 cell, vec2 doc) {
    if (enabled.z == 1) lay(target, patternPaint(overlayPattern, overlayCell, doc), cell, 1.0, 7);
    if (enabled.y == 1) lay(target, gradientPaint(0, overlayGeometry, doc), cell, 1.0, 6);
    if (enabled.x == 1) lay(target, solidPaint(5), cell, 1.0, 5);
    if (planeLayers[4] >= 0) {
        float value = abs(satinAt(local + satinShift) - satinAt(local - satinShift));
        float strength = tableAt(4, int(floor(value * 255.0 + 0.5)));
        lay(target, solidPaint(4), cell, satinInvert == 1 ? 1.0 - strength : strength, 4);
    }
    if (planeLayers[5] >= 0) {
        int value = planeAt(5, local);
        float strength = tableAt(3, innerGlowEdge == 1 ? value : 255 - value);
        lay(target, solidPaint(3), cell, withNoise(strength, noise.w, cell, 3u), 3);
    }
}

float blendIfAt(vec4 range, float value) {
    if (value < range.x || value > range.w) return 0.0;
    float weight = 1.0;
    if (value < range.y) weight = (value - range.x) / (range.y - range.x);
    if (value > range.z) weight = min(weight, (range.w - value) / (range.w - range.z));
    return weight;
}

float blendIfWeight(vec4 ranges[4], vec3 bytes) {
    float gray = floor(0.3 * bytes.r + 0.59 * bytes.g + 0.11 * bytes.b + 0.5);
    return blendIfAt(ranges[0], gray) * blendIfAt(ranges[1], bytes.r) *
        blendIfAt(ranges[2], bytes.g) * blendIfAt(ranges[3], bytes.b);
}

vec4 premultipliedBytes(vec4 bytes) {
    return vec4(bytes.rgb * bytes.a / 255.0, bytes.a) / 255.0;
}

void main() {
    ivec2 point = here();
    vec4 under = texelFetch(base, point, 0);
    ivec2 local = point - box.xy;
    if (!insideBox(local)) {
        color = under;
        return;
    }
    vec4 backdrop = vec4(unpremultiplied8(under), floor(under.a * 255.0 + 0.5));
    vec4 layerBytes = floor(texelFetch(content, local, 0) * 255.0 + 0.5);
    float alpha = layerBytes.a / 255.0;
    int shadowValue = planeAt(0, local);
    int glowValue = planeAt(1, local);
    int outerStrokeValue = planeAt(2, local);
    if (alpha == 0.0 && bevelOutside == 0 && shadowValue == 0 && glowValue == 0 && outerStrokeValue == 0) {
        color = premultipliedBytes(backdrop);
        return;
    }
    vec2 doc = frame.xy + gl_FragCoord.xy / frame.z;
    ivec2 cell = ivec2(floor(doc));

    vec4 before = backdrop / 255.0;
    if (shadowValue > 0 && knockout == 0) {
        lay(INNER, solidPaint(0), cell, withNoise(tableAt(0, shadowValue), noise.x, cell, 1u), 0);
    }
    push(KNOCKED, INNER, vec3(0.0), 0.0, COPY_OP);
    if (shadowValue > 0 && knockout == 1) {
        lay(KNOCKED, solidPaint(0), cell, withNoise(tableAt(0, shadowValue), noise.x, cell, 1u), 0);
    }
    if (glowValue > 0) {
        lay(KNOCKED, solidPaint(1), cell, withNoise(tableAt(1, glowValue), noise.y, cell, 2u), 1);
    }
    int innerStrokeValue = planeAt(3, local);
    vec4 stroke = outerStrokeValue > 0 || innerStrokeValue > 0 ? strokePaint(doc) : vec4(0.0);
    if (outerStrokeValue > 0) lay(KNOCKED, stroke, cell, float(outerStrokeValue) / 255.0, 8);
    float outerShade = 0.0;
    float innerShade = 0.0;
    if ((bevelOutside == 1 && alpha < 1.0) || bevelInside == 1) {
        float amount = bevelShade(local);
        outerShade = pillow == 1 ? -amount : amount;
        innerShade = amount;
    }
    if (bevelOutside == 1 && alpha < 1.0) shade(KNOCKED, outerShade, cell);

    float layerOpacity = opacity;
    float coverage = alpha;
    if (coverage > 0.0) coverage *= blendIfWeight(blendIfLayer, layerBytes.rgb);
    if (coverage > 0.0) coverage *= blendIfWeight(blendIfUnderlying, backdrop.rgb);
    if (coverage > 0.0) {
        float bodyFill = dissolve == 1 ? (noiseAt(cell, 7u) < coverage * opacity * fill ? 1.0 : 0.0) : fill;
        if (hasBody == 1) {
            vec4 shaped = texelFetch(body, point, 0);
            float covered = min(1.0, floor(shaped.a * 255.0 + 0.5) / 255.0 / alpha);
            push(INNER, -1, unpremultiplied8(shaped) / 255.0, covered, layerMode);
        } else {
            vec3 own = layerBytes.rgb / 255.0;
            if (enabled.w == 0) push(INNER, -1, own, bodyFill, layerMode);
            groupEffects(enabled.w == 1 ? OWN : INNER, local, cell, doc);
            if (enabled.w == 1) push(INNER, OWN, own, bodyFill, layerMode);
            int innerShadowValue = planeAt(6, local);
            if (innerShadowValue > 0) {
                float strength = withNoise(tableAt(2, innerShadowValue), noise.z, cell, 4u);
                lay(INNER, solidPaint(2), cell, strength, 2);
            }
            if (innerStrokeValue > 0) lay(INNER, stroke, cell, float(innerStrokeValue) / 255.0, 8);
            if (bevelInside == 1) shade(INNER, innerShade, cell);
        }
    }

    vec4 accumulated[3];
    accumulated[INNER] = before;
    accumulated[KNOCKED] = before;
    accumulated[OWN] = vec4(layerBytes.rgb / 255.0, 1.0);
    for (int i = 0; i < opCount; i++) {
        int target = opTarget[i];
        int source = opSource[i];
        if (opMode[i] == COPY_OP) {
            accumulated[target] = accumulated[source];
            continue;
        }
        vec4 px = accumulated[target];
        paintOver(px, source >= 0 ? accumulated[source].rgb : opColor[i], opAmount[i], opMode[i]);
        accumulated[target] = px;
    }

    vec4 result = accumulated[KNOCKED];
    if (coverage > 0.0) {
        if (dissolve == 0) {
            result = lerpPixel(accumulated[KNOCKED], accumulated[INNER], coverage);
        } else if (noiseAt(cell, 7u) < coverage * opacity) {
            result = accumulated[INNER];
            layerOpacity = 1.0;
        }
    }

    if (layerOpacity < 1.0) result = lerpPixel(before, result, layerOpacity);
    if (channels.x == 0) result.r = before.r;
    if (channels.y == 0) result.g = before.g;
    if (channels.z == 0) result.b = before.b;
    color = premultipliedBytes(floor(clamp(result, 0.0, 1.0) * 255.0 + 0.5));
}`;

/**
 * Blur result: colour no brighter than its alpha, in straight-colour bytes as `putImageData`
 * stores it after `filterPremultiplied`.
 */
export const BLUR_RESOLVE = `${HEADER}
uniform sampler2D source;

void main() {
    vec4 pixel = texelFetch(source, here(), 0);
    float alpha = clamp(pixel.a, 0.0, 1.0);
    float alpha8 = floor(alpha * 255.0 + 0.5);
    if (alpha * 255.0 < 0.5 || alpha8 <= 0.0) {
        color = vec4(0.0);
        return;
    }
    vec3 value = clamp(pixel.rgb, 0.0, alpha);
    vec3 straight = floor(value / alpha * 255.0 + 0.5);
    color = vec4(straight / 255.0 * (alpha8 / 255.0), alpha8 / 255.0);
}`;
