/** Same limits as the option bar fields. */
const SIZE_MIN = 1;
const SIZE_MAX = 500;
const OPACITY_MIN = 1;

/** Fraction of the size changed by `[` and `]`. */
const SIZE_STEP_SHARE = 0.1;

/** Hardness step for Shift+`[` and Shift+`]`, in percent. */
const HARDNESS_STEP = 25;

/** Brush size after `[` or `]`; the step is a tenth of the size, at least `minimumStep`. */
export function steppedBrushSize(size: number, direction: 1 | -1, minimumStep: number): number {
    const step = Math.max(1, minimumStep, Math.round(size * SIZE_STEP_SHARE));
    return Math.max(SIZE_MIN, Math.min(SIZE_MAX, size + direction * step));
}

/** Hardness after Shift+`[` or Shift+`]`: four steps from soft to hard. */
export function steppedHardness(hardness: number, direction: 1 | -1): number {
    return Math.max(0, Math.min(100, hardness + direction * HARDNESS_STEP));
}

/** Unmodified digit key from the top row or the numpad. */
export function digitOf(event: KeyboardEvent): number | null {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return null;
    const match = /^(?:Digit|Numpad)(\d)$/.exec(event.code);
    return match ? Number(match[1]) : null;
}

/** Milliseconds to wait for a second digit. */
export const SECOND_DIGIT_WINDOW = 600;

/**
 * Opacity from digit keys: one digit is tens of percent (0 is 100%), two in a row are exact.
 * The first digit applies at once so a single press has no delay.
 */
export class OpacityDigits {
    private pending: { digit: number; at: number } | null = null;

    /** @returns opacity in percent after `digit` is pressed at `now`. */
    press(digit: number, now: number): number {
        const first = this.pending;
        if (first && now - first.at <= SECOND_DIGIT_WINDOW) {
            this.pending = null;
            return Math.max(OPACITY_MIN, first.digit * 10 + digit);
        }
        this.pending = { digit, at: now };
        return digit === 0 ? 100 : digit * 10;
    }
}
