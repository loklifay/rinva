import { describe, it, expect, vi } from 'vitest';
import {
    commandTargets,
    liveSelection,
    resolveItemClick,
    withoutVanished,
    type SelectionState
} from './gridSelection';

const paths = ['a', 'b', 'c', 'd', 'e'];

function state(overrides: Partial<SelectionState> = {}): SelectionState {
    return {
        selected: new Set<string>(),
        anchor: null,
        selectionMode: false,
        ...overrides
    };
}

function click(index: number, keys: { shiftKey?: boolean; ctrlKey?: boolean } = {}) {
    return {
        index,
        path: paths[index],
        shiftKey: keys.shiftKey ?? false,
        ctrlKey: keys.ctrlKey ?? false
    };
}

describe('selection in the gallery grid', () => {
    it('a plain click opens the file instead of selecting it', () => {
        const outcome = resolveItemClick(click(2), state(), paths);

        expect(outcome).toEqual({ kind: 'open', path: 'c', clearSelection: false });
    });

    it('a plain click in selection mode first clears the accumulated selection', () => {
        const outcome = resolveItemClick(
            click(2),
            state({ selected: new Set(['a']), selectionMode: true }),
            paths
        );

        expect(outcome).toEqual({ kind: 'open', path: 'c', clearSelection: true });
    });

    it('Ctrl adds a tile and makes it the anchor', () => {
        const outcome = resolveItemClick(click(1, { ctrlKey: true }), state(), paths);

        expect(outcome).toEqual({ kind: 'select', selected: new Set(['b']), anchor: 'b' });
    });

    it('Ctrl on an already selected tile removes it', () => {
        const outcome = resolveItemClick(
            click(1, { ctrlKey: true }),
            state({ selected: new Set(['a', 'b']), anchor: 'a' }),
            paths
        );

        expect(outcome).toEqual({ kind: 'select', selected: new Set(['a']), anchor: 'b' });
    });

    it('Shift without an anchor selects one tile and becomes the anchor', () => {
        const outcome = resolveItemClick(click(3, { shiftKey: true }), state(), paths);

        expect(outcome).toEqual({ kind: 'select', selected: new Set(['d']), anchor: 'd' });
    });

    it('Shift selects a range from the anchor', () => {
        const outcome = resolveItemClick(
            click(3, { shiftKey: true }),
            state({ selected: new Set(['b']), anchor: 'b' }),
            paths
        );

        expect(outcome).toEqual({
            kind: 'select',
            selected: new Set(['b', 'c', 'd']),
            anchor: 'b'
        });
    });

    it('Shift from bottom to top selects the same range', () => {
        const outcome = resolveItemClick(
            click(1, { shiftKey: true }),
            state({ selected: new Set(['d']), anchor: 'd' }),
            paths
        );

        expect(outcome).toEqual({
            kind: 'select',
            selected: new Set(['b', 'c', 'd']),
            anchor: 'd'
        });
    });

    it('Shift computes the range from the anchor file at its new position', () => {
        const outcome = resolveItemClick(
            click(1, { shiftKey: true }),
            state({ selected: new Set(['b']), anchor: 'b' }),
            ['e', 'd', 'c', 'b', 'a']
        );

        expect(outcome).toEqual({
            kind: 'select',
            selected: new Set(['b', 'c', 'd']),
            anchor: 'b'
        });
    });

    it('an anchor that left the list does not define a range', () => {
        const outcome = resolveItemClick(
            click(3, { shiftKey: true }),
            state({ anchor: 'z' }),
            paths
        );

        expect(outcome).toEqual({ kind: 'select', selected: new Set(['d']), anchor: 'd' });
    });

    it('a second Shift counts from the same anchor', () => {
        const first = resolveItemClick(
            click(3, { shiftKey: true }),
            state({ selected: new Set(['b']), anchor: 'b' }),
            paths
        );
        expect(first.kind).toBe('select');
        if (first.kind !== 'select') return;

        const second = resolveItemClick(
            click(2, { shiftKey: true }),
            state({ selected: first.selected, anchor: first.anchor }),
            paths
        );

        expect(second).toEqual({
            kind: 'select',
            selected: new Set(['b', 'c', 'd']),
            anchor: 'b'
        });
    });

    it('the range does not extend beyond the displayed list', () => {
        const outcome = resolveItemClick(click(1, { shiftKey: true }), state({ anchor: 'a' }), [
            'a',
            'b'
        ]);

        expect(outcome).toEqual({ kind: 'select', selected: new Set(['a', 'b']), anchor: 'a' });
    });

    it('the source set is not mutated: the decision returns a new one', () => {
        const selected = new Set(['a']);

        resolveItemClick(click(1, { ctrlKey: true }), state({ selected, anchor: 'a' }), paths);

        expect(selected).toEqual(new Set(['a']));
    });
});

describe('effective selection', () => {
    const listed = () => new Set(paths);

    it('a selection from another folder is not effective', () => {
        const held = { directory: 'A', paths: new Set(['a', 'b']) };

        expect(liveSelection(held, 'B', listed)).toEqual(new Set());
    });

    it('a file that left the folder drops out of the selection', () => {
        const held = { directory: 'A', paths: new Set(['a', 'z']) };

        expect(liveSelection(held, 'A', listed)).toEqual(new Set(['a']));
    });

    it('the same set is returned when no files dropped out', () => {
        const held = { directory: 'A', paths: new Set(['a', 'c']) };

        expect(liveSelection(held, 'A', listed)).toBe(held.paths);
    });

    it('an empty selection does not ask for folder paths', () => {
        const held = { directory: 'A', paths: new Set<string>() };
        const lookup = vi.fn(listed);

        expect(liveSelection(held, 'A', lookup)).toBe(held.paths);
        expect(lookup).not.toHaveBeenCalled();
    });
});

describe('forgetting vanished files', () => {
    const listed = () => new Set(paths);

    it('a file gone from the folder is forgotten, so its name returning stays unselected', () => {
        const held = { directory: 'A', paths: new Set(['a', 'z']) };

        const pruned = withoutVanished(held, 'A', listed);

        expect(pruned).toEqual({ directory: 'A', paths: new Set(['a']) });
        expect(liveSelection(pruned, 'A', () => new Set([...paths, 'z']))).toEqual(new Set(['a']));
    });

    it('the same selection is returned when every file is still in the folder', () => {
        const held = { directory: 'A', paths: new Set(['a', 'c']) };

        expect(withoutVanished(held, 'A', listed)).toBe(held);
    });

    it('a selection of another folder is left for the folder change to discard', () => {
        const held = { directory: 'A', paths: new Set(['z']) };
        const lookup = vi.fn(listed);

        expect(withoutVanished(held, 'B', lookup)).toBe(held);
        expect(lookup).not.toHaveBeenCalled();
    });
});

describe('keyboard command target', () => {
    it('the selection takes precedence over focus', () => {
        expect(commandTargets(new Set(['a', 'c']), paths, 'e').sort()).toEqual(['a', 'c']);
    });

    it('without a selection the focused tile is the target', () => {
        expect(commandTargets(new Set(), paths, 'c')).toEqual(['c']);
    });

    it('there is no target without a selection and without focus', () => {
        expect(commandTargets(new Set(), paths, null)).toEqual([]);
    });

    it('focus on a file outside the list is not a target', () => {
        expect(commandTargets(new Set(), paths, 'z')).toEqual([]);
    });
});
