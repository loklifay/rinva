import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('#lib/services/diagnostics.js', () => ({ logError: vi.fn() }));

import { historyStore } from './history.svelte';

function step(type: 'delete' | 'rename') {
    return { type, undo: vi.fn(async () => {}), redo: vi.fn(async () => {}) };
}

/** Step action that the test resolves manually. */
function pending() {
    let resolve!: () => void;
    const promise = new Promise<void>((onResolve) => {
        resolve = onResolve;
    });
    return { promise, resolve };
}

describe('historyStore.undo', () => {
    beforeEach(() => {
        historyStore.clear();
    });

    it('starts the next step only after the previous one has finished', async () => {
        const rename = step('rename');
        const remove = step('delete');
        const restore = pending();
        remove.undo.mockReturnValueOnce(restore.promise);
        historyStore.push(rename);
        historyStore.push(remove);

        const first = historyStore.undo();
        const second = historyStore.undo();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(remove.undo).toHaveBeenCalledTimes(1);
        expect(rename.undo).not.toHaveBeenCalled();

        restore.resolve();
        expect(await first).toBe(true);
        expect(await second).toBe(true);
        expect(rename.undo).toHaveBeenCalledTimes(1);
    });
});

describe('historyStore.undoEntry', () => {
    beforeEach(() => {
        historyStore.clear();
    });

    it('takes the entry out of the stack, so Ctrl+Z reaches the step below it', async () => {
        const rename = step('rename');
        const remove = step('delete');
        historyStore.push(rename);
        const removeId = historyStore.push(remove);

        expect(await historyStore.undoEntry(removeId)).toBe(true);
        expect(await historyStore.undo()).toBe(true);

        expect(remove.undo).toHaveBeenCalledTimes(1);
        expect(rename.undo).toHaveBeenCalledTimes(1);
        expect(historyStore.canUndo).toBe(false);
    });

    it('does nothing for an entry Ctrl+Z has already undone', async () => {
        const remove = step('delete');
        const removeId = historyStore.push(remove);
        await historyStore.undo();

        expect(await historyStore.undoEntry(removeId)).toBe(false);
        expect(remove.undo).toHaveBeenCalledTimes(1);
    });

    it('puts a failed entry back where it was', async () => {
        const remove = step('delete');
        remove.undo.mockRejectedValueOnce(new Error('File not found in trash'));
        const removeId = historyStore.push(remove);
        const rename = step('rename');
        historyStore.push(rename);

        expect(await historyStore.undoEntry(removeId)).toBe(false);
        await historyStore.undo();
        await historyStore.undo();

        expect(rename.undo).toHaveBeenCalledTimes(1);
        expect(remove.undo).toHaveBeenCalledTimes(2);
        expect(historyStore.canRedo).toBe(true);
    });
});
