import { untrack } from 'svelte';

/**
 * Calls `load` only when the canvas is ready and the image data or path changed. The props are
 * getters over the gallery store, so a new neighbor file would otherwise reload and discard the
 * document; derived values compare by value. Creates an effect: call during component init.
 */
export function loadOnImageChange(
    ready: () => boolean,
    data: () => string,
    path: () => string,
    load: () => void
): void {
    const loadedData = $derived(data());
    const loadedPath = $derived(path());
    $effect(() => {
        if (ready() && loadedData && loadedPath) untrack(load);
    });
}
