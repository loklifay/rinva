export interface ItemClick {
    index: number;
    path: string;
    shiftKey: boolean;
    ctrlKey: boolean;
}

export interface SelectionState {
    selected: ReadonlySet<string>;
    /**
     * File of the previous click, or `null`. A path, since the list is re-sorted and grows between
     * clicks.
     */
    anchor: string | null;
    /** A plain click first clears the existing selection. */
    selectionMode: boolean;
}

export type ClickOutcome =
    | { kind: 'select'; selected: Set<string>; anchor: string }
    | { kind: 'open'; path: string; clearSelection: boolean };

/**
 * `paths` is the displayed order; a Shift range follows it, so filtered-out files are never
 * selected. Without an anchor, Shift-click selects one tile and becomes the anchor. A range keeps
 * the anchor.
 */
export function resolveItemClick(
    click: ItemClick,
    state: SelectionState,
    paths: readonly string[]
): ClickOutcome {
    if (click.shiftKey) {
        const selected = new Set(state.selected);
        const anchorIndex = state.anchor === null ? -1 : paths.indexOf(state.anchor);
        if (state.anchor === null || anchorIndex < 0) {
            selected.add(click.path);
            return { kind: 'select', selected, anchor: click.path };
        }
        const start = Math.min(anchorIndex, click.index);
        const end = Math.max(anchorIndex, click.index);
        for (let i = start; i <= end; i++) {
            if (i < paths.length) selected.add(paths[i]);
        }
        return { kind: 'select', selected, anchor: state.anchor };
    }

    if (click.ctrlKey) {
        const selected = new Set(state.selected);
        if (selected.has(click.path)) {
            selected.delete(click.path);
        } else {
            selected.add(click.path);
        }
        return { kind: 'select', selected, anchor: click.path };
    }

    return { kind: 'open', path: click.path, clearSelection: state.selectionMode };
}

export interface HeldSelection {
    directory: string | null;
    paths: Set<string>;
}

/**
 * The selection in effect: only files of the displayed folder. The gallery stays mounted across
 * folder changes and file removals, so held paths can go stale.
 *
 * Returns the same set when nothing dropped, avoiding tile redraws. `listedPaths` is called only
 * for a non-empty selection.
 */
export function liveSelection(
    held: HeldSelection,
    directory: string | null,
    listedPaths: () => ReadonlySet<string>
): Set<string> {
    if (held.directory !== directory) return new Set();
    if (held.paths.size === 0) return held.paths;
    const present = listedPaths();
    const kept = [...held.paths].filter((path) => present.has(path));
    return kept.length === held.paths.size ? held.paths : new Set(kept);
}

/**
 * Forgets held files gone from the complete folder list, so a new file under the same name is
 * not selected. Returns `held` when nothing is gone.
 */
export function withoutVanished(
    held: HeldSelection,
    directory: string | null,
    folderPaths: () => ReadonlySet<string>
): HeldSelection {
    if (held.directory !== directory || held.paths.size === 0) return held;
    const kept = liveSelection(held, directory, folderPaths);
    return kept === held.paths ? held : { directory, paths: kept };
}

/**
 * Files a keyboard command applies to: the selection wins over focus. The focused tile counts
 * only while it is still listed.
 */
export function commandTargets(
    selected: ReadonlySet<string>,
    paths: readonly string[],
    focused: string | null
): string[] {
    if (selected.size > 0) return [...selected];
    if (focused !== null && paths.includes(focused)) return [focused];
    return [];
}
