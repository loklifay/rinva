import { closeDesigner, mayLeaveDesignerDocument } from '#lib/services/designer-leave.js';
import { takeOpenFiles } from '#lib/services/tauri/index.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';

/** What Explorer or a second instance requested, `null` when nothing is waiting. */
async function takeRequest(): Promise<string[] | null> {
    const files = await takeOpenFiles().catch(() => null);
    return files && files.length > 0 ? files : null;
}

async function openFiles(files: string[]): Promise<void> {
    if (files.length === 1) {
        const [filePath] = files;
        settingsStore.showViewerForOpenedFile();
        void imageStore.load(filePath);
        await galleryStore.navigateToFile(filePath, { followExplorerSort: true });
        return;
    }
    await galleryStore.openPaths(files);
    const current = galleryStore.currentImage;
    if (current) await imageStore.load(current.path);
}

/** `false` means nothing was waiting. */
export async function openRequestedFiles(): Promise<boolean> {
    const files = await takeRequest();
    if (!files) return false;
    await openFiles(files);
    return true;
}

/** The request the question about unsaved designer edits is asked for. */
let asked: string[] | null = null;

/** A request that arrives during the question replaces the one asked about, refusing drops both. */
export async function openOverDesigner(): Promise<void> {
    const files = await takeRequest();
    if (!files) return;
    const asking = asked !== null;
    asked = files;
    if (asking) return;

    let latest: string[] | null = null;
    try {
        if (await mayLeaveDesignerDocument()) latest = asked;
    } finally {
        asked = null;
    }
    if (!latest) return;
    await closeDesigner();
    await openFiles(latest);
    settingsStore.showViewerForOpenedFile();
}

/**
 * Shows the boot file before listing its folder, which competes for the disk. A later open
 * replaces the listing.
 */
export async function openBootFile(bootFile: string): Promise<void> {
    const intent = galleryStore.claimOpen();
    await imageStore.load(bootFile).catch(() => {});
    if (await openRequestedFiles()) return;
    if (!galleryStore.isLatestOpen(intent)) return;
    await galleryStore.openFile(bootFile, { followExplorerSort: true });
}
