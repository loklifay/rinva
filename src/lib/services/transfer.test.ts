import { describe, it, expect, vi } from 'vitest';
import { runTransfer, type TransferDeps } from './transfer';
import { withFileName } from '#lib/paths.js';
import type { ConflictAnswer, ConflictQuestion } from '#lib/stores/conflict.svelte.js';

vi.mock('#lib/i18n/index.js', () => ({
    t: { subscribe: () => () => {} },
    locale: { subscribe: () => () => {} }
}));

const EXISTS = { code: 'file.exists', params: { revision: 'occupant' }, detail: 'exists' };

function takenBy(path: string) {
    const name = path.slice(path.lastIndexOf('\\') + 1);
    return { ...EXISTS, params: { ...EXISTS.params, name } };
}

function fakeDisk(occupied: string[], answers: ConflictAnswer[]) {
    const files = new Set(occupied);
    const trashed: string[] = [];
    const restored: string[] = [];
    const questions: ConflictQuestion[] = [];

    const deps: TransferDeps = {
        operation: 'copy',
        perform: async (_source, target) => {
            if (files.has(target)) throw EXISTS;
            files.add(target);
            return target;
        },
        suggestName: async (target) => {
            const name = target.slice(target.lastIndexOf('\\') + 1);
            const dot = name.lastIndexOf('.');
            for (let n = 2; ; n++) {
                const candidate = `${name.slice(0, dot)} (${n})${name.slice(dot)}`;
                if (!files.has(withFileName(target, candidate))) return candidate;
            }
        },
        trash: async (target) => {
            files.delete(target);
            trashed.push(target);
        },
        restore: async (target) => {
            files.add(target);
            restored.push(target);
        },
        ask: async (question) => {
            questions.push(question);
            const answer = answers.shift();
            if (!answer) throw new Error('more questions than answers');
            return answer;
        }
    };

    return { files, trashed, restored, questions, deps };
}

const steps = ['a.jpg', 'b.jpg', 'c.jpg'].map((name) => ({
    source: `C:\\src\\${name}`,
    target: `D:\\dst\\${name}`
}));

describe('a batch with taken names', () => {
    it('free names pass without questions', async () => {
        const disk = fakeDisk([], []);

        const outcome = await runTransfer(steps, disk.deps);

        expect(outcome.done.map((item) => item.target)).toEqual([
            'D:\\dst\\a.jpg',
            'D:\\dst\\b.jpg',
            'D:\\dst\\c.jpg'
        ]);
        expect(disk.questions).toEqual([]);
    });

    it('"Replace" trashes the occupied file and puts the new one in its place', async () => {
        const disk = fakeDisk(['D:\\dst\\b.jpg'], [{ action: 'replace', applyToAll: false }]);

        const outcome = await runTransfer(steps, disk.deps);

        expect(disk.trashed).toEqual(['D:\\dst\\b.jpg']);
        expect(outcome.done.find((item) => item.replaced.length > 0)).toEqual({
            source: 'C:\\src\\b.jpg',
            target: 'D:\\dst\\b.jpg',
            replaced: ['D:\\dst\\b.jpg']
        });
        expect(disk.questions[0].suggestedName).toBe('b (2).jpg');
        expect(disk.questions[0].batch).toBe(true);
    });

    it('"Rename" puts the file under the entered name', async () => {
        const disk = fakeDisk(
            ['D:\\dst\\a.jpg'],
            [{ action: 'rename', newName: 'a-copy.jpg', applyToAll: false }]
        );

        const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

        expect(outcome.done[0].target).toBe('D:\\dst\\a-copy.jpg');
        expect(disk.files.has('D:\\dst\\a.jpg')).toBe(true);
        expect(disk.questions[0].batch).toBe(false);
    });

    it('"Rename all" stops asking', async () => {
        const disk = fakeDisk(
            ['D:\\dst\\a.jpg', 'D:\\dst\\c.jpg'],
            [{ action: 'rename', newName: 'mine.jpg', applyToAll: true }]
        );

        const outcome = await runTransfer(steps, disk.deps);

        expect(disk.questions).toHaveLength(1);
        expect(outcome.done.map((item) => item.target)).toEqual([
            'D:\\dst\\mine.jpg',
            'D:\\dst\\b.jpg',
            'D:\\dst\\c (2).jpg'
        ]);
    });

    it('"Skip all" leaves the occupied files untouched', async () => {
        const disk = fakeDisk(
            ['D:\\dst\\a.jpg', 'D:\\dst\\c.jpg'],
            [{ action: 'skip', applyToAll: true }]
        );

        const outcome = await runTransfer(steps, disk.deps);

        expect(outcome.skipped).toBe(2);
        expect(outcome.done.map((item) => item.target)).toEqual(['D:\\dst\\b.jpg']);
        expect(disk.trashed).toEqual([]);
    });

    it('"Cancel" aborts the rest of the batch', async () => {
        const disk = fakeDisk(['D:\\dst\\a.jpg'], [{ action: 'cancel' }]);

        const outcome = await runTransfer(steps, disk.deps);

        expect(outcome.cancelled).toBe(true);
        expect(outcome.done).toEqual([]);
        expect(disk.files.has('D:\\dst\\b.jpg')).toBe(false);
    });

    it('an outside stop aborts the batch before the next step', async () => {
        const disk = fakeDisk([], []);
        let stop = false;
        const perform = disk.deps.perform;
        disk.deps.perform = async (source, target) => {
            stop = true;
            return await perform(source, target);
        };
        disk.deps.stopped = () => stop;

        const outcome = await runTransfer(steps, disk.deps);

        expect(outcome.cancelled).toBe(true);
        expect(outcome.done.map((item) => item.target)).toEqual(['D:\\dst\\a.jpg']);
        expect(outcome.failed).toEqual([]);
    });

    it('a stop while the occupied file goes to the trash restores it and does not retry', async () => {
        const disk = fakeDisk(['D:\\dst\\a.jpg'], [{ action: 'replace', applyToAll: false }]);
        let stop = false;
        const trash = disk.deps.trash;
        disk.deps.trash = async (target, expected) => {
            stop = true;
            await trash(target, expected);
        };
        disk.deps.stopped = () => stop;

        const outcome = await runTransfer(steps, disk.deps);

        expect(outcome.cancelled).toBe(true);
        expect(outcome.done).toEqual([]);
        expect(disk.restored).toEqual(['D:\\dst\\a.jpg']);
        expect(outcome.failed).toEqual([]);
    });

    it('a cancelled operation aborts the batch rather than counting as a failure', async () => {
        const disk = fakeDisk([], []);
        disk.deps.perform = async () => {
            throw { code: 'cancelled', params: {}, detail: 'cancelled' };
        };

        const outcome = await runTransfer(steps, disk.deps);

        expect(outcome.cancelled).toBe(true);
        expect(outcome.failed).toEqual([]);
    });

    it('a name taken again after a replacement is a failure, not a new question', async () => {
        const disk = fakeDisk(['D:\\dst\\a.jpg'], [{ action: 'replace', applyToAll: false }]);
        disk.deps.trash = async (target) => {
            disk.trashed.push(target);
        };

        const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

        expect(outcome.failed).toHaveLength(1);
        expect(disk.trashed).toEqual(['D:\\dst\\a.jpg']);
        expect(disk.questions).toHaveLength(1);
    });
});

describe('a replacement covers only the file the user was asked about', () => {
    const OUTDATED = { code: 'file.outdated', params: { name: 'a.jpg' }, detail: 'outdated' };

    /** The occupant changes to the next version each time it is about to be trashed. */
    function changingOccupant(disk: ReturnType<typeof fakeDisk>, versions: string[]) {
        const asked: (string | undefined)[] = [];
        disk.deps.perform = async (_source, target) => {
            if (!disk.files.has(target)) return target;
            throw { ...EXISTS, params: { name: 'a.jpg', revision: versions[0] } };
        };
        const trash = disk.deps.trash;
        disk.deps.trash = async (target, expected) => {
            asked.push(expected);
            if (versions.length > 1) versions.shift();
            if (expected !== versions[0]) throw OUTDATED;
            await trash(target, expected);
        };
        return asked;
    }

    it('a file changed after the question is asked about again, even after "all"', async () => {
        const disk = fakeDisk(
            ['D:\\dst\\a.jpg'],
            [
                { action: 'replace', applyToAll: true },
                { action: 'replace', applyToAll: false }
            ]
        );
        const asked = changingOccupant(disk, ['first', 'second']);

        const outcome = await runTransfer(steps, disk.deps);

        expect(disk.questions).toHaveLength(2);
        expect(asked).toEqual(['first', 'second']);
        expect(outcome.done[0].replaced).toEqual(['D:\\dst\\a.jpg']);
    });

    describe('an occupant whose version is unknown', () => {
        const UNPINNED = { ...EXISTS, params: { name: 'a.jpg' } };

        function failing(disk: ReturnType<typeof fakeDisk>, failures: unknown[]) {
            const perform = vi.fn(async (_source: string, target: string) => {
                if (failures.length > 0) throw failures.shift();
                return target;
            });
            disk.deps.perform = perform;
            return perform;
        }

        it('is not trashed: the operation is repeated and may find the name free', async () => {
            const disk = fakeDisk([], [{ action: 'replace', applyToAll: false }]);
            failing(disk, [UNPINNED]);

            const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

            expect(disk.trashed).toEqual([]);
            expect(outcome.done).toHaveLength(1);
        });

        it('fails the step when it is unknown again', async () => {
            const disk = fakeDisk([], [{ action: 'replace', applyToAll: true }]);
            const perform = failing(disk, [UNPINNED, UNPINNED]);

            const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

            expect(perform).toHaveBeenCalledTimes(2);
            expect(disk.trashed).toEqual([]);
            expect(outcome.failed.map(({ error }) => error)).toEqual([UNPINNED]);
        });

        it('is asked about again once its version is known, even after "all"', async () => {
            const disk = fakeDisk(
                [],
                [
                    { action: 'replace', applyToAll: true },
                    { action: 'replace', applyToAll: false }
                ]
            );
            failing(disk, [UNPINNED, EXISTS]);

            const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

            expect(disk.questions).toHaveLength(2);
            expect(outcome.done[0].replaced).toEqual(['D:\\dst\\a.jpg']);
        });
    });

    it('a folder is never sent to the trash, not even by "Replace" for all', async () => {
        const disk = fakeDisk(
            ['D:\\dst\\a.jpg', 'D:\\dst\\b.jpg'],
            [
                { action: 'replace', applyToAll: true },
                { action: 'skip', applyToAll: false }
            ]
        );
        const perform = disk.deps.perform;
        disk.deps.perform = async (source, target) => {
            if (target === 'D:\\dst\\b.jpg') throw { ...EXISTS, params: { folder: 'true' } };
            return await perform(source, target);
        };

        await runTransfer(steps.slice(0, 2), disk.deps);

        expect(disk.questions.map(({ folder }) => folder)).toEqual([undefined, true]);
        expect(disk.trashed).toEqual(['D:\\dst\\a.jpg']);
    });
});

describe('a replacement after which the step did not complete', () => {
    it('a failed operation restores the replaced file', async () => {
        const disk = fakeDisk(['D:\\dst\\a.jpg'], [{ action: 'replace', applyToAll: false }]);
        const perform = disk.deps.perform;
        disk.deps.perform = async (source, target) => {
            if (disk.trashed.length > 0) throw new Error('disk full');
            return await perform(source, target);
        };

        const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

        expect(disk.restored).toEqual(['D:\\dst\\a.jpg']);
        expect(outcome.failed).toEqual([
            { source: 'C:\\src\\a.jpg', error: new Error('disk full'), stranded: [] }
        ]);
    });

    it('a file that could not be restored is named in the failure', async () => {
        const disk = fakeDisk(['D:\\dst\\a.jpg'], [{ action: 'replace', applyToAll: false }]);
        disk.deps.perform = async () => {
            if (disk.trashed.length > 0) throw new Error('disk full');
            throw EXISTS;
        };
        disk.deps.restore = async () => {
            throw new Error('trash unavailable');
        };

        const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

        expect(outcome.failed[0].stranded).toEqual(['D:\\dst\\a.jpg']);
    });

    it.each([[{ action: 'skip', applyToAll: false }], [{ action: 'cancel' }]] satisfies [
        ConflictAnswer
    ][])('"%o" on a companion restores the replaced image', async (second) => {
        const disk = fakeDisk(
            ['D:\\dst\\a.jpg', 'D:\\dst\\a.jpg.xmp'],
            [{ action: 'replace', applyToAll: false }, second]
        );
        disk.deps.perform = async (_source, target) => {
            for (const path of [target, `${target}.xmp`]) {
                if (disk.files.has(path)) throw takenBy(path);
            }
            disk.files.add(target);
            return target;
        };

        const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

        expect(disk.restored).toEqual(['D:\\dst\\a.jpg']);
        expect(outcome.done).toEqual([]);
        expect(outcome.failed).toEqual([]);
    });
});

describe('a taken companion name', () => {
    function withSidecars(disk: ReturnType<typeof fakeDisk>) {
        disk.deps.perform = async (_source, target) => {
            for (const path of [target, `${target}.xmp`]) {
                if (disk.files.has(path)) throw takenBy(path);
            }
            disk.files.add(target);
            return target;
        };
        return disk;
    }

    it('the question and "Replace" concern the companion, not the free image', async () => {
        const disk = withSidecars(
            fakeDisk(['D:\\dst\\a.jpg.xmp'], [{ action: 'replace', applyToAll: false }])
        );

        const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

        expect(disk.questions[0].target).toBe('D:\\dst\\a.jpg.xmp');
        expect(disk.questions[0].suggestedName).toBe('a (2).jpg');
        expect(disk.trashed).toEqual(['D:\\dst\\a.jpg.xmp']);
        expect(outcome.done).toEqual([
            { source: 'C:\\src\\a.jpg', target: 'D:\\dst\\a.jpg', replaced: ['D:\\dst\\a.jpg.xmp'] }
        ]);
    });

    it('after the image is replaced, an occupied companion is a new question', async () => {
        const disk = withSidecars(
            fakeDisk(
                ['D:\\dst\\a.jpg', 'D:\\dst\\a.jpg.xmp'],
                [
                    { action: 'replace', applyToAll: false },
                    { action: 'replace', applyToAll: false }
                ]
            )
        );

        const outcome = await runTransfer(steps.slice(0, 1), disk.deps);

        expect(disk.questions.map((question) => question.target)).toEqual([
            'D:\\dst\\a.jpg',
            'D:\\dst\\a.jpg.xmp'
        ]);
        expect(outcome.done[0].replaced).toEqual(['D:\\dst\\a.jpg', 'D:\\dst\\a.jpg.xmp']);
    });
});

describe('a base-name sidecar that would be shared', () => {
    function withBaseNameSidecars(disk: ReturnType<typeof fakeDisk>) {
        disk.deps.perform = async (_source, target) => {
            if (disk.files.has(target)) throw EXISTS;
            const stem = target.slice(0, target.lastIndexOf('.'));
            const neighbor = [...disk.files].find((path) => path.startsWith(`${stem}.`));
            if (neighbor) {
                throw {
                    code: 'file.sidecarShared',
                    params: {
                        name: neighbor.slice(neighbor.lastIndexOf('\\') + 1),
                        sidecar: `${stem.slice(stem.lastIndexOf('\\') + 1)}.xmp`
                    },
                    detail: 'shared'
                };
            }
            disk.files.add(target);
            return target;
        };
        return disk;
    }

    const raw = { source: 'C:\\src\\IMG.nef', target: 'D:\\dst\\IMG.nef' };

    it('the question names the neighbor image, and "Rename" moves the file aside', async () => {
        const disk = withBaseNameSidecars(
            fakeDisk(
                ['D:\\dst\\IMG.jpg'],
                [{ action: 'rename', newName: 'IMG-raw.nef', applyToAll: false }]
            )
        );

        const outcome = await runTransfer([raw], disk.deps);

        expect(disk.questions[0].target).toBe('D:\\dst\\IMG.jpg');
        expect(disk.questions[0].sharedSidecar).toBe('IMG.xmp');
        expect(disk.trashed).toEqual([]);
        expect(outcome.done[0].target).toBe('D:\\dst\\IMG-raw.nef');
    });

    it('a standing "Replace" is not applied: the question is asked and nothing is trashed', async () => {
        const disk = withBaseNameSidecars(
            fakeDisk(
                ['D:\\dst\\a.jpg', 'D:\\dst\\IMG.jpg'],
                [
                    { action: 'replace', applyToAll: true },
                    { action: 'skip', applyToAll: false }
                ]
            )
        );

        const outcome = await runTransfer([steps[0], raw], disk.deps);

        expect(disk.questions.map((question) => question.sharedSidecar)).toEqual([
            undefined,
            'IMG.xmp'
        ]);
        expect(disk.trashed).toEqual(['D:\\dst\\a.jpg']);
        expect(disk.files.has('D:\\dst\\IMG.jpg')).toBe(true);
        expect(outcome.skipped).toBe(1);
    });

    it('a "Replace" answer fails the step instead of trashing the neighbor', async () => {
        const disk = withBaseNameSidecars(
            fakeDisk(['D:\\dst\\IMG.jpg'], [{ action: 'replace', applyToAll: false }])
        );

        const outcome = await runTransfer([raw], disk.deps);

        expect(disk.trashed).toEqual([]);
        expect(outcome.failed).toEqual([
            {
                source: raw.source,
                error: expect.objectContaining({ code: 'file.sidecarShared' }),
                stranded: []
            }
        ]);
    });
});

describe('parallel steps', () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
        source: `C:\\src\\${name}.jpg`,
        target: `D:\\dst\\${name}.jpg`
    }));

    it('no more than the given number of steps run at once, and all of them complete', async () => {
        const disk = fakeDisk([], []);
        const perform = disk.deps.perform;
        let running = 0;
        let peak = 0;
        disk.deps.perform = async (source, target) => {
            running += 1;
            peak = Math.max(peak, running);
            await new Promise((resolve) => setTimeout(resolve, 0));
            running -= 1;
            return await perform(source, target);
        };
        const progress: number[] = [];
        disk.deps.onProgress = (done) => progress.push(done);

        const outcome = await runTransfer(many, { ...disk.deps, concurrency: 2 });

        expect(peak).toBe(2);
        expect(outcome.done).toHaveLength(5);
        expect(progress).toEqual([1, 2, 3, 4, 5]);
    });

    it('questions are asked one at a time, and an "all" answer applies to those waiting', async () => {
        const disk = fakeDisk(
            ['D:\\dst\\a.jpg', 'D:\\dst\\b.jpg', 'D:\\dst\\c.jpg'],
            [{ action: 'skip', applyToAll: true }]
        );
        const ask = disk.deps.ask;
        let asking = 0;
        disk.deps.ask = async (question) => {
            asking += 1;
            expect(asking).toBe(1);
            await new Promise((resolve) => setTimeout(resolve, 0));
            asking -= 1;
            return await ask(question);
        };

        const outcome = await runTransfer(many, { ...disk.deps, concurrency: 3 });

        expect(disk.questions).toHaveLength(1);
        expect(outcome.skipped).toBe(3);
        expect(outcome.done.map((item) => item.target).sort()).toEqual([
            'D:\\dst\\d.jpg',
            'D:\\dst\\e.jpg'
        ]);
    });

    it('"Cancel" during another step\'s replacement restores the file and does not retry', async () => {
        const disk = fakeDisk(
            ['D:\\dst\\a.jpg', 'D:\\dst\\b.jpg'],
            [{ action: 'replace', applyToAll: false }, { action: 'cancel' }]
        );
        const trash = disk.deps.trash;
        disk.deps.trash = async (target, expected) => {
            await trash(target, expected);
            await vi.waitFor(() => expect(disk.questions).toHaveLength(2));
            await new Promise((resolve) => setTimeout(resolve, 0));
        };

        const outcome = await runTransfer(many.slice(0, 2), { ...disk.deps, concurrency: 2 });

        expect(outcome.cancelled).toBe(true);
        expect(outcome.done).toEqual([]);
        expect(disk.restored).toEqual(['D:\\dst\\a.jpg']);
    });

    it('"Cancel" asks no pending questions and starts no new steps', async () => {
        const disk = fakeDisk(
            ['D:\\dst\\a.jpg', 'D:\\dst\\b.jpg', 'D:\\dst\\c.jpg'],
            [{ action: 'cancel' }]
        );

        const outcome = await runTransfer(many, { ...disk.deps, concurrency: 2 });

        expect(outcome.cancelled).toBe(true);
        expect(disk.questions).toHaveLength(1);
        expect(outcome.done).toEqual([]);
        expect(disk.files.has('D:\\dst\\d.jpg')).toBe(false);
    });
});
