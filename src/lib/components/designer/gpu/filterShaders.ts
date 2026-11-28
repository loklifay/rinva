import { HEADER } from './shaders';

/**
 * Camera Raw and Surface Blur shaders, matching the canvas code in `filters/`. Passes clamp
 * neighbours to `area`; intermediate planes start at the area corner (`local`).
 */

const TABLES = `
const int TABLE_WIDTH = 1024;

float tableAt(sampler2D table, int index) {
    return texelFetch(table, ivec2(index % TABLE_WIDTH, index / TABLE_WIDTH), 0).r;
}

int nearest(float value, float resolution, int last) {
    return clamp(int(floor(value * resolution + 0.5)), 0, last);
}
`;

const DEVELOP = `${HEADER}${TABLES}
uniform sampler2D source;
uniform ivec4 area;
uniform sampler2D channels;
uniform int haze;
uniform float hazeStrength;
uniform float minTransmission;
uniform sampler2D hazeCoefficients;
uniform ivec4 hazeGrid;

float luma709(vec3 c) {
    return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
}

ivec3 straightBytes(vec4 pixel) {
    return ivec3(unpremultiplied8(pixel) + 0.5);
}

vec3 developed(ivec2 local) {
    ivec3 bytes = straightBytes(texelFetch(source, area.xy + local, 0));
    return vec3(
        texelFetch(channels, ivec2(bytes.r, 0), 0).r,
        texelFetch(channels, ivec2(bytes.g, 0), 0).g,
        texelFetch(channels, ivec2(bytes.b, 0), 0).b
    );
}

float cellPosition(int i, int origin, int factor, int cells, out int low) {
    float position = clamp((float(i + origin) + 0.5) / float(factor) - 0.5, 0.0, float(cells - 1));
    low = max(0, min(cells - 2, int(floor(position))));
    return cells < 2 ? 0.0 : position - float(low);
}

vec2 gridAt(sampler2D coarse, ivec4 grid, ivec2 local) {
    ivec2 cells = textureSize(coarse, 0);
    int left;
    int top;
    float right = cellPosition(local.x, grid.y, grid.x, cells.x, left);
    float down = cellPosition(local.y, grid.z, grid.x, cells.y, top);
    int nextX = min(left + 1, cells.x - 1);
    int nextY = min(top + 1, cells.y - 1);
    vec2 topLeft = texelFetch(coarse, ivec2(left, top), 0).xy;
    vec2 topRight = texelFetch(coarse, ivec2(nextX, top), 0).xy;
    vec2 bottomLeft = texelFetch(coarse, ivec2(left, nextY), 0).xy;
    vec2 bottomRight = texelFetch(coarse, ivec2(nextX, nextY), 0).xy;
    vec2 leftColumn = topLeft + (bottomLeft - topLeft) * down;
    vec2 rightColumn = topRight + (bottomRight - topRight) * down;
    return leftColumn + (rightColumn - leftColumn) * right;
}

vec3 dehazed(ivec2 local, vec3 c) {
    if (haze == 0) return c;
    float refined;
    if (haze == 2) {
        refined = min(1.0, min(c.r, min(c.g, c.b)));
    } else {
        vec2 coefficients = gridAt(hazeCoefficients, hazeGrid, local);
        refined = coefficients.x * luma709(c) + coefficients.y;
    }
    float t = max(minTransmission, 1.0 - hazeStrength * refined);
    return 1.0 - (1.0 - c) / t;
}
`;

/** Grid plane like `pool`: `mode` 0 is dark channel min and mean luma, 1 mean luma of `plane`. */
export const RAW_POOL = `${DEVELOP}
uniform sampler2D plane;
uniform int mode;
uniform ivec4 grid;

void main() {
    ivec2 cell = here();
    ivec2 from = max(ivec2(0), cell * grid.x - grid.yz);
    ivec2 to = min(area.zw, (cell + 1) * grid.x - grid.yz);
    float low = 1.0e30;
    float sum = 0.0;
    for (int y = from.y; y < to.y; y++) {
        for (int x = from.x; x < to.x; x++) {
            ivec2 local = ivec2(x, y);
            if (mode == 0) {
                vec3 c = developed(local);
                low = min(low, min(1.0, min(c.r, min(c.g, c.b))));
                sum += luma709(c);
            } else {
                sum += texelFetch(plane, local, 0).r;
            }
        }
    }
    float mean = sum / float((to.x - from.x) * (to.y - from.y));
    color = mode == 0 ? vec4(low, mean, 0.0, 0.0) : vec4(mean, 0.0, 0.0, 0.0);
}`;

/** Minimum along an axis in a `2·radius + 1` window: dark channel erosion; other channels pass. */
export const GRID_ERODE = `${HEADER}
uniform sampler2D plane;
uniform ivec2 axis;
uniform int radius;

void main() {
    ivec2 point = here();
    ivec2 high = textureSize(plane, 0) - 1;
    vec4 own = texelFetch(plane, point, 0);
    float low = own.x;
    for (int k = -radius; k <= radius; k++) {
        low = min(low, texelFetch(plane, clamp(point + axis * k, ivec2(0), high), 0).x);
    }
    color = vec4(low, own.yzw);
}`;

/** Mean along an axis in a `2·radius + 1` window: half of `boxMean`. */
export const GRID_BOX = `${HEADER}
uniform sampler2D plane;
uniform ivec2 axis;
uniform int radius;

void main() {
    ivec2 point = here();
    ivec2 high = textureSize(plane, 0) - 1;
    vec4 sum = vec4(0.0);
    for (int k = -radius; k <= radius; k++) {
        sum += texelFetch(plane, clamp(point + axis * k, ivec2(0), high), 0);
    }
    color = sum / float(2 * radius + 1);
}`;

/** Guide `I` and input `p` from the `pick` channels and their products for the coefficients. */
export const GUIDED_MOMENTS = `${HEADER}
uniform sampler2D plane;
uniform ivec2 pick;

void main() {
    vec4 value = texelFetch(plane, here(), 0);
    float guide = value[pick.x];
    float filtered = value[pick.y];
    color = vec4(guide, guide * guide, filtered, guide * filtered);
}`;

/** Guided filter coefficients `a`, `b` from the averaged moments. */
export const GUIDED_COEFFICIENTS = `${HEADER}
uniform sampler2D plane;
uniform float epsilon;

void main() {
    vec4 mean = texelFetch(plane, here(), 0);
    float variance = mean.y - mean.x * mean.x;
    float covariance = mean.w - mean.x * mean.z;
    float a = covariance / (variance + epsilon);
    color = vec4(a, mean.z - a * mean.x, 0.0, 0.0);
}`;

/** Luma of the developed, dehazed colour: the base for highlights, shadows and texture. */
export const RAW_LUMA = `${DEVELOP}
void main() {
    ivec2 local = here();
    color = vec4(luma709(dehazed(local, developed(local))), 0.0, 0.0, 0.0);
}`;

/**
 * Whole Camera Raw filter (`applyCameraRaw`). Bytes round half to even like `Uint8ClampedArray`.
 * `develop`: 0 neutral, 1 the `luts` table, 2 by planes.
 */
export const CAMERA_RAW = `${DEVELOP}
uniform vec4 frame;
uniform int develop;
uniform sampler2D luts;
uniform sampler2D curve;
uniform sampler2D gains;
uniform ivec2 tableLast;
uniform float resolution;
uniform sampler2D plane;
uniform int localTone;
uniform int toneBase;
uniform sampler2D toneCoefficients;
uniform ivec4 toneGrid;
uniform float clarity;
uniform float textureAmount;
uniform int textureRadius;
uniform int vibranceOn;
uniform vec2 vibrance;
uniform int vignette;
uniform vec4 vignetteAxes;
uniform vec4 vignetteShape;
uniform sampler2D vignetteWeights;
uniform int grainOctaves;
uniform float grainStrength;
uniform vec4 grainOctave0;
uniform vec4 grainOctave1;
uniform sampler2D grainTiles;

const float FIRST_TILE = 251.0;
const float SECOND_TILE = 241.0;

vec3 stored(vec3 value) {
    return roundEven(clamp(value, 0.0, 255.0));
}

float curveAt(float value, float gain) {
    return tableAt(curve, nearest(value * gain, resolution, tableLast.x));
}

vec3 developPixel(ivec2 local, ivec3 bytes) {
    if (develop == 1) {
        return vec3(
            texelFetch(luts, ivec2(bytes.r, 0), 0).r,
            texelFetch(luts, ivec2(bytes.g, 0), 0).g,
            texelFetch(luts, ivec2(bytes.b, 0), 0).b
        );
    }
    vec3 c = dehazed(local, developed(local));
    float gain = 1.0;
    float detail = 0.0;
    float luma = localTone == 1 || textureRadius > 0 ? texelFetch(plane, local, 0).r : 0.0;
    if (localTone == 1) {
        float level = luma;
        if (toneBase == 1) {
            vec2 coefficients = gridAt(toneCoefficients, toneGrid, local);
            level = coefficients.x * luma + coefficients.y;
        }
        gain = tableAt(gains, nearest(level, resolution, tableLast.y));
        float midtones = clamp(4.0 * level * (1.0 - level), 0.0, 1.0);
        detail = clarity * (luma - level) * midtones;
    }
    if (textureRadius > 0) {
        ivec2 high = area.zw - 1;
        float sum = 0.0;
        for (int y = -textureRadius; y <= textureRadius; y++) {
            for (int x = -textureRadius; x <= textureRadius; x++) {
                sum += texelFetch(plane, clamp(local + ivec2(x, y), ivec2(0), high), 0).r;
            }
        }
        float side = float(2 * textureRadius + 1);
        detail += textureAmount * (luma - sum / (side * side));
    }
    return vec3(curveAt(c.r + detail, gain), curveAt(c.g + detail, gain), curveAt(c.b + detail, gain));
}

vec3 vibrancePixel(vec3 c) {
    float high = max(c.r, max(c.g, c.b));
    float chroma = high == 0.0 ? 0.0 : (high - min(c.r, min(c.g, c.b))) / high;
    float scale = (1.0 + vibrance.x * (1.0 - chroma)) * vibrance.y;
    float gray = 0.299 * c.r + 0.587 * c.g + 0.114 * c.b;
    return stored(gray + (c - gray) * scale);
}

vec3 vignettePixel(ivec2 local, vec3 c) {
    vec2 position = frame.xy + (vec2(local) + 0.5) / frame.z;
    vec2 reach = pow(abs((position - vignetteAxes.xy) / vignetteAxes.zw), vec2(vignetteShape.x));
    int last = int(vignetteShape.w);
    int index = int(floor((reach.x + reach.y) * vignetteShape.y + 0.5));
    float weight = tableAt(vignetteWeights, index < 0 || index > last ? last : index);
    if (weight <= 0.0) return c;
    float shift = vignetteShape.z * weight;
    return stored(vignetteShape.z < 0.0 ? c * (1.0 + shift) : c + (255.0 - c) * shift);
}

float tileAt(float row, vec2 at) {
    return texelFetch(grainTiles, ivec2(int(at.x), int(row + at.y)), 0).r;
}

float latticeAt(vec4 octave, vec2 node) {
    vec2 first = mod(node, FIRST_TILE);
    vec2 second = mod(node, SECOND_TILE);
    return tileAt(octave.z, first) + tileAt(octave.w, second);
}

float octaveAt(vec4 octave, ivec2 local) {
    vec2 position = (frame.xy + (vec2(local) + 0.5) / frame.z) / octave.x;
    vec2 node = floor(position);
    vec2 fraction = position - node;
    fraction = fraction * fraction * (3.0 - 2.0 * fraction);
    float topLeft = latticeAt(octave, node);
    float topRight = latticeAt(octave, node + vec2(1.0, 0.0));
    float bottomLeft = latticeAt(octave, node + vec2(0.0, 1.0));
    float bottomRight = latticeAt(octave, node + vec2(1.0, 1.0));
    float upper = topLeft + (topRight - topLeft) * fraction.x;
    float lower = bottomLeft + (bottomRight - bottomLeft) * fraction.x;
    return octave.y * (upper + (lower - upper) * fraction.y);
}

vec3 grainPixel(ivec2 local, vec3 c) {
    float noise = octaveAt(grainOctave0, local);
    if (grainOctaves > 1) noise += octaveAt(grainOctave1, local);
    float level = (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255.0;
    return stored(c + noise * grainStrength * (0.25 + 3.0 * level * (1.0 - level)));
}

void main() {
    ivec2 point = here();
    vec4 pixel = texelFetch(source, point, 0);
    if (pixel.a <= 0.0) {
        color = vec4(0.0);
        return;
    }
    ivec2 local = point - area.xy;
    ivec3 bytes = straightBytes(pixel);
    vec3 c = develop == 0 ? vec3(bytes) : developPixel(local, bytes);
    if (vibranceOn == 1) c = vibrancePixel(c);
    if (vignette == 1) c = vignettePixel(local, c);
    if (grainOctaves > 0) c = grainPixel(local, c);
    color = vec4(c / 255.0 * pixel.a, pixel.a);
}`;

/**
 * Surface blur pass along an axis (`surfaceBlur`) on straight byte colour with integer weights.
 * `premultiply` 0 outputs straight colour for the second pass, 1 premultiplied.
 */
export const SURFACE_BLUR = `${HEADER}
uniform sampler2D source;
uniform ivec4 area;
uniform ivec2 axis;
uniform int radius;
uniform sampler2D weights;
uniform int premultiply;

ivec4 bytesAt(ivec2 point) {
    return ivec4(texelFetch(source, point, 0) * 255.0 + 0.5);
}

int weightOf(int difference) {
    return int(texelFetch(weights, ivec2(difference + 255, 0), 0).r);
}

int ratio(int sum, int total, int fallback) {
    if (total <= 0) return fallback;
    int quotient = sum / total;
    int twice = 2 * (sum - quotient * total);
    if (twice > total || (twice == total && (quotient & 1) == 1)) quotient += 1;
    return quotient;
}

void main() {
    ivec2 point = here();
    ivec2 low = area.xy;
    ivec2 high = area.xy + area.zw - 1;
    ivec4 center = bytesAt(point);
    ivec3 sums = ivec3(0);
    ivec3 totals = ivec3(0);
    for (int k = -radius; k <= radius; k++) {
        ivec4 neighbour = bytesAt(clamp(point + axis * k, low, high));
        ivec3 weight = ivec3(
            weightOf(neighbour.r - center.r),
            weightOf(neighbour.g - center.g),
            weightOf(neighbour.b - center.b)
        ) * neighbour.a;
        sums += weight * neighbour.rgb;
        totals += weight;
    }
    vec3 result = vec3(
        ratio(sums.r, totals.r, center.r),
        ratio(sums.g, totals.g, center.g),
        ratio(sums.b, totals.b, center.b)
    );
    float alpha = float(center.a) / 255.0;
    color = premultiply == 1 ? vec4(result / 255.0 * alpha, alpha) : vec4(result / 255.0, alpha);
}`;

export const FILTER_PROGRAMS = {
    rawPool: RAW_POOL,
    gridErode: GRID_ERODE,
    gridBox: GRID_BOX,
    guidedMoments: GUIDED_MOMENTS,
    guidedCoefficients: GUIDED_COEFFICIENTS,
    rawLuma: RAW_LUMA,
    cameraRaw: CAMERA_RAW,
    surfaceBlur: SURFACE_BLUR
};
