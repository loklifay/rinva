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

    /**
     * Steps run strictly one after another: Ctrl+Z auto-repeat does not wait for the
     * handler, and adjacent steps often touch the same file.
     */
    function serialize(step: () => Promise<boolean>): Promise<boolean> {
        const result = running.then(step);
        running = result.catch(() => undefined);
        return result;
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
            }

            state.future = [];

            return lastId;
        },

        undo(): Promise<boolean> {
            return serialize(async () => {
                const action = state.past.pop();
                if (!action) return false;

                try {
                    await action.undo();
                    state.future.push(action);

                    return true;
                } catch (e) {
                    logError('Undo failed', e);
                    state.past.push(action);

                    return false;
                }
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

                const [action] = state.past.splice(index, 1);
                try {
                    await action.undo();
                    state.future.push(action);

                    return true;
                } catch (e) {
                    logError('Undo failed', e);
                    state.past.splice(index, 0, action);

                    return false;
                }
            });
        },

        redo(): Promise<boolean> {
            return serialize(async () => {
                const action = state.future.pop();
                if (!action) return false;

                try {
                    await action.redo();
                    state.past.push(action);

                    return true;
                } catch (e) {
                    logError('Redo failed', e);
                    state.future.push(action);

                    return false;
                }
            });
        },

        clear() {
            state.past = [];
            state.future = [];
        }
    };
}

export const historyStore = createHistoryStore();
