/** Draft operations the keeper needs. Both run through the draft queue. */
export interface DraftStorage {
    discard(): Promise<void>;
    /** Keeps the draft for the next entry, an `unopened` one after the others. */
    setAside(unopened: boolean): Promise<unknown>;
}

/**
 * When the autosave draft may be deleted or overwritten. A crash draft waits for the user, and
 * is set aside if left undecided. Any other draft goes once the document is clean.
 */
export function createDraftKeeper(storage: DraftStorage, log: (reason: unknown) => void) {
    // Until the check for a crash draft answers, any draft on disk may be one.
    let holding = true;

    /** Content that needs no draft write, so an untouched document is not rewritten. */
    let covered: string | null = null;
    let deletions = 0;

    /** Autosave stays off only when the draft cannot be moved out of its way. */
    async function setAside(unopened = false): Promise<void> {
        try {
            await storage.setAside(unopened);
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

        failedToOpen(): Promise<void> {
            return setAside(true);
        },

        /** `content` is in the draft, or needed none when the draft was deleted. */
        covers(content: string): boolean {
            return covered === content;
        },

        /** Runs `write`, which stores `content`. A deletion requested meanwhile runs after it. */
        async store(content: string, write: () => Promise<void>): Promise<void> {
            const before = deletions;
            await write();
            if (deletions === before) covered = content;
        },

        /**
         * `clean`: the document, at `content`, matches what is saved, or its edits are discarded.
         * @returns the deletion, started at once, or `null` when the draft stays.
         */
        dropIfCovered(clean: boolean, content: string): Promise<void> | null {
            if (holding || !clean) return null;
            deletions += 1;
            covered = content;
            return storage.discard();
        }
    };
}
