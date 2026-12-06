import { logError } from '#lib/services/diagnostics.js';
import { errorText } from '#lib/errors.js';
import { checkForUpdate } from '#lib/services/tauri/updateService.js';

export type UpdateStatus =
    | { kind: 'idle' }
    | { kind: 'checking' }
    | { kind: 'notConfigured' }
    | { kind: 'upToDate' }
    | {
          kind: 'available';
          version: string;
          currentVersion: string;
          notes: string | null;
          portable: boolean;
      }
    | { kind: 'failed'; message: string };

/**
 * Result of the last update check. The backend holds the found update with its signature,
 * so the dialog does not re-check.
 */
function createUpdateStore() {
    let status = $state<UpdateStatus>({ kind: 'idle' });

    return {
        get status(): UpdateStatus {
            return status;
        },

        /** No second check starts while one runs; the later reply would otherwise win. */
        async check(): Promise<UpdateStatus> {
            if (status.kind === 'checking') return status;

            status = { kind: 'checking' };
            try {
                const result = await checkForUpdate();
                status =
                    result.status === 'available'
                        ? {
                              kind: 'available',
                              version: result.version,
                              currentVersion: result.currentVersion,
                              notes: result.notes,
                              portable: result.portable
                          }
                        : { kind: result.status };
            } catch (e) {
                logError('Update check failed', e);
                status = { kind: 'failed', message: errorText(e) };
            }
            return status;
        }
    };
}

export const updateStore = createUpdateStore();
