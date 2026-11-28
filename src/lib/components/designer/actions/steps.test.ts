import { describe, it, expect } from 'vitest';
import { MAX_IMAGE_SIDE } from '#lib/limits.js';
import {
    ActionsFileError,
    actionsFile,
    duplicateStep,
    moveStep,
    parseActionsFile,
    readActionSets,
    storedActionSets
} from './actionSets';
import { RECORDED_STEP_VERSION, readStep, recordStep, type StepCommand } from './steps';

function stored(command: unknown, extra: Record<string, unknown> = {}) {
    return { version: RECORDED_STEP_VERSION, id: 'step', command, ...extra };
}

describe('step parsing', () => {
    it('accepts a recorded step as is', () => {
        const command: StepCommand = {
            kind: 'imageSize',
            width: 1920,
            height: 1080,
            smooth: false
        };

        expect(readStep(recordStep(command))).toMatchObject({
            enabled: true,
            dialog: false,
            command
        });
    });

    it('a size outside the backend limits makes the step unreadable', () => {
        for (const width of [0, 1.5, MAX_IMAGE_SIDE + 1, Number.NaN, '100']) {
            const step = readStep(stored({ kind: 'imageSize', width, height: 10 }));

            expect(step.command, String(width)).toBeNull();
        }
    });

    it('a step from a newer version is stored untouched', () => {
        const raw = { version: RECORDED_STEP_VERSION + 1, id: 'x', command: { kind: 'warp' } };

        const step = readStep(raw);
        const [set] = storedActionSets([
            { id: 's', name: 'Set', actions: [{ id: 'a', name: 'Action', steps: [step] }] }
        ]);

        expect(step.command).toBeNull();
        expect(set.actions[0].steps).toEqual([raw]);
    });

    it('the dialog flag is cleared for a command that has no dialog', () => {
        const step = readStep(stored({ kind: 'selectAll' }, { dialog: true }));

        expect(step).toMatchObject({ dialog: false });
    });

    it('an adjustment goes through project normalization: old levels become per-channel', () => {
        const step = readStep(
            stored({
                kind: 'correctPixels',
                correction: {
                    kind: 'levels',
                    channel: 'rgb',
                    inputBlack: 10,
                    inputWhite: 240,
                    gamma: 1,
                    outputBlack: 0,
                    outputWhite: 255
                }
            })
        );

        expect(step.command).toMatchObject({
            kind: 'correctPixels',
            correction: { kind: 'levels', channels: { rgb: { inputBlack: 10, inputWhite: 240 } } }
        });
    });

    it('an unknown adjustment makes the step unreadable', () => {
        expect(
            readStep(stored({ kind: 'addCorrectionLayer', correction: { kind: 'warp' } })).command
        ).toBeNull();
    });

    it('export quality is clamped to 1-100', () => {
        const step = readStep(
            stored({ kind: 'export', format: 'jpg', quality: 400, lossless: false, scale: 50 })
        );

        expect(step.command).toEqual({
            kind: 'export',
            format: 'jpg',
            quality: 100,
            lossless: false,
            scale: 50
        });
    });
});

describe('action sets', () => {
    const settings = [
        {
            id: 'set',
            name: 'Retouch',
            actions: [
                {
                    id: 'action',
                    name: 'Shrink',
                    steps: [
                        recordStep({ kind: 'selectAll' }),
                        recordStep({ kind: 'flip', axis: 'horizontal' }),
                        recordStep({ kind: 'flatten' })
                    ]
                },
                { id: 'action', name: 'Duplicate', steps: [] },
                { id: 'nameless', name: ' ', steps: [] }
            ]
        },
        { id: 'set', name: 'Duplicate', actions: [] }
    ];
    const ref = { setId: 'set', actionId: 'action' };
    const kinds = (sets: ReturnType<typeof readActionSets>) =>
        sets[0].actions[0].steps.map((step) => step.command?.kind);

    it('drops duplicate identifiers and unnamed entries', () => {
        const sets = readActionSets(settings);

        expect(sets.map((set) => set.name)).toEqual(['Retouch']);
        expect(sets[0].actions.map((action) => action.name)).toEqual(['Shrink']);
    });

    it('moving a step does not go past the edge of the list', () => {
        const sets = readActionSets(settings);
        const last = sets[0].actions[0].steps[2].id;

        expect(kinds(moveStep(sets, ref, last, -1))).toEqual(['selectAll', 'flatten', 'flip']);
        expect(kinds(moveStep(sets, ref, last, 5))).toEqual(['selectAll', 'flip', 'flatten']);
    });

    it('a step copy is placed after it with its own identifier', () => {
        const sets = readActionSets(settings);
        const first = sets[0].actions[0].steps[0].id;

        const steps = duplicateStep(sets, ref, first)[0].actions[0].steps;

        expect(steps.map((step) => step.command?.kind)).toEqual([
            'selectAll',
            'selectAll',
            'flip',
            'flatten'
        ]);
        expect(new Set(steps.map((step) => step.id)).size).toBe(4);
    });
});

describe('set file', () => {
    it('a set from a file gets new identifiers and the same steps', () => {
        const [set] = readActionSets([
            {
                id: 'set',
                name: 'Retouch',
                actions: [{ id: 'a', name: 'Flip', steps: [recordStep({ kind: 'flatten' })] }]
            }
        ]);

        const loaded = parseActionsFile(JSON.parse(JSON.stringify(actionsFile(set))));

        expect(loaded.id).not.toBe(set.id);
        expect(loaded.actions[0].id).not.toBe('a');
        expect(loaded.actions[0].steps.map((step) => step.command)).toEqual([{ kind: 'flatten' }]);
    });

    it('a foreign file and a file that is too new are rejected with a reason', () => {
        const reasons = [
            { format: 'rinva-project', version: 1, set: {} },
            { format: 'rinva-actions', version: 99, set: {} },
            { format: 'rinva-actions', version: 1, set: { id: 'x' } }
        ].map((value) => {
            try {
                parseActionsFile(value);
                return null;
            } catch (error) {
                return error instanceof ActionsFileError ? error.reason : error;
            }
        });

        expect(reasons).toEqual(['notActions', 'tooNew', 'empty']);
    });
});
