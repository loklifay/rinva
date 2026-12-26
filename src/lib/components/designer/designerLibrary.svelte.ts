import {
    loadDesignerLibrary,
    saveDesignerLibrary,
    type ProjectBlob
} from '#lib/services/tauri/index.js';
import { logError } from '#lib/services/diagnostics.js';
import { unsavedWork } from '#lib/services/unsaved-work.js';
import { linkLibraryFlush } from '#lib/stores/designerSession.svelte.js';
import type { PngBytes } from '#lib/types/designer.js';
import {
    newBrushTipId,
    registerBrushTip,
    tipFromImage,
    tipToImage,
    type BrushTip,
    type BrushTipId
} from './brushTips';
import {
    LIBRARY_VERSION,
    decodeTile,
    encodeTile,
    parseLibraryManifest,
    type LibraryManifest
} from './libraryFile';
import {
    newUserPatternId,
    registerUserPattern,
    registeredUserPatterns,
    type PatternTile,
    type UserPattern,
    type UserPatternId
} from './patterns';

/**
 * The user's patterns and brush tips for the session: read from the library file
 * (`libraryFile.ts`) on mode entry and written back on each edit.
 */
function createDesignerLibrary() {
    let patterns = $state<{ id: UserPatternId; name: string }[]>([]);
    /** Increments whenever the session learns a pattern; pattern pickers read it. */
    let revision = $state(0);
    /** Cached PNG of each entry, so an edit does not re-encode the whole library. */
    const encoded: Record<string, PngBytes> = {};
    let tipIds: BrushTipId[] = [];
    /** Entries whose image did not decode. They are written back as they were, never dropped. */
    let undecoded: {
        patterns: { id: UserPatternId; name: string; bytes: PngBytes }[];
        brushTips: { id: BrushTipId; bytes: PngBytes }[];
    } = { patterns: [], brushTips: [] };
    /** Writes wait for a read of the file: one from a failed read would replace the library. */
    let loaded = false;
    let loading: Promise<boolean> | null = null;
    let writes: Promise<unknown> = Promise.resolve();
    /** Numbers of the last edit asked to be written and of the last one in the file. */
    let edits = 0;
    let written = 0;
    /** Additions still reading or encoding, which have not reached `writes` yet. */
    let additions: Promise<unknown> = Promise.resolve();

    function trackAddition<T>(addition: Promise<T>): Promise<T> {
        additions = Promise.allSettled([additions, addition]);
        return addition;
    }

    /** Decodes everything first and publishes the whole library at once. */
    async function loadOnce(): Promise<boolean> {
        try {
            const { manifest, blobs } = await loadDesignerLibrary();
            const files = new Map(blobs.map((blob) => [blob.name, blob.bytes]));
            const parsed = parseLibraryManifest(manifest, files);
            // Copies: the blobs are views into one large reply.
            const bytesOf = (file: string) => files.get(file)?.slice();
            const tile = (bytes: PngBytes) => decodeTile(bytes).catch(() => null);
            const read = {
                patterns: [] as { id: UserPatternId; name: string; tile: PatternTile }[],
                brushTips: [] as { id: BrushTipId; tip: BrushTip }[],
                encoded: {} as Record<string, PngBytes>,
                undecoded: { patterns: [], brushTips: [] } as typeof undecoded
            };
            for (const { id, name, file } of parsed.patterns) {
                const bytes = bytesOf(file);
                if (!bytes) continue;
                const decoded = await tile(bytes);
                if (!decoded) read.undecoded.patterns.push({ id, name, bytes });
                else read.patterns.push({ id, name, tile: decoded });
                read.encoded[id] = bytes;
            }
            for (const { id, file } of parsed.brushTips) {
                const bytes = bytesOf(file);
                if (!bytes) continue;
                const decoded = await tile(bytes);
                if (!decoded) read.undecoded.brushTips.push({ id, bytes });
                else read.brushTips.push({ id, tip: tipFromImage(decoded) });
                read.encoded[id] = bytes;
            }

            Object.assign(encoded, read.encoded);
            patterns = read.patterns
                .filter((entry) => registerUserPattern(entry))
                .map(({ id, name }) => ({ id, name }));
            tipIds = read.brushTips
                .filter((entry) => registerBrushTip(entry.id, entry.tip))
                .map(({ id }) => id);
            undecoded = read.undecoded;
            loaded = true;
            revision++;
            return true;
        } catch (error) {
            logError('Designer library failed to load', error);
            return false;
        }
    }

    function load(): Promise<boolean> {
        loading ??= loadOnce().then((done) => {
            if (!done) loading = null;
            return done;
        });
        return loading;
    }

    async function ensureLoaded(): Promise<void> {
        if (!(await load())) throw new Error('The designer library could not be read');
    }

    /** Writes the whole library. The description is captured at call time and writes are queued. */
    function persist(): Promise<void> {
        if (!loaded) {
            const refused = Promise.reject(new Error('The designer library is not loaded'));
            refused.catch((error: unknown) => logError('Designer library failed to save', error));
            return refused;
        }
        const blobs: ProjectBlob[] = [];
        const manifest: LibraryManifest = {
            version: LIBRARY_VERSION,
            patterns: [],
            brushTips: []
        };
        const kept = [
            ...patterns.flatMap((item) => {
                const bytes = encoded[item.id];
                return bytes ? [{ ...item, bytes }] : [];
            }),
            ...undecoded.patterns
        ];
        for (const [index, item] of kept.entries()) {
            const file = `patterns/${index}.png`;
            manifest.patterns.push({ id: item.id, name: item.name, file });
            blobs.push({ name: file, bytes: item.bytes });
        }
        const tips = [
            ...tipIds.flatMap((id) => {
                const bytes = encoded[id];
                return bytes ? [{ id, bytes }] : [];
            }),
            ...undecoded.brushTips
        ];
        for (const [index, { id, bytes }] of tips.entries()) {
            const file = `tips/${index}.png`;
            manifest.brushTips.push({ id, file });
            blobs.push({ name: file, bytes });
        }
        const edit = ++edits;
        unsavedWork.set('library', true);
        const write = writes.then(async () => {
            await saveDesignerLibrary(manifest, blobs);
            written = edit;
            unsavedWork.set('library', written !== edits);
        });
        writes = write.catch((error: unknown) =>
            logError('Designer library failed to save', error)
        );
        return write;
    }

    async function addPattern(name: string, tile: PatternTile): Promise<UserPatternId | null> {
        await ensureLoaded();
        const id = newUserPatternId();
        if (!registerUserPattern({ id, name, tile })) return null;
        encoded[id] = await encodeTile(tile);
        patterns.push({ id, name });
        revision++;
        await persist();
        return id;
    }

    async function addBrushTip(tip: BrushTip): Promise<BrushTipId | null> {
        await ensureLoaded();
        const id = newBrushTipId();
        if (!registerBrushTip(id, tip)) return null;
        encoded[id] = await encodeTile(tipToImage(tip, { r: 0, g: 0, b: 0 }));
        tipIds.push(id);
        await persist();
        return id;
    }

    return {
        /** Retries a write that failed. `false` means the file lacks some of the edits. */
        async flush(): Promise<boolean> {
            await additions;
            const target = edits;
            await writes;
            if (written < target) await persist().catch(() => undefined);
            return written >= target;
        },

        /** Library patterns in insertion order. */
        get patterns(): { id: UserPatternId; name: string }[] {
            return patterns;
        },

        /** All patterns known to the session: the library's and those of open projects. */
        get knownPatterns(): UserPattern[] {
            void revision;
            return registeredUserPatterns();
        },

        /** @returns whether the library file was read. A failed read is retried next time. */
        load,

        /** Rejects when the library file cannot be read: a write would replace it. */
        addPattern(name: string, tile: PatternTile): Promise<UserPatternId | null> {
            return trackAddition(addPattern(name, tile));
        },

        renamePattern(id: UserPatternId, name: string): void {
            const trimmed = name.trim();
            const item = patterns.find((entry) => entry.id === id);
            if (!item || !trimmed) return;
            item.name = trimmed;
            const known = registeredUserPatterns().find((entry) => entry.id === id);
            if (known) registerUserPattern({ ...known, name: trimmed });
            revision++;
            void persist();
        },

        /** Leaves the library but stays in the session, since an open document may use it. */
        removePattern(id: UserPatternId): void {
            patterns = patterns.filter((entry) => entry.id !== id);
            delete encoded[id];
            void persist();
        },

        /** Patterns that arrive with a project: added to the session, not to the library. */
        adoptPatterns(adopted: readonly UserPattern[]): void {
            let changed = false;
            for (const pattern of adopted) changed = registerUserPattern(pattern) || changed;
            if (changed) revision++;
        },

        addBrushTip(tip: BrushTip): Promise<BrushTipId | null> {
            return trackAddition(addBrushTip(tip));
        },

        /** Drops tips that no set references any more. */
        pruneBrushTips(used: ReadonlySet<string>): void {
            const kept = tipIds.filter((id) => used.has(id));
            if (kept.length === tipIds.length) return;
            for (const id of tipIds) if (!used.has(id)) delete encoded[id];
            tipIds = kept;
            void persist();
        }
    };
}

export const designerLibrary = createDesignerLibrary();
linkLibraryFlush(() => designerLibrary.flush());
