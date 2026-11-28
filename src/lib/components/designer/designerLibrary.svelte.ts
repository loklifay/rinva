import {
    loadDesignerLibrary,
    saveDesignerLibrary,
    type ProjectBlob
} from '#lib/services/tauri/index.js';
import { logError } from '#lib/services/diagnostics.js';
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
    let loading: Promise<void> | null = null;
    let writes: Promise<unknown> = Promise.resolve();

    async function loadOnce(): Promise<void> {
        try {
            const { manifest, blobs } = await loadDesignerLibrary();
            const files = new Map(blobs.map((blob) => [blob.name, blob.bytes]));
            const parsed = parseLibraryManifest(manifest, files);
            const loaded: { id: UserPatternId; name: string }[] = [];
            for (const entry of parsed.patterns) {
                const bytes = files.get(entry.file);
                if (!bytes) continue;
                const tile = await decodeTile(bytes);
                if (!registerUserPattern({ id: entry.id, name: entry.name, tile })) continue;
                encoded[entry.id] = bytes.slice();
                loaded.push({ id: entry.id, name: entry.name });
            }
            for (const entry of parsed.brushTips) {
                const bytes = files.get(entry.file);
                if (!bytes) continue;
                if (!registerBrushTip(entry.id, tipFromImage(await decodeTile(bytes)))) continue;
                encoded[entry.id] = bytes.slice();
                tipIds.push(entry.id);
            }
            patterns = loaded;
            revision++;
        } catch (error) {
            logError('Designer library failed to load', error);
        }
    }

    /** Writes the whole library. The description is captured at call time and writes are queued. */
    function persist(): Promise<void> {
        const blobs: ProjectBlob[] = [];
        const manifest: LibraryManifest = {
            version: LIBRARY_VERSION,
            patterns: [],
            brushTips: []
        };
        for (const [index, item] of patterns.entries()) {
            const bytes = encoded[item.id];
            if (!bytes) continue;
            const file = `patterns/${index}.png`;
            manifest.patterns.push({ id: item.id, name: item.name, file });
            blobs.push({ name: file, bytes });
        }
        for (const [index, id] of tipIds.entries()) {
            const bytes = encoded[id];
            if (!bytes) continue;
            const file = `tips/${index}.png`;
            manifest.brushTips.push({ id, file });
            blobs.push({ name: file, bytes });
        }
        const write = writes.then(() => saveDesignerLibrary(manifest, blobs));
        writes = write.catch((error: unknown) =>
            logError('Designer library failed to save', error)
        );
        return write;
    }

    return {
        /** Library patterns in insertion order. */
        get patterns(): { id: UserPatternId; name: string }[] {
            return patterns;
        },

        /** All patterns known to the session: the library's and those of open projects. */
        get knownPatterns(): UserPattern[] {
            void revision;
            return registeredUserPatterns();
        },

        load(): Promise<void> {
            loading ??= loadOnce();
            return loading;
        },

        async addPattern(name: string, tile: PatternTile): Promise<UserPatternId | null> {
            const id = newUserPatternId();
            if (!registerUserPattern({ id, name, tile })) return null;
            encoded[id] = await encodeTile(tile);
            patterns.push({ id, name });
            revision++;
            await persist();
            return id;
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

        async addBrushTip(tip: BrushTip): Promise<BrushTipId | null> {
            const id = newBrushTipId();
            if (!registerBrushTip(id, tip)) return null;
            encoded[id] = await encodeTile(tipToImage(tip, { r: 0, g: 0, b: 0 }));
            tipIds.push(id);
            await persist();
            return id;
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
