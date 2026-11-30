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

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn() }));

let movedSidecarFailures: FileFailure[] = [];
vi.mock('#lib/services/tauri/index.js', () => ({
    suggestFreeName: vi.fn(async () => 'photo (2).png'),
    copyFile: vi.fn(async (_source: string, target: string) => {
        if (occupied.has(target) && !trashed.includes(target)) {
            throw { code: 'file.exists', params: { name: 'photo.png' }, detail: 'exists' };
        }
        return { path: target, revision: `copy:${target}` };
    }),
    moveFile: vi.fn(async (_source: string, target: string) => ({
        revision: `move:${target}`,
        sidecarFailures: movedSidecarFailures
    }))
}));

/** Destination names taken before the transfer. */
const occupied = new Set(['C:\\photos\\photo.png']);
const trashed: string[] = [];
const trashedVersions: (string | undefined)[] = [];
vi.mock('#lib/services/trash.js', () => ({
    deleteToTrash: vi.fn(async (path: string, options?: { expected?: string }) => {
        trashed.push(path);
        trashedVersions.push(options?.expected);
        return { originalPath: path, startedAt: trashed.length, deletedAt: trashed.length };
    })
}));

vi.mock('#lib/stores/trash.svelte.js', () => ({
    trashStore: { restoreItem: vi.fn() }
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

import { transferFiles, writeResolvingConflict } from './file-transfer.svelte';

const SOURCE = 'C:\\photos\\photo.jpg';
const DESTINATION = 'C:\\photos\\photo.png';
const ORPHAN = 'C:\\photos\\photo.png.xmp';

function writeBesideOrphan() {
    const written: string[] = [];
    const write = vi.fn(async (target: string) => {
        if (!trashed.includes(ORPHAN)) {
            throw { code: 'file.exists', params: { name: 'photo.png.xmp' }, detail: 'exists' };
        }
        written.push(target);
    });
    return { write, written };
}

describe('writing under a name from the save dialog', () => {
    beforeEach(() => {
        trashed.length = 0;
        questions.length = 0;
    });

    it('"Replace" trashes an orphaned companion and writes again', async () => {
        answer = { action: 'replace', applyToAll: false };
        const { write, written } = writeBesideOrphan();

        const saved = await writeResolvingConflict(SOURCE, DESTINATION, write);

        expect(questions.map((question) => [question.source, question.target])).toEqual([
            [SOURCE, ORPHAN]
        ]);
        expect(trashed).toEqual([ORPHAN]);
        expect(written).toEqual([DESTINATION]);
        expect(saved).toBe(DESTINATION);
    });

    it('"Cancel" touches nothing', async () => {
        answer = { action: 'cancel' };
        const { write, written } = writeBesideOrphan();

        const saved = await writeResolvingConflict(SOURCE, DESTINATION, write);

        expect(saved).toBeNull();
        expect(trashed).toEqual([]);
        expect(written).toEqual([]);
        expect(write).toHaveBeenCalledTimes(1);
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
