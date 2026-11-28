import type { Correction } from './corrections';

/**
 * Live preview of a correction while its slider is dragged. The session starts at the first edit
 * and ends once edits stop and the button is released.
 */
export interface LiveCorrectionDeps {
    begin(layerId: string): void;
    end(): void;
    pointerHeld(): boolean;
    correctionOf(layerId: string): Correction | null;
}

/** Quiet period after the last edit before the whole document is flattened. */
export const LIVE_CORRECTION_IDLE_MS = 300;

export function createLiveCorrection(deps: LiveCorrectionDeps) {
    /** `written` is read back after the edit because the store returns its own wrapper. */
    let session: { layerId: string; written: Correction | null } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    function end(): void {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        if (!session) return;
        session = null;
        deps.end();
    }

    function arm(): void {
        if (timer !== null) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            if (deps.pointerHeld()) arm();
            else end();
        }, LIVE_CORRECTION_IDLE_MS);
    }

    return {
        /** Edits layer `layerId`; `write` stores the correction and returns whether it did. */
        edit(layerId: string, write: () => boolean): boolean {
            if (session?.layerId !== layerId) {
                end();
                deps.begin(layerId);
                session = { layerId, written: null };
            }
            if (!write()) {
                end();
                return false;
            }
            session.written = deps.correctionOf(layerId);
            arm();
            return true;
        },

        /** Ends the session if the correction no longer matches `written` (undo or removal). */
        observe(): void {
            if (session && deps.correctionOf(session.layerId) !== session.written) end();
        },

        end
    };
}

export type LiveCorrection = ReturnType<typeof createLiveCorrection>;
