/**
 * The slice of designer mode the rest of the app needs; it keeps the document code out of
 * the startup bundle. `designerStore.state.active` reads and writes this flag.
 */
interface DesignerDocument {
    hasUnsavedChanges(): boolean;
    deactivate(): void;
}

const session = $state({ active: false });

/** The document is linked when the designer store loads; until then the mode is inactive. */
let document: DesignerDocument | null = null;

export const designerSession = {
    get active(): boolean {
        return session.active;
    },

    get hasUnsavedChanges(): boolean {
        return session.active && (document?.hasUnsavedChanges() ?? false);
    },

    deactivate(): void {
        document?.deactivate();
    }
};

export function setDesignerActive(active: boolean): void {
    session.active = active;
}

export function linkDesignerDocument(next: DesignerDocument): void {
    document = next;
}
