import type { DesignerActionSet } from '#lib/types/settings.js';
import { newStepId, readStep, storedStep, type ActionStep } from './steps';

export interface Action {
    id: string;
    name: string;
    steps: ActionStep[];
}

export interface ActionSet {
    id: string;
    name: string;
    actions: Action[];
}

/** Address of an action inside a set, used for recording and playback. */
export interface ActionRef {
    setId: string;
    actionId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function name(value: unknown): string | null {
    return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function readAction(value: unknown, seen: Set<string>): Action | null {
    if (!isRecord(value)) return null;
    const actionName = name(value.name);
    if (actionName === null) return null;
    const id = typeof value.id === 'string' && value.id && !seen.has(value.id) ? value.id : null;
    if (id === null) return null;
    seen.add(id);
    const steps = Array.isArray(value.steps) ? value.steps.map(readStep) : [];
    return { id, name: actionName, steps: uniqueStepIds(steps) };
}

/** Duplicate step ids are regenerated so toggling one row does not toggle both. */
function uniqueStepIds(steps: ActionStep[]): ActionStep[] {
    const seen = new Set<string>();
    return steps.map((step) => {
        if (!seen.has(step.id)) {
            seen.add(step.id);
            return step;
        }
        const id = newStepId();
        seen.add(id);
        return { ...step, id };
    });
}

/**
 * Action sets from settings. Sets and actions with no name or a duplicate id are dropped;
 * steps are parsed by [`readStep`] and an unreadable step keeps its place.
 */
export function readActionSets(stored: readonly unknown[] | undefined): ActionSet[] {
    const setIds = new Set<string>();
    const actionIds = new Set<string>();
    const sets: ActionSet[] = [];
    for (const item of stored ?? []) {
        if (!isRecord(item)) continue;
        const setName = name(item.name);
        const id = typeof item.id === 'string' && item.id && !setIds.has(item.id) ? item.id : null;
        if (setName === null || id === null) continue;
        setIds.add(id);
        const actions = (Array.isArray(item.actions) ? item.actions : [])
            .map((action) => readAction(action, actionIds))
            .filter((action) => action !== null);
        sets.push({ id, name: setName, actions });
    }
    return sets;
}

/** Sets in settings form. The JSON round trip strips reactive proxies from step payloads. */
export function storedActionSets(sets: readonly ActionSet[]): DesignerActionSet[] {
    return JSON.parse(
        JSON.stringify(
            sets.map((set) => ({
                ...set,
                actions: set.actions.map((action) => ({
                    ...action,
                    steps: action.steps.map(storedStep)
                }))
            }))
        )
    ) as DesignerActionSet[];
}

export function findAction(sets: readonly ActionSet[], ref: ActionRef): Action | null {
    return (
        sets
            .find((set) => set.id === ref.setId)
            ?.actions.find((action) => action.id === ref.actionId) ?? null
    );
}

function mapSet(
    sets: readonly ActionSet[],
    setId: string,
    update: (set: ActionSet) => ActionSet
): ActionSet[] {
    return sets.map((set) => (set.id === setId ? update(set) : set));
}

function mapAction(
    sets: readonly ActionSet[],
    ref: ActionRef,
    update: (action: Action) => Action
): ActionSet[] {
    return mapSet(sets, ref.setId, (set) => ({
        ...set,
        actions: set.actions.map((action) => (action.id === ref.actionId ? update(action) : action))
    }));
}

function mapSteps(
    sets: readonly ActionSet[],
    ref: ActionRef,
    update: (steps: ActionStep[]) => ActionStep[]
): ActionSet[] {
    return mapAction(sets, ref, (action) => ({ ...action, steps: update(action.steps) }));
}

export function addSet(sets: readonly ActionSet[], setName: string): ActionSet[] {
    return [...sets, { id: crypto.randomUUID(), name: setName, actions: [] }];
}

export function addAction(
    sets: readonly ActionSet[],
    setId: string,
    actionName: string
): { sets: ActionSet[]; ref: ActionRef } {
    const actionId = crypto.randomUUID();
    return {
        sets: mapSet(sets, setId, (set) => ({
            ...set,
            actions: [...set.actions, { id: actionId, name: actionName, steps: [] }]
        })),
        ref: { setId, actionId }
    };
}

/** An empty name is ignored. */
export function renameSet(sets: readonly ActionSet[], setId: string, next: string): ActionSet[] {
    const trimmed = next.trim();
    if (!trimmed) return [...sets];
    return mapSet(sets, setId, (set) => ({ ...set, name: trimmed }));
}

export function renameAction(
    sets: readonly ActionSet[],
    ref: ActionRef,
    next: string
): ActionSet[] {
    const trimmed = next.trim();
    if (!trimmed) return [...sets];
    return mapAction(sets, ref, (action) => ({ ...action, name: trimmed }));
}

export function removeSet(sets: readonly ActionSet[], setId: string): ActionSet[] {
    return sets.filter((set) => set.id !== setId);
}

export function removeAction(sets: readonly ActionSet[], ref: ActionRef): ActionSet[] {
    return mapSet(sets, ref.setId, (set) => ({
        ...set,
        actions: set.actions.filter((action) => action.id !== ref.actionId)
    }));
}

export function appendStep(
    sets: readonly ActionSet[],
    ref: ActionRef,
    step: ActionStep
): ActionSet[] {
    return mapSteps(sets, ref, (steps) => [...steps, step]);
}

export function updateStep(
    sets: readonly ActionSet[],
    ref: ActionRef,
    stepId: string,
    update: (step: ActionStep) => ActionStep
): ActionSet[] {
    return mapSteps(sets, ref, (steps) =>
        steps.map((step) => (step.id === stepId ? update(step) : step))
    );
}

export function removeStep(
    sets: readonly ActionSet[],
    ref: ActionRef,
    stepId: string
): ActionSet[] {
    return mapSteps(sets, ref, (steps) => steps.filter((step) => step.id !== stepId));
}

/** The copy is inserted right after the original, with a new id. */
export function duplicateStep(
    sets: readonly ActionSet[],
    ref: ActionRef,
    stepId: string
): ActionSet[] {
    return mapSteps(sets, ref, (steps) =>
        steps.flatMap((step) =>
            step.id === stepId
                ? [step, { ...structuredCopy(step), id: newStepId() } as ActionStep]
                : [step]
        )
    );
}

/** Moves a step by `delta` places, clamped to the list bounds. */
export function moveStep(
    sets: readonly ActionSet[],
    ref: ActionRef,
    stepId: string,
    delta: number
): ActionSet[] {
    return mapSteps(sets, ref, (steps) => {
        const from = steps.findIndex((step) => step.id === stepId);
        if (from < 0) return steps;
        const to = Math.max(0, Math.min(steps.length - 1, from + delta));
        if (to === from) return steps;
        const next = [...steps];
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        return next;
    });
}

function structuredCopy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

/** Format tag that distinguishes an actions file from arbitrary JSON. */
export const ACTIONS_FILE_FORMAT = 'rinva-actions';
export const ACTIONS_FILE_VERSION = 1;
export const ACTIONS_FILE_EXTENSION = 'rinva-actions';

export class ActionsFileError extends Error {
    reason: 'notActions' | 'tooNew' | 'empty';

    constructor(reason: 'notActions' | 'tooNew' | 'empty') {
        super(`Actions file rejected: ${reason}`);
        this.name = 'ActionsFileError';
        this.reason = reason;
    }
}

/** Contents of a `.rinva-actions` file holding one set. */
export function actionsFile(set: ActionSet): unknown {
    const [stored] = storedActionSets([set]);
    return { format: ACTIONS_FILE_FORMAT, version: ACTIONS_FILE_VERSION, set: stored };
}

/** Set from a file. All ids are regenerated so a set imported twice does not collide. */
export function parseActionsFile(value: unknown): ActionSet {
    if (!isRecord(value) || value.format !== ACTIONS_FILE_FORMAT) {
        throw new ActionsFileError('notActions');
    }
    if (typeof value.version !== 'number' || value.version > ACTIONS_FILE_VERSION) {
        throw new ActionsFileError('tooNew');
    }
    const [set] = readActionSets([value.set]);
    if (!set) throw new ActionsFileError('empty');
    return {
        id: crypto.randomUUID(),
        name: set.name,
        actions: set.actions.map((action) => ({
            ...action,
            id: crypto.randomUUID(),
            steps: action.steps.map((step) => ({ ...step, id: newStepId() }))
        }))
    };
}
