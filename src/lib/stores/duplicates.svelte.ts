import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { isCancelled } from '#lib/errors.js';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { discardThumbUrl } from '#lib/services/thumbnail-cache.js';
import { warnSidecarFailures } from '#lib/services/sidecar-warnings.js';
import {
    DUPLICATE_PROGRESS_EVENT,
    deleteDuplicates,
    scanDuplicates,
    type DuplicateCopy,
    type DuplicateGroup,
    type DuplicateImage,
    type DuplicateMatchType,
    type ScanPhase,
    type ScanProgress,
    type ScanRequest
} from '#lib/services/tauri/index.js';

export type {
    DuplicateGroup,
    DuplicateImage,
    DuplicateMatchType,
    ScanPhase,
    ScanProgress,
    ScanRequest
};

export type SelectionRule = 'allButBest' | 'keepNewest' | 'keepOldest' | 'byFolder';

export function isGroupWiped(group: DuplicateGroup, selected: ReadonlySet<string>): boolean {
    return group.images.every((img) => selected.has(img.path));
}

interface DeletionCounts {
    deleted: number;
    failed: number;
    outdated: number;
    /** Left because a copy to keep had changed. */
    withheld: number;
}

function copyOf({ path, revision, sidecars }: DuplicateImage): DuplicateCopy {
    return { path, revision, sidecars };
}

/** After a partial deletion the best copy is the survivor the backend ranked highest. */
function markBestImage(group: DuplicateGroup): DuplicateGroup {
    const best = group.images.reduce<DuplicateImage | undefined>(
        (top, img) => (top === undefined || img.rank < top.rank ? img : top),
        undefined
    );
    if (best === undefined || best.isBest) return group;
    return {
        ...group,
        images: group.images.map((img) => ({ ...img, isBest: img.path === best.path }))
    };
}

function createDuplicatesStore() {
    let groups = $state<DuplicateGroup[]>([]);
    /** Preview Blob URLs by path, owned by the store. A tile reads only its own key. */
    const previews = new SvelteMap<string, string>();
    /** Paths in the results. A preview of any other path has no tile left to show it. */
    let listed = new Set<string>();
    let scanning = $state(false);
    let progress = $state<ScanProgress | null>(null);
    const selectedForDeletion = new SvelteSet<string>();
    let appliedRule = $state<SelectionRule | null>(null);
    let selectionBeforeRule: string[] = [];
    let progressUnlisten: UnlistenFn | null = null;
    let scanToken = 0;
    let scanRequestId: number | null = null;
    /**
     * The backend misses a stop pressed before it registered the scan or after it finished, with
     * the reply still on its way.
     */
    let scanCancelled = false;

    function setGroups(next: DuplicateGroup[]) {
        groups = next;
        listed = new Set(next.flatMap((group) => group.images.map((img) => img.path)));
        for (const [path, url] of Array.from(previews)) {
            if (listed.has(path)) continue;
            discardThumbUrl(url);
            previews.delete(path);
        }
    }

    function setSelection(paths: Iterable<string>) {
        selectedForDeletion.clear();
        for (const path of paths) selectedForDeletion.add(path);
    }

    function clearSelection() {
        selectedForDeletion.clear();
        appliedRule = null;
        selectionBeforeRule = [];
    }

    /** Consecutive rules share one undo point: the selection before the first of them. */
    function applyRule(rule: SelectionRule, paths: Iterable<string>) {
        if (appliedRule === null) selectionBeforeRule = Array.from(selectedForDeletion);
        appliedRule = rule;
        setSelection(paths);
    }

    return {
        get groups() {
            return groups;
        },

        get scanToken() {
            return scanToken;
        },

        get scanning() {
            return scanning;
        },

        get progress() {
            return progress;
        },

        get selectedForDeletion() {
            return selectedForDeletion;
        },

        get totalDuplicates() {
            return groups.reduce((sum, g) => sum + g.images.length - 1, 0);
        },

        get appliedRule() {
            return appliedRule;
        },

        get selectedCount() {
            return selectedForDeletion.size;
        },

        get selectedBytes() {
            let bytes = 0;
            for (const group of groups) {
                for (const img of group.images) {
                    if (selectedForDeletion.has(img.path)) bytes += img.size;
                }
            }
            return bytes;
        },

        /** Images marked for deletion, in group order as shown in the dialog. */
        get selectedImages(): DuplicateImage[] {
            return groups.flatMap((group) =>
                group.images.filter((img) => selectedForDeletion.has(img.path))
            );
        },

        /**
         * `null` when the scan was cancelled (an empty list then does not mean "no
         * duplicates"). The reply of a stopped scan or of one whose token changed is dropped.
         */
        async scan(request: ScanRequest): Promise<{ unreadFolders: number } | null> {
            if (scanning) return null;
            const token = ++scanToken;
            scanning = true;
            progress = null;
            setGroups([]);
            clearSelection();

            const requestId = nextBatchId();
            scanRequestId = requestId;
            scanCancelled = false;

            // Subscribing inside the try keeps a subscription failure from leaving `scanning` set.
            try {
                progressUnlisten = await listen<ScanProgress>(DUPLICATE_PROGRESS_EVENT, (event) => {
                    if (token === scanToken) progress = event.payload;
                });
                if (scanCancelled || token !== scanToken) return null;

                const { groups: found, unreadFolders } = await scanDuplicates(requestId, request);
                if (scanCancelled || token !== scanToken) return null;

                setGroups(found);
                return { unreadFolders };
            } catch (e) {
                if (!isCancelled(e)) throw e;
                return null;
            } finally {
                scanning = false;
                scanRequestId = null;
                progressUnlisten?.();
                progressUnlisten = null;
            }
        },

        /** A cancelled scan yields no groups; a partial hash set would present pairs as unique files. */
        cancelScan() {
            if (scanRequestId === null) return;
            scanCancelled = true;
            cancelBatch(scanRequestId);
        },

        previewOf(path: string): string | undefined {
            return previews.get(path);
        },

        /**
         * Takes ownership of `url`. A preview from an older scan or of a copy already deleted is
         * discarded at once.
         */
        setPreview(path: string, url: string, token: number) {
            if (token !== scanToken || !listed.has(path)) {
                discardThumbUrl(url);
                return;
            }
            discardThumbUrl(previews.get(path));
            previews.set(path, url);
        },

        /** Revokes the oldest previews over `budget`, sparing the paths `keep` accepts. */
        trimPreviews(budget: number, keep: (path: string) => boolean) {
            let excess = previews.size - budget;
            for (const [path, url] of Array.from(previews)) {
                if (excess <= 0) return;
                if (keep(path)) continue;
                discardThumbUrl(url);
                previews.delete(path);
                excess -= 1;
            }
        },

        toggleSelection(path: string) {
            if (!selectedForDeletion.delete(path)) selectedForDeletion.add(path);
        },

        selectAllNonBest() {
            applyRule(
                'allButBest',
                groups.flatMap((group) =>
                    group.images.filter((img) => !img.isBest).map((img) => img.path)
                )
            );
        },

        applyRule,

        undoRule() {
            if (appliedRule === null) return;
            setSelection(selectionBeforeRule);
            appliedRule = null;
            selectionBeforeRule = [];
        },

        clearSelection,

        isSelected(path: string) {
            return selectedForDeletion.has(path);
        },

        /** Unmarks the best copy of every group marked whole and returns the number of groups. */
        spareWipedGroups(): number {
            const wiped = groups.filter((group) => isGroupWiped(group, selectedForDeletion));
            for (const { images } of wiped) {
                selectedForDeletion.delete((images.find((img) => img.isBest) ?? images[0]).path);
            }
            return wiped.length;
        },

        /**
         * Deleted files leave the view, a locked or withheld file stays listed. A file replaced or
         * edited since the scan leaves the view too, kept or not: its match no longer holds.
         */
        async deleteSelected(): Promise<DeletionCounts> {
            const deletions = groups
                .map(({ images }) => ({
                    keep: images.filter((img) => !selectedForDeletion.has(img.path)).map(copyOf),
                    delete: images.filter((img) => selectedForDeletion.has(img.path)).map(copyOf)
                }))
                .filter((deletion) => deletion.delete.length > 0);
            const outcome = await deleteDuplicates(deletions);
            warnSidecarFailures('notTrashed', outcome.sidecarFailures);
            const chosen = deletions.flatMap((deletion) => deletion.delete.map(({ path }) => path));
            const outdated = new Set(outcome.outdated);
            const left = new Set([...outcome.failed, ...outcome.withheld, ...outdated]);
            const deleted = chosen.filter((path) => !left.has(path));
            const removed = new Set([...deleted, ...outdated]);

            setGroups(
                groups
                    .map((g) => ({
                        ...g,
                        images: g.images.filter((img) => !removed.has(img.path))
                    }))
                    .filter((g) => g.images.length > 1)
                    // The deletion may have removed the copy marked as best.
                    .map(markBestImage)
            );

            clearSelection();
            return {
                deleted: deleted.length,
                failed: outcome.failed.length,
                outdated: chosen.filter((path) => outdated.has(path)).length,
                withheld: outcome.withheld.length
            };
        },

        clear() {
            scanToken++;
            setGroups([]);
            clearSelection();
            progress = null;
        }
    };
}

export const duplicatesStore = createDuplicatesStore();
