const FLUSH_QUIET_MS = 100;
/** Upper bound on batching, so the layout always reaches the screen. */
const FLUSH_MAX_WAIT_MS = 400;
/** Above this file count both windows triple. */
const LARGE_FOLDER = 5000;

export interface DimensionFlushDeps {
    count(): number;
    flush(): void;
    now?(): number;
}

/**
 * Debounces dimension flushes with a quiet window and a maximum wait. Each flush rebuilds the
 * layout tail, so batching cuts the rebuild count.
 */
export interface DimensionFlush {
    schedule(): void;
    cancel(): void;
}

export function createDimensionFlush(deps: DimensionFlushDeps): DimensionFlush {
    const now = deps.now ?? (() => Date.now());
    let timer: ReturnType<typeof setTimeout> | null = null;
    let firstAt = 0;

    function run(): void {
        timer = null;
        deps.flush();
    }

    return {
        schedule(): void {
            const large = deps.count() > LARGE_FOLDER;
            const quiet = large ? FLUSH_QUIET_MS * 3 : FLUSH_QUIET_MS;
            const maxWait = large ? FLUSH_MAX_WAIT_MS * 3 : FLUSH_MAX_WAIT_MS;

            const moment = now();
            if (!timer) {
                firstAt = moment;
            } else {
                clearTimeout(timer);
                if (moment - firstAt >= maxWait) {
                    run();
                    return;
                }
            }
            timer = setTimeout(run, quiet);
        },
        cancel(): void {
            if (!timer) return;
            clearTimeout(timer);
            timer = null;
        }
    };
}

/**
 * Scroll position that keeps the anchor tile at the same screen position when tiles above it
 * change height. `offset` is the anchor's distance from the viewport edge before the relayout,
 * `movedY` its new layout position.
 */
export function anchoredScrollTop(movedY: number, offset: number): number {
    return Math.max(0, movedY - offset);
}
