import { logError } from '#lib/services/diagnostics.js';
interface HistoryAction {
    type: 'delete' | 'move' | 'rename' | 'transform' | 'convert';
    undo: () => Promise<void>;
    redo: () => Promise<void>;
}

/**
 * An entry is identified by `id`, not by object reference: `$state` stores proxies in the
 * stacks, so the object passed to `push` no longer matches them.
 */
interface HistoryEntry extends HistoryAction {
    id: number;
}

interface HistoryState {
    past: HistoryEntry[];
    future: HistoryEntry[];
    maxLength: number;
}

function createHistoryStore() {
    const state = $state<HistoryState>({
        past: [],
        future: [],
        maxLength: 50
    });
    let lastId = 0;
    let running: Promise<unknown> = Promise.resolve();
    /** Bumped by `push` and `clear`, which discard the redo branch while a step may be running. */
    let generation = 0;
    /** Bumped by `clear`, which forgets entries a running step would otherwise put back. */
    let clears = 0;
    /** Entries shifted off the bottom of `past`. An index saved before a step is shifted by it. */
    let dropped = 0;

    /**
     * Steps run strictly one after another: Ctrl+Z auto-repeat does not wait for the
     * handler, and adjacent steps often touch the same file.
     */
    function serialize(step: () => Promise<boolean>): Promise<boolean> {
        const result = running.then(step);
        running = result.catch(() => undefined);
        return result;
    }

    /**
     * A failed entry goes back to its index: `push` only appends while the step runs, and the
     * index moves down by the entries shifted off the bottom meanwhile.
     */
    async function undoAt(index: number): Promise<boolean> {
        const [action] = state.past.splice(index, 1);
        const started = { generation, clears, dropped };
        try {
            await action.undo();
            if (generation === started.generation) state.future.push(action);

            return true;
        } catch (e) {
            logError('Undo failed', e);
            const position = index - (dropped - started.dropped);
            if (clears === started.clears && position >= 0) {
                state.past.splice(position, 0, action);
            }

            return false;
        }
    }

    return {
        get canUndo(): boolean {
            return state.past.length > 0;
        },

        get canRedo(): boolean {
            return state.future.length > 0;
        },

        /** Returns the entry `id`, which {@link undoEntry} uses to undo it. */
        push(action: HistoryAction): number {
            lastId += 1;
            state.past.push({ ...action, id: lastId });

            if (state.past.length > state.maxLength) {
                state.past.shift();
                dropped += 1;
            }

            state.future = [];
            generation += 1;

            return lastId;
        },

        undo(): Promise<boolean> {
            return serialize(async () => {
                if (state.past.length === 0) return false;
                return await undoAt(state.past.length - 1);
            });
        },

        /**
         * Undoes a specific entry, not the top one. The caller guarantees that an entry from
         * the middle of the stack does not depend on the entries above it.
         */
        undoEntry(id: number): Promise<boolean> {
            return serialize(async () => {
                const index = state.past.findIndex((entry) => entry.id === id);
                if (index === -1) return false;
                return await undoAt(index);
            });
        },

        redo(): Promise<boolean> {
            return serialize(async () => {
                const action = state.future.pop();
                if (!action) return false;

                const started = { generation, clears };
                try {
                    await action.redo();
                    if (clears === started.clears) state.past.push(action);

                    return true;
                } catch (e) {
                    logError('Redo failed', e);
                    if (generation === started.generation) state.future.push(action);

                    return false;
                }
            });
        },

        clear() {
            state.past = [];
            state.future = [];
            generation += 1;
            clears += 1;
        }
    };
}

export const historyStore = createHistoryStore();
