import {
    clearDeletedHistory,
    deleteWithRestoreInfo,
    getDeletedItems,
    restoreFromTrash,
    restoreLastDeleted,
    type DeletedImageInfo,
    type FileRevision
} from '#lib/services/tauri/index.js';
import { warnSidecarFailures, type SidecarWarnings } from '#lib/services/sidecar-warnings.js';

export type { DeletedImageInfo };

/**
 * All trash deletions and restores go through this store, which reports sidecar failures.
 * A batch passes its own `SidecarWarnings` to show them as one warning.
 */
function createTrashStore() {
    let items = $state<DeletedImageInfo[]>([]);
    let pendingRestores = $state(0);
    let restoreQueue: Promise<unknown> = Promise.resolve();

    /** A second restore waits for the first instead of being skipped, since a skip would look like success. */
    function enqueueRestore<T>(restore: () => Promise<T>): Promise<T> {
        pendingRestores += 1;
        const result = restoreQueue.then(restore).finally(() => {
            pendingRestores -= 1;
        });
        restoreQueue = result.catch(() => undefined);
        return result;
    }

    return {
        get items() {
            return items;
        },

        get hasItems() {
            return items.length > 0;
        },

        get lastItem() {
            return items.length > 0 ? items[items.length - 1] : null;
        },

        get restoring() {
            return pendingRestores > 0;
        },

        get count() {
            return items.length;
        },

        async addDeletedItem(
            path: string,
            thumbnail: string,
            maxItems: number,
            batch?: SidecarWarnings,
            expected?: FileRevision
        ): Promise<DeletedImageInfo> {
            const { item, sidecarFailures } = await deleteWithRestoreInfo(
                path,
                thumbnail,
                maxItems,
                expected
            );
            items = [...items, item].slice(-maxItems);
            warnSidecarFailures('notTrashed', sidecarFailures, batch);
            return item;
        },

        restoreLast(): Promise<DeletedImageInfo | null> {
            return enqueueRestore(async () => {
                if (!items.length) return null;

                const lastItem = items[items.length - 1];
                const { sidecarFailures } = await restoreLastDeleted();
                items = items.filter((i) => i.originalPath !== lastItem.originalPath);
                warnSidecarFailures('notRestored', sidecarFailures);
                return lastItem;
            });
        },

        restoreItem(originalPath: string, batch?: SidecarWarnings): Promise<void> {
            return enqueueRestore(async () => {
                const sidecarFailures = await restoreFromTrash(originalPath);
                items = items.filter((i) => i.originalPath !== originalPath);
                warnSidecarFailures('notRestored', sidecarFailures, batch);
            });
        },

        async refresh() {
            items = await getDeletedItems();
        },

        async clear() {
            items = [];
            await clearDeletedHistory();
        }
    };
}

export const trashStore = createTrashStore();
