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
    name: string;
    width: number;
    height: number;
    readOnly: boolean;
}

const session = $state({ active: false });
let source = $state.raw<DesignerSource | null>(null);

/** The document is linked when the designer store loads; until then the mode is inactive. */
let document: DesignerDocument | null = null;

/** The last queued draft write or cleanup. They run in order, so it settles after all of them. */
let draftWork: Promise<unknown> = Promise.resolve();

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
     * Resolves when queued draft writes and cleanups end. Quitting earlier could leave a
     * discarded draft on disk.
     */
    async draftSettled(): Promise<void> {
        await draftWork.catch(() => undefined);
    }
};

export function trackDraftWork(work: Promise<unknown>): void {
    draftWork = work;
}

export function setDesignerSource(next: DesignerSource | null): void {
    source = next;
}

export function setDesignerActive(active: boolean): void {
    session.active = active;
}

export function linkDesignerDocument(next: DesignerDocument): void {
    document = next;
}
