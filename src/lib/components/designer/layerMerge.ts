import type { Layer, LayerGroup } from '#lib/types/designer.js';

/** Why layers cannot be merged, or `null` if they can. */
export type MergeBlocker = 'none' | 'locked' | 'group' | 'clip' | null;

/** Layers that must be visible for this one to show: its groups and, if clipped, its base. */
export function shownLayers(layers: readonly Layer[], groups: readonly LayerGroup[]): Layer[] {
    const byId = new Map(groups.map((group) => [group.id, group]));
    const groupShown = (groupId: string | null): boolean => {
        const seen = new Set<string>();
        for (let at = groupId; at && !seen.has(at); at = byId.get(at)?.parentId ?? null) {
            seen.add(at);
            if (byId.get(at)?.visible === false) return false;
        }
        return true;
    };
    const shown: Layer[] = [];
    let baseShown = false;
    for (const layer of layers) {
        const visible = layer.visible && groupShown(layer.groupId);
        if (!layer.clipped) baseShown = visible;
        if (visible && (!layer.clipped || baseShown)) shown.push(layer);
    }
    return shown;
}

/**
 * Why `selected` layers of `layers` cannot merge. Layers of different groups would move pixels
 * across a group boundary, and a clipped layer without its base would composite over another.
 */
export function mergeSelectedBlocker(
    selected: readonly Layer[],
    layers: readonly Layer[]
): MergeBlocker {
    if (selected.length < 2) return 'none';
    if (selected.some((layer) => layer.locked)) return 'locked';
    if (selected.some((layer) => layer.groupId !== selected[0].groupId)) return 'group';
    const ids = new Set(selected.map((layer) => layer.id));
    for (const layer of selected) {
        if (!layer.clipped) continue;
        const base = layers.slice(0, layers.indexOf(layer)).findLast((below) => !below.clipped);
        if (!base || !ids.has(base.id)) return 'clip';
    }
    return null;
}

/** Why the visible layers `shown` cannot merge. */
export function mergeVisibleBlocker(shown: readonly Layer[]): MergeBlocker {
    if (shown.length < 2) return 'none';
    if (shown.some((layer) => layer.locked)) return 'locked';
    return null;
}

/** Groups that still contain a layer, directly or in nested groups. */
export function groupsInUse(layers: readonly Layer[], groups: readonly LayerGroup[]): LayerGroup[] {
    const parents = new Map(groups.map((group) => [group.id, group.parentId]));
    const used = new Set<string>();
    for (const layer of layers) {
        for (let at = layer.groupId; at && !used.has(at); at = parents.get(at) ?? null) {
            used.add(at);
        }
    }
    return groups.filter((group) => used.has(group.id));
}
