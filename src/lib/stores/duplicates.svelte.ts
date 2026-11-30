import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { isCancelled } from '#lib/errors.js';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { SvelteSet } from 'svelte/reactivity';
import { discardThumbUrl } from '#lib/services/thumbnail-cache.js';
import { warnSidecarFailures } from '#lib/services/sidecar-warnings.js';
import {
    DUPLICATE_PROGRESS_EVENT,
    deleteDuplicates,
    scanDuplicates,
    type DuplicateGroup,
    type DuplicateImage,
    type DuplicateMatchType,
    type ScanPhase,
    type ScanProgress,
    type ScanRequest
} from '#lib/services/tauri/index.js';

export type { DuplicateMatchType, ScanPhase, ScanProgress, ScanRequest };

/** A candidate with its preview; the dialog requests and holds the thumbnails itself. */
export interface DuplicateImageView extends DuplicateImage {
    thumbnail: string;
}

export interface DuplicateGroupView extends Omit<DuplicateGroup, 'images'> {
    images: DuplicateImageView[];
}

export type SelectionRule = 'allButBest' | 'keepNewest' | 'keepOldest' | 'byFolder';

function releaseGroupThumbs(gs: DuplicateGroupView[], keep?: (img: DuplicateImageView) => boolean) {
    for (const g of gs) {
        for (const img of g.images) {
            if (!(keep && keep(img))) discardThumbUrl(img.thumbnail);
        }
    }
}

export function isGroupWiped(group: DuplicateGroupView, selected: ReadonlySet<string>): boolean {
    return group.images.every((img) => selected.has(img.path));
}

/**
 * Re-picks the best copy after a partial deletion with the backend's `mark_best_image`
 * rule: smallest file for exact and pixel matches, highest resolution (then size) otherwise.
 */
function markBestImage(group: DuplicateGroupView): DuplicateGroupView {
    if (group.images.length === 0) return group;

    const prefersSmaller = group.matchType === 'exact' || group.matchType === 'pixels';
    let best = 0;
    for (let i = 1; i < group.images.length; i++) {
        const candidate = group.images[i];
        const current = group.images[best];
        if (prefersSmaller) {
            if (candidate.size < current.size) best = i;
        } else {
            const candidatePixels = candidate.width * candidate.height;
            const currentPixels = current.width * current.height;
            if (
                candidatePixels > currentPixels ||
                (candidatePixels === currentPixels && candidate.size >= current.size)
            ) {
                best = i;
            }
        }
    }

    return {
        ...group,
        images: group.images.map((img, i) => ({ ...img, isBest: i === best }))
    };
}

function createDuplicatesStore() {
    let groups = $state<DuplicateGroupView[]>([]);
    let scanning = $state(false);
    let progress = $state<ScanProgress | null>(null);
    const selectedForDeletion = new SvelteSet<string>();
    let appliedRule = $state<SelectionRule | null>(null);
    let selectionBeforeRule: string[] = [];
    let progressUnlisten: UnlistenFn | null = null;
    let scanToken = 0;
    let scanRequestId: number | null = null;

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
        get selectedImages(): DuplicateImageView[] {
            return groups.flatMap((group) =>
                group.images.filter((img) => selectedForDeletion.has(img.path))
            );
        },

        /** Groups that would have no copy left after the deletion. */
        get wipedGroupCount(): number {
            return groups.filter((group) => isGroupWiped(group, selectedForDeletion)).length;
        },

        /**
         * `false` when the scan was cancelled (an empty list then does not mean "no
         * duplicates"). A scan whose token changed is aborted and its reply is dropped.
         */
        async scan(request: ScanRequest): Promise<boolean> {
            if (scanning) return false;
            const token = ++scanToken;
            scanning = true;
            progress = null;
            releaseGroupThumbs(groups);
            groups = [];
            clearSelection();

            const requestId = nextBatchId();
            scanRequestId = requestId;

            let completed = false;
            // Subscribing inside the try keeps a subscription failure from leaving `scanning` set.
            try {
                progressUnlisten = await listen<ScanProgress>(DUPLICATE_PROGRESS_EVENT, (event) => {
                    if (token === scanToken) progress = event.payload;
                });

                const result = await scanDuplicates(requestId, request);
                if (token !== scanToken) return false;

                groups = result.map((g) => ({
                    ...g,
                    images: g.images.map((img) => ({
                        ...img,
                        thumbnail: ''
                    }))
                }));
                completed = true;
            } catch (e) {
                if (!isCancelled(e)) throw e;
            } finally {
                scanning = false;
                scanRequestId = null;
                progressUnlisten?.();
                progressUnlisten = null;
            }
            return completed;
        },

        /** A cancelled scan yields no groups; a partial hash set would present pairs as unique files. */
        cancelScan() {
            if (scanRequestId !== null) cancelBatch(scanRequestId);
        },

        /**
         * The store takes ownership of every URL passed in; one that cannot be attached (the
         * copy was deleted while its preview was in flight) is discarded immediately.
         */
        setImageThumbnails(
            entries: { groupId: number; imagePath: string; thumbnail: string }[],
            token: number
        ) {
            if (token !== scanToken) {
                for (const e of entries) {
                    discardThumbUrl(e.thumbnail);
                }
                return;
            }
            if (entries.length === 0) return;

            // Temporary map scoped to this function; it needs no reactivity.
            // eslint-disable-next-line svelte/prefer-svelte-reactivity
            const byGroup = new Map<number, Map<string, string>>();
            for (const e of entries) {
                let m = byGroup.get(e.groupId);
                if (!m) {
                    // eslint-disable-next-line svelte/prefer-svelte-reactivity
                    m = new Map();
                    byGroup.set(e.groupId, m);
                }
                discardThumbUrl(m.get(e.imagePath));
                m.set(e.imagePath, e.thumbnail);
            }

            groups = groups.map((g) => {
                const m = byGroup.get(g.id);
                if (!m) return g;
                return {
                    ...g,
                    images: g.images.map((img) => {
                        const thumbnail = m.get(img.path);
                        if (thumbnail === undefined) return img;
                        m.delete(img.path);
                        discardThumbUrl(img.thumbnail);
                        return { ...img, thumbnail };
                    })
                };
            });

            for (const m of byGroup.values()) {
                for (const thumbnail of m.values()) discardThumbUrl(thumbnail);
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

        /**
         * Deleted files leave the view and a locked file stays listed. A file replaced or edited
         * since the scan is left on disk but leaves the view too: its match no longer holds.
         */
        async deleteSelected(): Promise<{ deleted: number; failed: number; outdated: number }> {
            const copies = groups
                .flatMap((group) => group.images)
                .filter((img) => selectedForDeletion.has(img.path))
                .map(({ path, revision }) => ({ path, revision }));
            const outcome = await deleteDuplicates(copies);
            warnSidecarFailures('notTrashed', outcome.sidecarFailures);
            const failed = new Set(outcome.failed);
            const outdated = new Set(outcome.outdated);
            const removed = new Set(
                copies.map(({ path }) => path).filter((path) => !failed.has(path))
            );

            for (const group of groups) {
                for (const img of group.images) {
                    if (removed.has(img.path)) discardThumbUrl(img.thumbnail);
                }
            }

            const survivors = groups.map((g) => ({
                ...g,
                images: g.images.filter((img) => !removed.has(img.path))
            }));

            releaseGroupThumbs(survivors.filter((g) => g.images.length <= 1));

            groups = survivors
                .filter((g) => g.images.length > 1)
                // The deletion may have removed the copy marked as best.
                .map(markBestImage);

            clearSelection();
            return {
                deleted: removed.size - outdated.size,
                failed: failed.size,
                outdated: outdated.size
            };
        },

        clear() {
            scanToken++;
            releaseGroupThumbs(groups);
            groups = [];
            clearSelection();
            progress = null;
        }
    };
}

export const duplicatesStore = createDuplicatesStore();
