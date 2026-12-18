import { settingsStore } from '#lib/stores/settings.svelte.js';
import {
    appendStep,
    findAction,
    readActionSets,
    storedActionSets,
    updateStep,
    type ActionRef
} from './actionSets';
import { isReadable, mergedCommand, recordStep, type StepCommand } from './steps';

/**
 * Document operations (`documentOps`, `layerOps`) record their own steps once a command is
 * expressed as data, so menus, shortcuts, tools and dialogs record identically.
 */
let recording = $state.raw<ActionRef | null>(null);

/** Nesting depth of commands. Only the outermost is recorded; a nested one would replay twice. */
let depth = 0;
/** While above zero (playback, batches) nothing is recorded. */
let suspended = 0;

/** Last recorded step and its merge key; matched by id since the panel may have removed it. */
let lastMerge: { stepId: string; key: string } | null = null;

export const recorder = {
    get target(): ActionRef | null {
        return recording;
    },

    /** Each recording holds a reference of its own, which tells it from the next one. */
    start(target: ActionRef): void {
        recording = { ...target };
        lastMerge = null;
    },

    stop(): void {
        recording = null;
        lastMerge = null;
    }
};

function append(command: StepCommand, merge: string | null): void {
    const target = recording;
    if (!target) return;
    const sets = readActionSets(settingsStore.state.designer.actionSets);
    const action = findAction(sets, target);
    if (!action) {
        recorder.stop();
        return;
    }
    const last = action.steps.at(-1);
    if (
        merge !== null &&
        last &&
        isReadable(last) &&
        lastMerge?.stepId === last.id &&
        lastMerge.key === merge
    ) {
        settingsStore.updateDesigner({
            actionSets: storedActionSets(
                updateStep(sets, target, last.id, () => ({
                    ...last,
                    command: mergedCommand(last.command, command)
                }))
            )
        });
        return;
    }
    const step = recordStep(command);
    lastMerge = merge === null ? null : { stepId: step.id, key: merge };
    settingsStore.updateDesigner({
        actionSets: storedActionSets(appendStep(sets, target, step))
    });
}

/**
 * An equal `merge` key replaces the previous step. A command that returns `false` did not apply and
 * leaves no step.
 */
export function recorded<T>(
    command: StepCommand,
    run: () => T,
    merge?: (result: T) => string | null
): T {
    const outermost = depth === 0;
    depth += 1;
    let result: T;
    try {
        result = run();
    } finally {
        depth -= 1;
    }
    if (outermost && suspended === 0 && recording && result !== false) {
        append(command, merge?.(result) ?? null);
    }
    return result;
}

/**
 * For commands whose outcome comes later. The returned callback records the finished command, only
 * into the recording that ran when it began.
 */
export function recordOnceDone(): (command: StepCommand) => void {
    const began = recording;
    if (!began || suspended > 0) return () => {};
    return (command) => {
        if (recording === began) recorded(command, () => undefined);
    };
}

/** Runs `run` without recording any of its commands. */
export async function withoutRecording<T>(run: () => Promise<T>): Promise<T> {
    suspended += 1;
    try {
        return await run();
    } finally {
        suspended -= 1;
    }
}
