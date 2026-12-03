/**
 * When the autosave draft may be deleted. A draft left by a crash and offered for restore stays
 * until the user restores or discards it. Any other draft goes only when the document is clean.
 */
export function createDraftKeeper(discard: () => Promise<void>) {
    // Until the check for a crash draft answers, any draft on disk may be one.
    let holding = true;

    return {
        /** A crash draft may await the user's decision: autosave must not overwrite it either. */
        get holding(): boolean {
            return holding;
        },

        /** The check on mode entry found a draft from an earlier run (`found`) or none. */
        checked(found: boolean): void {
            holding = found;
        },

        /** The user restored or discarded the offered draft. */
        decided(): void {
            holding = false;
        },

        /**
         * `clean`: the document matches what is saved, or the user discarded its edits.
         * @returns the deletion, started at once, or `null` when the draft stays.
         */
        dropIfCovered(clean: boolean): Promise<void> | null {
            return holding || !clean ? null : discard();
        }
    };
}
