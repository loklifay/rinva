import { invoke } from '@tauri-apps/api/core';

/**
 * `notConfigured` is not a failure: the build has no embedded signature-verification key,
 * so it cannot update and reports that instead of "up to date".
 */
export type UpdateCheck =
    | { status: 'notConfigured' }
    | { status: 'upToDate' }
    | {
          status: 'available';
          version: string;
          currentVersion: string;
          notes: string | null;
          /** A portable copy is updated from the release page, not by the installer. */
          portable: boolean;
      };

/** Payload of the `update-download-progress` event. */
export interface UpdateDownloadProgress {
    downloaded: number;
    /** The server may omit the content length; without it there is no fraction. */
    total: number | null;
}

export async function checkForUpdate(): Promise<UpdateCheck> {
    return await invoke<UpdateCheck>('check_for_update');
}

/**
 * Downloads and runs the installer for `version`. The promise settles only on failure: on
 * success the app exits so the installer can overwrite `rinva.exe`.
 */
export async function installUpdate(version: string): Promise<void> {
    return await invoke('install_update', { version });
}
