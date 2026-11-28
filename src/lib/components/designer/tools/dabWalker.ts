import type { BrushPoint } from '#lib/types/designer.js';

/** Pressure, tilt and speed are interpolated along the segment. */
export interface Dab {
    x: number;
    y: number;
    pressure: number;
    /** Pen elevation, 0…1; 1 is upright (also for a mouse). */
    tilt: number;
    /** Smoothed speed in document pixels per millisecond. */
    speed: number;
    /** Smoothed direction of motion as a fraction of a turn from the X axis. */
    direction: number;
    index: number;
}

/** Lower bound for the step; a zero spacing would loop forever. */
const MIN_STEP = 0.5;

/** On a fast flick with a small brush, spacing stretches instead of cutting the line. */
const MAX_DABS_PER_SEGMENT = 4_000;

/** Inertia below is defined per 60 Hz frame. */
const SENSOR_FRAME_MS = 1000 / 60;

/** Raw speed jumps with uneven pen sampling and would make the brush jitter. */
const SENSOR_INERTIA = 0.6;

/**
 * The remainder to the next dab carries across segments, so density depends only on spacing, not
 * on event rate. Speed and direction are smoothed by time, not event count.
 */
export class DabWalker {
    private last: BrushPoint | null = null;
    private untilNext = 0;
    private speed = 0;
    private headingX = 0;
    private headingY = 0;
    private count = 0;

    begin(point: BrushPoint, spacing: (dab: Dab) => number, emit: (dab: Dab) => void) {
        this.last = point;
        this.speed = 0;
        this.headingX = 0;
        this.headingY = 0;
        this.count = 0;
        const dab = this.dab(point.x, point.y, point.pressure, point.tilt ?? 1, 0);
        emit(dab);
        this.untilNext = Math.max(MIN_STEP, spacing(dab));
    }

    walk(point: BrushPoint, spacing: (dab: Dab) => number, emit: (dab: Dab) => void) {
        const from = this.last;
        if (!from) return;
        this.last = point;
        const dx = point.x - from.x;
        const dy = point.y - from.y;
        const length = Math.hypot(dx, dy);
        if (length === 0) return;

        const startSpeed = this.speed;
        this.follow(dx / length, dy / length, length, from.time, point.time);
        const fromTilt = from.tilt ?? 1;
        const toTilt = point.tilt ?? 1;

        const floor = Math.max(MIN_STEP, length / MAX_DABS_PER_SEGMENT);
        let at = this.untilNext;
        while (at <= length) {
            const t = at / length;
            const dab = this.dab(
                from.x + dx * t,
                from.y + dy * t,
                from.pressure + (point.pressure - from.pressure) * t,
                fromTilt + (toTilt - fromTilt) * t,
                startSpeed + (this.speed - startSpeed) * t
            );
            emit(dab);
            at += Math.max(floor, spacing(dab));
        }
        this.untilNext = at - length;
    }

    /** Without timestamps speed is not measured and the direction is taken as is. */
    private follow(
        unitX: number,
        unitY: number,
        length: number,
        fromTime: number | undefined,
        toTime: number | undefined
    ): void {
        const elapsed =
            fromTime !== undefined && toTime !== undefined ? toTime - fromTime : undefined;
        const share =
            elapsed !== undefined && elapsed > 0
                ? 1 - Math.pow(SENSOR_INERTIA, elapsed / SENSOR_FRAME_MS)
                : 1;
        if (elapsed !== undefined && elapsed > 0) {
            this.speed += (length / elapsed - this.speed) * share;
        }
        const fresh = this.headingX === 0 && this.headingY === 0;
        this.headingX = fresh ? unitX : this.headingX + (unitX - this.headingX) * share;
        this.headingY = fresh ? unitY : this.headingY + (unitY - this.headingY) * share;
    }

    private dab(x: number, y: number, pressure: number, tilt: number, speed: number): Dab {
        const turn = Math.atan2(this.headingY, this.headingX) / (Math.PI * 2);
        return {
            x,
            y,
            pressure,
            tilt,
            speed,
            direction: turn < 0 ? turn + 1 : turn,
            index: this.count++
        };
    }

    /** Shift+click draws a straight line from here. */
    get position(): BrushPoint | null {
        return this.last;
    }

    reset(): void {
        this.last = null;
        this.untilNext = 0;
        this.speed = 0;
        this.headingX = 0;
        this.headingY = 0;
        this.count = 0;
    }
}
