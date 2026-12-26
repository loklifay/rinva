import type { FileRevision } from '#lib/services/tauri/index.js';
import { unsavedWork } from '#lib/services/unsaved-work.js';

/**
 * The slice of designer mode the rest of the app needs; it keeps the document code out of
 * the startup bundle. `designerStore.state.active` reads and writes this flag.
 */
interface DesignerDocument {
    hasUnsavedChanges(): boolean;
    deactivate(): void;
}

/** The frame the designer opens and the file it came from, captured together. */
export interface DesignerSource {
    data: string;
    path: string;
    /** Version of the file the frame was read from, `null` if unknown. */
    revision: FileRevision | null;
    name: string;
    width: number;
    height: number;
    readOnly: boolean;
    downscaled: boolean;
}

const session = $state({ active: false });
let source = $state.raw<DesignerSource | null>(null);

/** The document is linked when the designer store loads; until then the mode is inactive. */
let document: DesignerDocument | null = null;

/** The last queued draft write or cleanup. They run in order, so it settles after all of them. */
let draftWork: Promise<unknown> = Promise.resolve();

/** Set by the mounted designer: deletes the draft when its document is clean. */
let draftCleanup: (() => Promise<void>) | null = null;

/** Linked when the designer library loads. Until then it has no edits. */
let libraryFlush: (() => Promise<boolean>) | null = null;

export const designerSession = {
    get active(): boolean {
        return session.active;
    },

    /** Fixed while the mode is open: the viewer may move on, the document stays with its file. */
    get source(): DesignerSource | null {
        return source;
    },

    get hasUnsavedChanges(): boolean {
        return session.active && (document?.hasUnsavedChanges() ?? false);
    },

    deactivate(): void {
        document?.deactivate();
    },

    /**
     * Resolves when queued draft writes and cleanups end, after the open designer has queued
     * the deletion of a draft its clean document no longer needs.
     */
    async draftSettled(): Promise<void> {
        await draftCleanup?.();
        await draftWork.catch(() => undefined);
    },

    /** `false` when the file still lacks some edits after a retry. */
    async librarySettled(): Promise<boolean> {
        return (await libraryFlush?.()) ?? true;
    }
};

export function linkLibraryFlush(next: () => Promise<boolean>): void {
    libraryFlush = next;
}

export function registerDraftCleanup(next: () => Promise<void>): () => void {
    draftCleanup = next;
    return () => {
        if (draftCleanup === next) draftCleanup = null;
    };
}

export function trackDraftWork(work: Promise<unknown>): void {
    draftWork = work;
}

export function setDesignerSource(next: DesignerSource | null): void {
    source = next;
}

/** An open document counts as unsaved work: its first edit may be the one that blocks the window. */
export function setDesignerActive(active: boolean): void {
    session.active = active;
    unsavedWork.set('designer', active);
}

export function linkDesignerDocument(next: DesignerDocument): void {
    document = next;
}
