/** Draft operations the keeper needs. Both run through the draft queue. */
export interface DraftStorage {
    discard(): Promise<void>;
    /** Moves the draft where it waits for the user's decision and is offered on the next entry. */
    setAside(): Promise<unknown>;
}

/**
 * When the autosave draft may be deleted or overwritten. A crash draft waits for the user, and
 * is set aside if left undecided. Any other draft goes once the document is clean.
 */
export function createDraftKeeper(storage: DraftStorage, log: (reason: unknown) => void) {
    // Until the check for a crash draft answers, any draft on disk may be one.
    let holding = true;

    /** Autosave stays off only when the draft cannot be moved out of its way. */
    async function setAside(): Promise<void> {
        try {
            await storage.setAside();
            holding = false;
        } catch (error) {
            log(error);
        }
    }

    return {
        /** A crash draft awaits the user's decision: autosave must not overwrite it. */
        get holding(): boolean {
            return holding;
        },

        /** The check on mode entry found a draft from an earlier run (`found`) or none. */
        checked(found: boolean): void {
            holding = found;
        },

        /** The check on mode entry failed: whatever draft there is goes aside. */
        checkFailed(): Promise<void> {
            return setAside();
        },

        /** The user restored or discarded the offered draft. */
        decided(): void {
            holding = false;
        },

        /** The offer was closed without restoring or discarding the draft. */
        undecided(): Promise<void> {
            return setAside();
        },

        /**
         * `clean`: the document matches what is saved, or the user discarded its edits.
         * @returns the deletion, started at once, or `null` when the draft stays.
         */
        dropIfCovered(clean: boolean): Promise<void> | null {
            return holding || !clean ? null : storage.discard();
        }
    };
}
