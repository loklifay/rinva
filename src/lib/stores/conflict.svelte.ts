import { createQuestionQueue } from './questionQueue.svelte';

/** `saveChanged`: Save over the document's own file, which another program changed meanwhile. */
export type ConflictOperation = 'copy' | 'move' | 'rename' | 'convert' | 'save' | 'saveChanged';

export interface ConflictQuestion {
    source: string;
    /** The file already present at the destination. */
    target: string;
    operation: ConflictOperation;
    /** Free name like `name (N).ext`, suggested for the "Rename" field. */
    suggestedName: string;
    /** More files of the batch follow; the "Apply to all" checkbox only matters then. */
    batch: boolean;
    /**
     * The incoming file's `<stem>.xmp`, set when it would be shared with `target`, an image with the
     * same stem. Only another name helps.
     */
    sharedSidecar?: string;
    /** `target` is a folder, which is never replaced. */
    folder?: true;
    /** `target` is a file the same batch has yet to process. */
    unprocessed?: true;
}

export type ConflictAnswer =
    | { action: 'replace' | 'skip'; applyToAll: boolean }
    | { action: 'rename'; newName: string; applyToAll: boolean }
    /** Abort the operation; neither this file nor the rest of the batch is touched. */
    | { action: 'cancel' };

/** "Name taken, what now" questions asked from code; rendered by `FileTransferHost`. */
export const conflictStore = createQuestionQueue<ConflictQuestion, ConflictAnswer>();

export function askConflict(question: ConflictQuestion): Promise<ConflictAnswer> {
    return conflictStore.ask(question);
}
