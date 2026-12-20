import { logError } from '#lib/services/diagnostics.js';
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { cancelBatch, nextBatchId } from '#lib/services/batch-cancel.js';
import { errorText } from '#lib/errors.js';
import { coalesceFrame } from '#lib/frameThrottle.js';
import {
    getMarks,
    getMarksBatch,
    setMark,
    NO_MARKS,
    type MarkEdit,
    type MarkLabel,
    type Marks
} from '#lib/services/tauri/index.js';
import { toast } from './toast.svelte';
import { t } from '#lib/i18n/index.js';
import { get } from 'svelte/store';

/** Paths per call, so tiles fill in as they are read. */
const BATCH_SIZE = 200;

/**
 * Ratings and color labels of the open folder, for sorting and filtering the gallery.
 * The folder is read on first access to marks, not on open.
 */
function createMarksStore() {
    const entries = new SvelteMap<string, Marks>();
    /** Signal for one-off rating sorts; label changes do not touch it. */
    let ratingRevision = $state(0);

    /**
     * `untrack` keeps a mutator called from `$effect` (e.g. [reset]) from depending on its
     * own write, which ends in `effect_update_depth_exceeded`.
     */
    function bumpRevision() {
        ratingRevision = untrack(() => ratingRevision) + 1;
    }

    /** Chunk signals coalesce per frame; each one triggers a sort pass over the folder. */
    const bumpForBatch = coalesceFrame(bumpRevision, undefined);

    /** Stores marks; `true` when the rating that drives the order changed. */
    function put(path: string, marks: Marks): boolean {
        const before = (entries.get(path) ?? NO_MARKS).rating;
        entries.set(path, marks);
        return marks.rating !== before;
    }

    function drop(path: string): boolean {
        const before = (entries.get(path) ?? NO_MARKS).rating;
        entries.delete(path);
        return before !== NO_MARKS.rating;
    }

    let loadingDirectory: string | null = null;
    let requestId: number | null = null;
    /**
     * The latest folder list; a running pass picks up later paths. The list is stored as is
     * because `loadDirectory` is called every frame.
     */
    let latestImages: readonly { path: string }[] = [];
    let loadGeneration = 0;
    /** Bumped by a reset only. A new folder pass keeps single reads and the rollback of edits valid. */
    let storeGeneration = 0;

    /** Edits waiting for the marks of an unread file. Later edits of the file join the same read. */
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal queue, not read by markup
    const editReads = new Map<string, Promise<Marks>>();

    /** Accepted edits not yet written, including those waiting for a read. */
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal queue, not read by markup
    const unwritten = new Set<Promise<void>>();

    function track(edit: Promise<void>): Promise<void> {
        unwritten.add(edit);
        void edit.finally(() => unwritten.delete(edit));
        return edit;
    }

    /**
     * Per-file write queue: last edit number, the marks the accepted edits add up to, whether an
     * edit failed, and chain tail. Survives a reset.
     */
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal queue, not read by markup
    const writes = new Map<
        string,
        { latest: number; written: Marks; failed: boolean; tail: Promise<void> }
    >();

    /** Edit clock: a read does not overwrite an edit made after it started. */
    let editClock = 0;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- internal marks, not read by markup
    const editedAt = new Map<string, number>();

    function editedSince(path: string, startedAt: number) {
        return (editedAt.get(path) ?? 0) > startedAt;
    }

    /** The result is returned even if a reset outdated it. */
    async function readOne(path: string): Promise<Marks> {
        const generation = storeGeneration;
        const startedAt = editClock;
        let marks: Marks;
        try {
            marks = await getMarks(path);
        } catch (e) {
            logError('Failed to read marks', e);
            marks = NO_MARKS;
        }
        if (generation === storeGeneration && !editedSince(path, startedAt) && put(path, marks)) {
            bumpRevision();
        }
        return marks;
    }

    async function loadPaths(paths: string[], generation: number) {
        for (let at = 0; at < paths.length; at += BATCH_SIZE) {
            if (generation !== loadGeneration) return;
            const chunk = paths.slice(at, at + BATCH_SIZE);
            const id = nextBatchId();
            const startedAt = editClock;
            requestId = id;
            let results: Marks[];
            try {
                results = await getMarksBatch(id, chunk);
            } finally {
                if (requestId === id) requestId = null;
            }
            // A read cancelled in the backend returns empty marks, which must not overwrite loaded ones.
            if (generation !== loadGeneration) return;
            let ratingsChanged = false;
            chunk.forEach((path, index) => {
                if (!editedSince(path, startedAt)) {
                    ratingsChanged = put(path, results[index] ?? NO_MARKS) || ratingsChanged;
                }
            });
            if (ratingsChanged) bumpForBatch.push(undefined);
        }
    }

    return {
        /** Marks of a file; empty until read. */
        of(path: string): Marks {
            return entries.get(path) ?? NO_MARKS;
        },

        get ratingRevision() {
            return ratingRevision;
        },

        /**
         * Keyed on paths without read marks, not the folder name: the first call often sees
         * a still-streaming, empty listing.
         */
        async loadDirectory(directory: string | null, images: { path: string }[]) {
            if (!directory) return;
            latestImages = images;

            if (loadingDirectory === directory) return;
            if (requestId !== null) cancelBatch(requestId);

            const generation = ++loadGeneration;
            loadingDirectory = directory;
            try {
                for (;;) {
                    if (generation !== loadGeneration) return;
                    const pending: string[] = [];
                    for (const { path } of latestImages) if (!entries.has(path)) pending.push(path);
                    if (pending.length === 0) break;
                    await loadPaths(pending, generation);
                }
            } catch (e) {
                logError('Failed to read marks', e);
            } finally {
                if (generation === loadGeneration) loadingDirectory = null;
            }
        },

        /** Marks of a single file, for the viewer, where the folder is not read. */
        async ensure(path: string) {
            if (!entries.has(path)) await readOne(path);
        },

        /** Resolves once every accepted edit has been written or has failed. */
        async settled() {
            while (unwritten.size > 0) await Promise.all(unwritten);
        },

        /**
         * Updates the in-memory value at once and writes only the changed mark. After a failure
         * the last edit in the queue restores what was written. Writes per file run in order.
         */
        apply(path: string, change: MarkEdit, known: Marks): Promise<void> {
            const queue = writes.get(path) ?? {
                latest: 0,
                written: known,
                failed: false,
                tail: Promise.resolve()
            };
            writes.set(path, queue);
            const revisionOfWrite = ++queue.latest;
            const generation = storeGeneration;
            editedAt.set(path, ++editClock);
            if (put(path, { ...known, ...change })) bumpRevision();

            queue.tail = queue.tail.then(async () => {
                try {
                    await setMark(path, change);
                    queue.written = { ...queue.written, ...change };
                } catch (e) {
                    queue.failed = true;
                    toast.error(get(t)('toast.marksFailed', { values: { error: errorText(e) } }));
                }
                if (queue.latest !== revisionOfWrite) return;
                writes.delete(path);
                if (queue.failed && generation === storeGeneration && put(path, queue.written)) {
                    bumpRevision();
                }
            });
            return queue.tail;
        },

        /** Sets the rating as is, without toggling; for digit keys. */
        applyRating(path: string, rating: number) {
            return this.editKnown(path, () => ({ rating }));
        },

        /** Pressing the same star again clears the rating, as in Bridge and Lightroom. */
        setRating(path: string, rating: number) {
            return this.editKnown(path, (current) => ({
                rating: current.rating === rating ? 0 : rating
            }));
        },

        setLabel(path: string, label: MarkLabel | null) {
            return this.editKnown(path, (current) => ({
                label: current.label === label ? null : label
            }));
        },

        /**
         * Unread marks are read first: the edit may depend on them and a failure restores them.
         * Edits of one file apply in the order they were made.
         */
        editKnown(path: string, edit: (current: Marks) => MarkEdit): Promise<void> {
            const known = entries.get(path);
            let read = editReads.get(path);
            if (known && !read) return track(this.apply(path, edit(known), known));
            if (!read) {
                read = readOne(path).finally(() => editReads.delete(path));
                editReads.set(path, read);
            }
            return track(
                read.then((marks) => {
                    const current = entries.get(path) ?? marks;
                    return this.apply(path, edit(current), current);
                })
            );
        },

        /** The file was renamed, deleted or rewritten; its marks are reread immediately. */
        refresh(path: string) {
            if (drop(path)) bumpRevision();
            return this.ensure(path);
        },

        /**
         * The folder pass reads these marks again. A read in progress does not bring the old ones
         * back.
         */
        forget(paths: Iterable<string>) {
            editClock += 1;
            let ratingsChanged = false;
            for (const path of paths) {
                editedAt.set(path, editClock);
                ratingsChanged = drop(path) || ratingsChanged;
            }
            if (ratingsChanged) bumpRevision();
        },

        reset() {
            if (requestId !== null) cancelBatch(requestId);
            requestId = null;
            loadingDirectory = null;
            latestImages = [];
            loadGeneration++;
            storeGeneration++;
            editedAt.clear();
            entries.clear();
            bumpRevision();
        }
    };
}

export const marksStore = createMarksStore();
