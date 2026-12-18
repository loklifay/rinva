import { fileNameOf } from '#lib/paths.js';
import { designerStore } from '#lib/stores/designer.svelte.js';
import type { HistoryEntry } from '#lib/types/designer.js';
import { changesComposite } from './history/historyOps';

export const TIMELAPSE_FORMATS = ['gif', 'apng'] as const;

export type TimelapseFormat = (typeof TIMELAPSE_FORMATS)[number];

/** Frames are still being recorded and can be dropped, or the file is already being published. */
export type TimelapsePhase = 'recording' | 'publishing';

export interface TimelapseOptions {
    format: TimelapseFormat;
    /** Long side in pixels; never larger than the document. */
    longSide: number;
    fps: number;
    /** Seconds the last frame is held before the loop restarts. */
    holdSeconds: number;
    /** Skips steps after which the flattened document is unchanged. */
    skipIdle: boolean;
    /** Frame cap; extra steps are thinned evenly. */
    maxFrames: number;
}

/** Allowed numeric ranges, also the dialog field bounds. */
export const TIMELAPSE_LIMITS = {
    longSide: { min: 16, max: 4096 },
    fps: { min: 1, max: 50 },
    holdSeconds: { min: 0, max: 30 },
    maxFrames: { min: 2, max: 5000 }
} as const;

export function defaultTimelapseOptions(): TimelapseOptions {
    return {
        format: 'gif',
        longSide: 1080,
        fps: 10,
        holdSeconds: 2.5,
        skipIdle: true,
        maxFrames: 300
    };
}

/** Field value clamped to the parameter range; `null` if not a number. */
export function clampTimelapseValue(
    key: keyof typeof TIMELAPSE_LIMITS,
    value: string
): number | null {
    const number = Number(value);
    if (value.trim() === '' || !Number.isFinite(number)) return null;
    const { min, max } = TIMELAPSE_LIMITS[key];
    const clamped = Math.min(max, Math.max(min, number));
    return key === 'holdSeconds' ? clamped : Math.round(clamped);
}

/** History steps that become frames; beyond `maxFrames` they are evenly spaced, ends kept. */
export function timelapseSteps(
    history: readonly HistoryEntry[],
    current: number,
    options: Pick<TimelapseOptions, 'skipIdle' | 'maxFrames'>
): number[] {
    const last = Math.min(current, history.length - 1);
    if (last < 0) return [];
    const steps = [0];
    for (let index = 1; index <= last; index++) {
        if (!options.skipIdle || changesComposite(history[index - 1], history[index])) {
            steps.push(index);
        }
    }
    const limit = Math.max(2, Math.floor(options.maxFrames));
    if (steps.length <= limit) return steps;
    return Array.from(
        { length: limit },
        (_, index) => steps[Math.round((index * (steps.length - 1)) / (limit - 1))]
    );
}

/** Document scaled down so its long side is `longSide`. */
export function timelapseSize(
    width: number,
    height: number,
    longSide: number
): { width: number; height: number } {
    const longest = Math.max(width, height, 1);
    const scale = Math.min(1, longSide / longest);
    return {
        width: Math.max(1, Math.round(width * scale)),
        height: Math.max(1, Math.round(height * scale))
    };
}

/**
 * The last frame is held longer. Frame times are rounded, not frame lengths, so rounding does not
 * add up over the clip.
 */
export function timelapseDelays(
    count: number,
    options: Pick<TimelapseOptions, 'fps' | 'holdSeconds'>
): number[] {
    const at = (index: number) => Math.round((index * 1000) / options.fps);
    return Array.from({ length: count }, (_, index) => {
        const frame = at(index + 1) - at(index);
        return index === count - 1
            ? Math.max(frame, Math.round(options.holdSeconds * 1000))
            : frame;
    });
}

/** Suggested dialog path: document name plus suffix. APNG uses `.png`. */
export function timelapsePath(base: string, format: TimelapseFormat): string {
    const stem = base.replace(/\.[^.\\/]+$/, '');
    return `${stem}_timelapse.${timelapseExtension(format)}`;
}

/**
 * Success message of a published recording. A name taken during the recording sends it to a
 * numbered name, which the message then shows.
 */
export function timelapseDoneMessage(
    published: { path: string; renamed: boolean },
    size: string
): { key: string; values: Record<string, string> } {
    return published.renamed
        ? {
              key: 'designer.timelapse.doneRenamed',
              values: { name: fileNameOf(published.path), size }
          }
        : { key: 'designer.timelapse.done', values: { size } };
}

export function timelapseExtension(format: TimelapseFormat): 'gif' | 'png' {
    return format === 'gif' ? 'gif' : 'png';
}

export interface TimelapseRecorder {
    /** Moves the document between steps with the same transition as undo and redo. */
    travel(from: number, to: number): void;
    /** Current document frame as RGBA at the output size. */
    capture(): Uint8ClampedArray<ArrayBuffer>;
    send(frame: Uint8ClampedArray<ArrayBuffer>, delayMs: number): Promise<void>;
    /** Frames encoded so far out of `total`. */
    progress(done: number, total: number): void;
    cancelled(): boolean;
}

/**
 * Plays history through `steps` like undo and redo, yielding a frame per step. Every exit
 * restores the original step and layer selection ([`TravelView`]). Returns `false` if cancelled.
 */
export async function playTimelapse(
    steps: readonly number[],
    delays: readonly number[],
    recorder: TimelapseRecorder
): Promise<boolean> {
    const origin = designerStore.state.historyIndex;
    const view = designerStore.travelView();
    let position = origin;
    let sending: Promise<void> = Promise.resolve();
    try {
        for (const [index, step] of steps.entries()) {
            if (recorder.cancelled()) break;
            recorder.travel(position, step);
            position = step;
            const frame = recorder.capture();
            await sending;
            recorder.progress(index, steps.length);
            sending = recorder.send(frame, delays[index]);
            sending.catch(() => {});
        }
        await sending;
        if (recorder.cancelled()) return false;
        recorder.progress(steps.length, steps.length);
        return true;
    } finally {
        if (position !== origin) recorder.travel(position, origin);
        designerStore.restoreTravelView(view);
    }
}
