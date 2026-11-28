import { invoke } from '@tauri-apps/api/core';

/** `recursive` also watches subfolders, since the gallery lists their files together. */
export async function startWatching(directories: string[], recursive: boolean): Promise<void> {
    return await invoke('start_watching', { directories, recursive });
}

export async function stopWatching(): Promise<void> {
    return await invoke('stop_watching');
}

/** Event carrying the paths of changed files behind linked designer layers. */
export const LINKED_FILES_EVENT = 'designer-linked-files-changed';

/** Replaces the set of watched linked-layer files; an empty set stops watching. */
export async function watchLinkedFiles(paths: string[]): Promise<void> {
    return await invoke('watch_linked_files', { paths });
}
