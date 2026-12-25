import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FileFailure } from '#lib/services/tauri/index.js';
import type { ConflictAnswer, ConflictQuestion } from '#lib/stores/conflict.svelte.js';
import type { ToastOptions } from '#lib/stores/toast.svelte.js';

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: (cb: (v: (key: string) => string) => void) => {
            cb((key: string) => key);
            return () => {};
        }
    },
    locale: { subscribe: () => () => {} }
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: vi.fn() }));

let movedSidecarFailures: FileFailure[] = [];
vi.mock('#lib/services/tauri/index.js', () => ({
    destinationRevision: vi.fn(async (path: string) =>
        occupied.has(path) ? `revision:${path}` : null
    ),
    suggestFreeName: vi.fn(async () => 'photo (2).png'),
    copyFile: vi.fn(async (_source: string, target: string) => {
        if (occupied.has(target) && !trashed.includes(target)) {
            throw takenBy('photo.png');
        }
        return { path: target, revision: `copy:${target}` };
    }),
    moveFile: vi.fn(async (_source: string, target: string) => ({
        revision: `move:${target}`,
        sidecarFailures: movedSidecarFailures
    })),
    renameFile: vi.fn(async (path: string, name: string) => {
        const target = path.slice(0, path.lastIndexOf('\\') + 1) + name;
        if (occupied.has(target) && !trashed.includes(target)) {
            throw takenBy(name);
        }
        return { path: target, revision: `rename:${target}` };
    })
}));

function takenBy(name: string) {
    return {
        code: 'file.exists',
        params: { name, revision: `occupant:${name}` },
        detail: 'exists'
    };
}

/** Destination names taken before the transfer. */
const occupied = new Set(['C:\\photos\\photo.png']);
const trashed: string[] = [];
const trashedVersions: (string | undefined)[] = [];
vi.mock('#lib/services/trash.js', () => ({
    deleteToTrash: vi.fn(async (path: string, options?: { expected?: string }) => {
        trashed.push(path);
        trashedVersions.push(options?.expected);
        return { originalPath: path, startedAt: trashed.length, deletedAt: trashed.length };
    }),
    offerLeftInTrash: vi.fn((deletions: { originalPath: string }[]) => {
        offered.push(...deletions.map(({ originalPath }) => originalPath));
    })
}));

const offered: string[] = [];
let restoreFailure: Error | null = null;
vi.mock('#lib/stores/trash.svelte.js', () => ({
    trashStore: {
        restoreItem: vi.fn(async ({ originalPath }: { originalPath: string }) => {
            if (restoreFailure) throw restoreFailure;
            return `restored:${originalPath}`;
        })
    }
}));

const questions: ConflictQuestion[] = [];
let answer: ConflictAnswer = { action: 'cancel' };
vi.mock('#lib/stores/conflict.svelte.js', () => ({
    askConflict: vi.fn(async (question: ConflictQuestion) => {
        questions.push(question);
        return answer;
    })
}));

vi.mock('#lib/stores/gallery.svelte.js', () => ({
    galleryStore: { syncDirectory: vi.fn() }
}));
vi.mock('#lib/stores/settings.svelte.js', () => ({
    settingsStore: { addRecentDestination: vi.fn() }
}));

const successes: { message: string; options?: ToastOptions }[] = [];
const warnings: string[] = [];
vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: {
        success: vi.fn((message: string, options?: ToastOptions) => {
            successes.push({ message, options });
        }),
        warning: vi.fn((message: string) => {
            warnings.push(message);
        }),
        info: vi.fn(),
        error: vi.fn()
    }
}));

import {
    chooseSaveTarget,
    renameResolvingConflict,
    transferFiles,
    writeResolvingConflict,
    type SaveTarget
} from './file-transfer.svelte';

const SOURCE = 'C:\\photos\\photo.jpg';
const DESTINATION = 'C:\\photos\\photo.png';
const ORPHAN = 'C:\\photos\\photo.png.xmp';
const ASKED: SaveTarget = { path: DESTINATION, existing: { replace: 'asked' } };

function writeBesideOrphan() {
    const written: string[] = [];
    const write = vi.fn(async (target: string) => {
        if (!trashed.includes(ORPHAN)) {
            throw takenBy('photo.png.xmp');
        }
        written.push(target);
    });
    return { write, written };
}

describe('choosing a name in the save dialog', () => {
    it('allows replacing the version of the file there when the dialog closed', async () => {
        const { save } = await import('@tauri-apps/plugin-dialog');
        vi.mocked(save).mockResolvedValueOnce(DESTINATION);

        expect(await chooseSaveTarget({})).toEqual({
            path: DESTINATION,
            existing: { replace: `revision:${DESTINATION}` }
        });
    });

    it('refuses any file under a name that was free', async () => {
        const { save } = await import('@tauri-apps/plugin-dialog');
        vi.mocked(save).mockResolvedValueOnce('C:\\photos\\new.png');

        expect(await chooseSaveTarget({})).toEqual({
            path: 'C:\\photos\\new.png',
            existing: 'refuse'
        });
    });
});

describe('writing under a name from the save dialog', () => {
    beforeEach(() => {
        trashed.length = 0;
        questions.length = 0;
    });

    it('"Replace" trashes an orphaned companion and writes again', async () => {
        answer = { action: 'replace', applyToAll: false };
        const { write, written } = writeBesideOrphan();

        const saved = await writeResolvingConflict(SOURCE, ASKED, write);

        expect(questions.map((question) => [question.source, question.target])).toEqual([
            [SOURCE, ORPHAN]
        ]);
        expect(trashed).toEqual([ORPHAN]);
        expect(written).toEqual([DESTINATION]);
        expect(saved).toBe(DESTINATION);
    });

    it('replaces only the file the dialog asked about, and a new name only while it is free', async () => {
        answer = { action: 'rename', newName: 'photo (2).png', applyToAll: false };
        const write = vi.fn(async (target: string) => {
            if (target === DESTINATION) throw takenBy('photo.png');
        });

        const saved = await writeResolvingConflict(SOURCE, ASKED, write);

        expect(write.mock.calls).toEqual([
            [DESTINATION, { replace: 'asked' }],
            ['C:\\photos\\photo (2).png', 'refuse']
        ]);
        expect(saved).toBe('C:\\photos\\photo (2).png');
    });

    it('"Cancel" touches nothing', async () => {
        answer = { action: 'cancel' };
        const { write, written } = writeBesideOrphan();

        const saved = await writeResolvingConflict(SOURCE, ASKED, write);

        expect(saved).toBeNull();
        expect(trashed).toEqual([]);
        expect(written).toEqual([]);
        expect(write).toHaveBeenCalledTimes(1);
    });
});

describe('undoing a rename that replaced a file', () => {
    beforeEach(() => {
        trashed.length = 0;
        trashedVersions.length = 0;
        offered.length = 0;
        restoreFailure = null;
        answer = { action: 'replace', applyToAll: false };
    });

    it('each step acts on the versions the previous one left', async () => {
        const { renameFile } = await import('#lib/services/tauri/index.js');
        vi.mocked(renameFile).mockClear();
        const { trashStore } = await import('#lib/stores/trash.svelte.js');
        vi.mocked(trashStore.restoreItem).mockClear();

        const renamed = await renameResolvingConflict(SOURCE, 'photo.png');
        await renamed?.undo();
        await renamed?.redo();

        expect(vi.mocked(renameFile).mock.calls.slice(1)).toEqual([
            [SOURCE, 'photo.png', undefined],
            [DESTINATION, 'photo.jpg', `rename:${DESTINATION}`],
            [SOURCE, 'photo.png', `rename:${SOURCE}`]
        ]);
        expect(trashedVersions).toEqual(['occupant:photo.png', `restored:${DESTINATION}`]);
        expect(trashStore.restoreItem).toHaveBeenCalledTimes(1);
    });

    it('a step whose previous one left no version is refused', async () => {
        const { renameFile } = await import('#lib/services/tauri/index.js');
        const refused = { code: 'file.outdated' };
        const free = 'C:\\photos\\free.jpg';
        vi.mocked(renameFile).mockClear();

        vi.mocked(renameFile).mockResolvedValueOnce({ path: free, revision: null });
        const renamed = await renameResolvingConflict(SOURCE, 'free.jpg');
        await expect(renamed?.undo()).rejects.toMatchObject(refused);
        expect(renameFile).toHaveBeenCalledTimes(1);

        const again = await renameResolvingConflict(SOURCE, 'free.jpg');
        vi.mocked(renameFile).mockResolvedValueOnce({ path: SOURCE, revision: null });
        await again?.undo();
        await expect(again?.redo()).rejects.toMatchObject(refused);
        expect(renameFile).toHaveBeenCalledTimes(3);
    });

    it('a restored file without a version is not trashed again by redo', async () => {
        const { trashStore } = await import('#lib/stores/trash.svelte.js');
        const renamed = await renameResolvingConflict(SOURCE, 'photo.png');
        vi.mocked(trashStore.restoreItem).mockResolvedValueOnce(null);
        await renamed?.undo();
        trashed.length = 0;

        await expect(renamed?.redo()).rejects.toMatchObject({ code: 'file.outdated' });

        expect(trashed).toEqual([]);
    });

    it('a replaced file that does not come back is offered again', async () => {
        const renamed = await renameResolvingConflict(SOURCE, 'photo.png');
        restoreFailure = new Error('trash unavailable');

        await renamed?.undo();

        expect(offered).toEqual([DESTINATION]);
    });

    it('a write that fails after a replacement offers the file left in the trash', async () => {
        restoreFailure = new Error('trash unavailable');
        const write = vi.fn(async () => {
            if (trashed.length > 0) throw new Error('disk full');
            throw takenBy('photo.png');
        });

        await expect(writeResolvingConflict(SOURCE, ASKED, write)).rejects.toThrow('disk full');

        expect(offered).toEqual([DESTINATION]);
    });
});

describe('rolling back a copy that replaced a file', () => {
    beforeEach(() => {
        trashed.length = 0;
        trashedVersions.length = 0;
        successes.length = 0;
        warnings.length = 0;
    });

    it('trashes the copy only as the version the copy produced', async () => {
        movedSidecarFailures = [];

        await transferFiles(['D:\\camera\\new.png'], 'C:\\photos', 'copy');
        await successes[0].options?.action?.run();

        expect(trashed).toEqual(['C:\\photos\\new.png']);
        expect(trashedVersions).toEqual(['copy:C:\\photos\\new.png']);
    });

    it('moves the file back only as the version the move produced', async () => {
        movedSidecarFailures = [];
        const { moveFile } = await import('#lib/services/tauri/index.js');
        vi.mocked(moveFile).mockClear();

        await transferFiles(['D:\\camera\\new.png'], 'C:\\photos', 'move');
        await successes[0].options?.action?.run();

        expect(vi.mocked(moveFile).mock.calls).toEqual([
            ['D:\\camera\\new.png', 'C:\\photos\\new.png'],
            ['C:\\photos\\new.png', 'D:\\camera\\new.png', 'move:C:\\photos\\new.png']
        ]);
    });

    it('moves each file back as the version its own step produced under a shared name', async () => {
        answer = { action: 'replace', applyToAll: false };
        movedSidecarFailures = [];
        const { moveFile } = await import('#lib/services/tauri/index.js');
        vi.mocked(moveFile).mockClear();
        const unshared = vi.mocked(moveFile).getMockImplementation();
        const published = new Set<string>();
        vi.mocked(moveFile).mockImplementation(async (source: string, target: string) => {
            if (published.has(target) && !trashed.includes(target)) {
                throw takenBy('shared.png');
            }
            published.add(target);
            return { revision: `move:${source}`, sidecarFailures: [] };
        });

        try {
            await transferFiles(
                ['D:\\first\\shared.png', 'E:\\second\\shared.png'],
                'C:\\album',
                'move'
            );
            await successes[0].options?.action?.run();
        } finally {
            if (unshared) vi.mocked(moveFile).mockImplementation(unshared);
        }

        expect(vi.mocked(moveFile).mock.calls.slice(-2)).toEqual([
            ['C:\\album\\shared.png', 'E:\\second\\shared.png', 'move:E:\\second\\shared.png'],
            ['C:\\album\\shared.png', 'D:\\first\\shared.png', 'move:D:\\first\\shared.png']
        ]);
    });

    it('warns about a companion that was not moved aside with the copy', async () => {
        answer = { action: 'replace', applyToAll: false };
        movedSidecarFailures = [
            {
                path: 'C:\\photos\\photo.png.xmp',
                error: { code: 'file.accessDenied', params: {}, detail: '' }
            }
        ];

        await transferFiles(['D:\\camera\\photo.png'], 'C:\\photos', 'copy');
        await successes[0].options?.action?.run();

        expect(trashed).toEqual(['C:\\photos\\photo.png', 'C:\\photos\\photo (2).png']);
        expect(warnings).toEqual(['fileTransfer.sidecarLeftBehind']);
    });

    it('a copy moved aside without a version stays, while the original comes back', async () => {
        answer = { action: 'replace', applyToAll: false };
        const { moveFile } = await import('#lib/services/tauri/index.js');
        vi.mocked(moveFile).mockResolvedValueOnce({ revision: null, sidecarFailures: [] });
        const { trashStore } = await import('#lib/stores/trash.svelte.js');
        vi.mocked(trashStore.restoreItem).mockClear();

        await transferFiles(['D:\\camera\\photo.png'], 'C:\\photos', 'copy');
        await successes[0].options?.action?.run();

        expect(trashed).toEqual(['C:\\photos\\photo.png']);
        expect(trashStore.restoreItem).toHaveBeenCalledTimes(1);
    });

    it('restores the deletion of the replaced file, not a later one of its path', async () => {
        answer = { action: 'replace', applyToAll: false };
        movedSidecarFailures = [];
        const { trashStore } = await import('#lib/stores/trash.svelte.js');
        vi.mocked(trashStore.restoreItem).mockClear();

        await transferFiles(['D:\\camera\\photo.png'], 'C:\\photos', 'copy');
        await successes[0].options?.action?.run();

        expect(vi.mocked(trashStore.restoreItem).mock.calls.map(([deletion]) => deletion)).toEqual([
            { originalPath: 'C:\\photos\\photo.png', startedAt: 1, deletedAt: 1 }
        ]);
    });
});
