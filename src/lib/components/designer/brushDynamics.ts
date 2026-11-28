import { monotoneCurve } from './adjustments/apply';
import { identityCurve, type CurvePoint } from './adjustments/types';

/** What is measured per dab; each value is normalized to 0…1. */
export type DynamicsSensor = 'pressure' | 'tilt' | 'speed' | 'direction' | 'random';

/** Dab parameter a binding changes. */
export type DynamicsTarget =
    'size' | 'opacity' | 'flow' | 'angle' | 'roundness' | 'hardness' | 'scatter';

export const DYNAMICS_SENSORS: readonly DynamicsSensor[] = [
    'pressure',
    'tilt',
    'speed',
    'direction',
    'random'
];

export const DYNAMICS_TARGETS: readonly DynamicsTarget[] = [
    'size',
    'opacity',
    'flow',
    'angle',
    'roundness',
    'hardness',
    'scatter'
];

/**
 * Binds a sensor to a dab parameter through a response curve (nodes 0…255). The output is a
 * multiplier, or for angle a fraction of a turn added to the brush angle.
 */
export interface DynamicsLink {
    sensor: DynamicsSensor;
    target: DynamicsTarget;
    enabled: boolean;
    curve: CurvePoint[];
}

/** Pressure changes size along a straight line. */
export function defaultBrushDynamics(): DynamicsLink[] {
    return [{ sensor: 'pressure', target: 'size', enabled: true, curve: identityCurve() }];
}

/**
 * Sensor readings at a stroke point. Everything except pressure is optional: a pointer event
 * has no speed or dab index, and a mouse has no tilt.
 */
export interface SensorSample {
    pressure: number;
    /** Pen tilt, 0…1; 1 means the pen is vertical. */
    tilt?: number;
    /** Smoothed speed in document pixels per millisecond. */
    speed?: number;
    /** Movement direction as a fraction of a turn clockwise from the X axis. */
    direction?: number;
    /** Dab index within the stroke; randomness is fixed per dab by it. */
    index?: number;
}

export interface DynamicsFrame {
    /** View zoom; speed is measured in screen pixels, as the hand perceives it. */
    zoom: number;
    /** Random seed of the stroke. */
    seed: number;
}

/** Speed at which the sensor reaches 1, in screen pixels per millisecond. */
const FULL_SPEED = 4;

const TARGET_SALT: Record<DynamicsTarget, number> = {
    size: 1,
    opacity: 2,
    flow: 3,
    angle: 4,
    roundness: 5,
    hardness: 6,
    scatter: 7
};

/**
 * Per-dab random number in 0…1 for each parameter. A hash, since the dab size is queried when
 * marking damage and when stamping and must match.
 */
function noise(seed: number, index: number, target: DynamicsTarget): number {
    let hash =
        (seed ^ Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(TARGET_SALT[target], 0x85ebca77)) >>>
        0;
    hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
    hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b);
    hash ^= hash >>> 16;
    return (hash >>> 0) / 4294967296;
}

function sensorValue(
    sensor: DynamicsSensor,
    target: DynamicsTarget,
    sample: SensorSample,
    frame: DynamicsFrame
): number {
    switch (sensor) {
        case 'pressure':
            return sample.pressure;
        case 'tilt':
            return sample.tilt ?? 1;
        case 'speed':
            return Math.min(1, ((sample.speed ?? 0) * frame.zoom) / FULL_SPEED);
        case 'direction':
            return sample.direction ?? 0;
        case 'random':
            return noise(frame.seed, sample.index ?? 0, target);
    }
}

interface CompiledLink {
    sensor: DynamicsSensor;
    target: DynamicsTarget;
    response: (value: number) => number;
    /** Node outputs in 0…1 with their inputs; the curve is monotone between nodes. */
    nodes: { input: number; output: number }[];
}

function clamp01(value: number): number {
    return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * Curve response to a sensor value in 0…1. A two-node curve is evaluated as a line so an
 * identity curve returns pressure exactly.
 */
function compileCurve(curve: readonly CurvePoint[]): CompiledLink['response'] {
    const nodes = curve
        .map((point) => ({ input: point.input / 255, output: point.output / 255 }))
        .sort((a, b) => a.input - b.input);
    if (nodes.length === 2 && nodes[1].input > nodes[0].input) {
        const [from, to] = nodes;
        const slope = (to.output - from.output) / (to.input - from.input);
        return (value) => {
            if (value <= from.input) return clamp01(from.output);
            if (value >= to.input) return clamp01(to.output);
            return clamp01(from.output + (value - from.input) * slope);
        };
    }
    const shape = monotoneCurve(nodes);
    return (value) => clamp01(shape(value));
}

/** Brush bindings prepared for per-dab evaluation. */
export class CompiledDynamics {
    private readonly links: CompiledLink[];
    readonly usesRandom: boolean;

    constructor(links: readonly DynamicsLink[]) {
        this.links = links
            .filter((link) => link.enabled)
            .map((link) => ({
                sensor: link.sensor,
                target: link.target,
                response: compileCurve(link.curve),
                nodes: link.curve.map((point) => ({
                    input: point.input / 255,
                    output: clamp01(point.output / 255)
                }))
            }));
        this.usesRandom = this.links.some((link) => link.sensor === 'random');
    }

    affects(target: DynamicsTarget): boolean {
        return this.links.some((link) => link.target === target);
    }

    /** Parameter multiplier: the product of all its binding responses; 1 when there are none. */
    factor(target: DynamicsTarget, sample: SensorSample, frame: DynamicsFrame): number {
        let factor = 1;
        for (const link of this.links) {
            if (link.target !== target) continue;
            factor *= link.response(sensorValue(link.sensor, target, sample, frame));
        }
        return factor;
    }

    /** Angle offset in degrees: the sum of angle binding responses, each a fraction of a turn. */
    turn(sample: SensorSample, frame: DynamicsFrame): number {
        let turn = 0;
        for (const link of this.links) {
            if (link.target !== 'angle') continue;
            turn += link.response(sensorValue(link.sensor, 'angle', sample, frame)) * 360;
        }
        return turn;
    }

    /**
     * Largest multiplier over the segment `from`..`to`. Pressure and tilt vary linearly, so only
     * the curve span between the end values counts; other sensors use the whole curve.
     */
    bound(target: DynamicsTarget, from: SensorSample, to: SensorSample): number {
        let factor = 1;
        for (const link of this.links) {
            if (link.target !== target) continue;
            let low = 0;
            let high = 1;
            if (link.sensor === 'pressure' || link.sensor === 'tilt') {
                const start = link.sensor === 'pressure' ? from.pressure : (from.tilt ?? 1);
                const end = link.sensor === 'pressure' ? to.pressure : (to.tilt ?? 1);
                low = Math.min(start, end);
                high = Math.max(start, end);
            }
            let peak = Math.max(link.response(low), link.response(high));
            for (const node of link.nodes) {
                if (node.input > low && node.input < high) peak = Math.max(peak, node.output);
            }
            factor *= peak;
        }
        return factor;
    }
}

const compiled = new WeakMap<readonly DynamicsLink[], CompiledDynamics>();

/**
 * Brush bindings parsed once per set. Tool options are replaced wholesale on every edit, so the
 * same array means the same brush.
 */
export function compileDynamics(links: readonly DynamicsLink[]): CompiledDynamics {
    let result = compiled.get(links);
    if (!result) {
        result = new CompiledDynamics(links);
        compiled.set(links, result);
    }
    return result;
}

/** Whether two brushes have equal bindings; presets use this to recognize the current brush. */
export function sameDynamics(a: readonly DynamicsLink[], b: readonly DynamicsLink[]): boolean {
    const significant = (links: readonly DynamicsLink[]) =>
        links
            .filter((link) => link.enabled || !isIdentity(link.curve))
            .map((link) =>
                [
                    `${link.target}/${link.sensor}`,
                    link.enabled,
                    [...link.curve]
                        .sort((x, y) => x.input - y.input)
                        .map((point) => [point.input, point.output])
                ].flat(2)
            )
            .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
    return JSON.stringify(significant(a)) === JSON.stringify(significant(b));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isLevel(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 255;
}

/**
 * Bindings of a brush preset; `null` when it stores no dynamics. Bindings with an unknown
 * sensor or parameter, or a corrupt curve, are skipped.
 */
export function readDynamics(stored: unknown): DynamicsLink[] | null {
    if (!Array.isArray(stored)) return null;
    const links: DynamicsLink[] = [];
    for (const item of stored) {
        if (!isRecord(item) || typeof item.enabled !== 'boolean') continue;
        const sensor = DYNAMICS_SENSORS.find((known) => known === item.sensor);
        const target = DYNAMICS_TARGETS.find((known) => known === item.target);
        if (!sensor || !target || !Array.isArray(item.curve)) continue;
        const curve = item.curve.filter(
            (point): point is CurvePoint =>
                isRecord(point) && isLevel(point.input) && isLevel(point.output)
        );
        if (curve.length < 2 || curve.length !== item.curve.length) continue;
        if (links.some((link) => link.sensor === sensor && link.target === target)) continue;
        links.push({
            sensor,
            target,
            enabled: item.enabled,
            curve: curve.map((point) => ({ input: point.input, output: point.output }))
        });
    }
    return links;
}

function isIdentity(curve: readonly CurvePoint[]): boolean {
    return (
        curve.length === 2 &&
        curve.some((point) => point.input === 0 && point.output === 0) &&
        curve.some((point) => point.input === 255 && point.output === 255)
    );
}

/** Binding of a sensor to a parameter; a brush without one gets a disabled straight binding. */
export function linkOf(
    links: readonly DynamicsLink[],
    sensor: DynamicsSensor,
    target: DynamicsTarget
): DynamicsLink {
    return (
        links.find((link) => link.sensor === sensor && link.target === target) ?? {
            sensor,
            target,
            enabled: false,
            curve: identityCurve()
        }
    );
}

/** Bindings with `next` substituted; a disabled straight binding is not stored at all. */
export function withLink(links: readonly DynamicsLink[], next: DynamicsLink): DynamicsLink[] {
    const rest = links.filter(
        (link) => !(link.sensor === next.sensor && link.target === next.target)
    );
    if (!next.enabled && isIdentity(next.curve)) return rest;
    return [...rest, next];
}
