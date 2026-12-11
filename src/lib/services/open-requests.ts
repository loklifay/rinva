import { takeOpenFiles } from '#lib/services/tauri/index.js';
import { galleryStore } from '#lib/stores/gallery.svelte.js';
import { imageStore } from '#lib/stores/image.svelte.js';
import { settingsStore } from '#lib/stores/settings.svelte.js';

/**
 * Opens what Explorer or a second instance requested: one file in its folder, or a batch as
 * one list, like a multi-file drop. `false` means nothing was waiting.
 */
export async function openRequestedFiles(): Promise<boolean> {
    const files = await takeOpenFiles().catch(() => null);
    if (!files || files.length === 0) return false;
    if (files.length === 1) {
        const [filePath] = files;
        settingsStore.showViewerForOpenedFile();
        void imageStore.load(filePath);
        await galleryStore.navigateToFile(filePath, { followExplorerSort: true });
        return true;
    }
    await galleryStore.openPaths(files);
    const current = galleryStore.currentImage;
    if (current) await imageStore.load(current.path);
    return true;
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
