import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Correction } from './corrections';
import { createLiveCorrection, LIVE_CORRECTION_IDLE_MS } from './liveCorrection';

describe('live adjustment editing in "Properties"', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    function build() {
        const calls: string[] = [];
        const document = new Map<string, Correction>();
        let held = false;
        const live = createLiveCorrection({
            begin: (layerId) => calls.push(`begin ${layerId}`),
            end: () => calls.push('end'),
            pointerHeld: () => held,
            correctionOf: (layerId) => document.get(layerId) ?? null
        });
        const write = (layerId: string, correction: Correction) => () => {
            document.set(layerId, correction);
            return true;
        };
        return { live, calls, document, write, hold: (value: boolean) => (held = value) };
    }

    it('one drag is one preview, and it ends when the edits stop', () => {
        const { live, calls, write } = build();

        live.edit('a', write('a', { kind: 'posterize', levels: 5 }));
        live.edit('a', write('a', { kind: 'posterize', levels: 6 }));
        vi.advanceTimersByTime(LIVE_CORRECTION_IDLE_MS - 1);
        expect(calls).toEqual(['begin a']);

        vi.advanceTimersByTime(1);
        expect(calls).toEqual(['begin a', 'end']);
    });

    it('the preview does not end while the button is held', () => {
        const { live, calls, write, hold } = build();
        hold(true);

        live.edit('a', write('a', { kind: 'posterize', levels: 5 }));
        vi.advanceTimersByTime(LIVE_CORRECTION_IDLE_MS * 3);
        expect(calls).toEqual(['begin a']);

        hold(false);
        vi.advanceTimersByTime(LIVE_CORRECTION_IDLE_MS);
        expect(calls).toEqual(['begin a', 'end']);
    });

    it('an edit of another layer starts a new preview', () => {
        const { live, calls, write } = build();

        live.edit('a', write('a', { kind: 'posterize', levels: 5 }));
        live.edit('b', write('b', { kind: 'posterize', levels: 5 }));

        expect(calls).toEqual(['begin a', 'end', 'begin b']);
    });

    it('an undo that restores the previous adjustment ends the preview immediately', () => {
        const { live, calls, document, write } = build();
        live.edit('a', write('a', { kind: 'posterize', levels: 5 }));

        live.observe();
        expect(calls).toEqual(['begin a']);

        document.set('a', { kind: 'posterize', levels: 4 });
        live.observe();
        expect(calls).toEqual(['begin a', 'end']);
    });
});
