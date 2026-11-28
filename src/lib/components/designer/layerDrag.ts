import type { Layer, LayerGroup } from '#lib/types/designer.js';

/**
 * Where a dragged layer lands; "above" and "below" follow the panel list. A group takes a layer
 * inside at the top of its contents; above its header the layer joins the group's parent.
 */
export type DropTarget =
    | { kind: 'layer'; layerId: string; place: 'above' | 'below' }
    | { kind: 'group'; groupId: string; place: 'above' | 'into' };

/** Drop position from the cursor in a row; on a group header only a narrow top strip is "above". */
export function dropPlace(
    kind: DropTarget['kind'],
    offsetY: number,
    height: number
): 'above' | 'below' | 'into' {
    if (kind === 'group') return offsetY < height / 4 ? 'above' : 'into';
    return offsetY < height / 2 ? 'above' : 'below';
}

/** A group and all groups nested in it; the walk stops on a repeat. */
function subtree(groups: LayerGroup[], rootId: string): Set<string> {
    const ids = new Set([rootId]);
    for (let grew = true; grew;) {
        grew = false;
        for (const group of groups) {
            if (group.parentId && ids.has(group.parentId) && !ids.has(group.id)) {
                ids.add(group.id);
                grew = true;
            }
        }
    }
    return ids;
}

/** Groups from the outermost to `groupId`; the walk stops on a repeat (project cycles). */
function groupChain(groups: Map<string, LayerGroup>, groupId: string | null): string[] {
    const chain: string[] = [];
    for (let at = groupId; at && groups.has(at) && !chain.includes(at);) {
        chain.unshift(at);
        at = groups.get(at)?.parentId ?? null;
    }
    return chain;
}

/**
 * Layer order with each group's contents contiguous, or the same array if it already is. A split
 * group gathers at its top layer, where the panel shows it.
 */
export function groupedOrder(layers: Layer[], groups: LayerGroup[]): Layer[] {
    type Node = { kind: 'layer'; layer: Layer } | { kind: 'group'; items: Node[] };
    const byId = new Map(groups.map((group) => [group.id, group]));
    const buckets = new Map<string, Node[]>();
    const root: Node[] = [];

    for (const layer of [...layers].reverse()) {
        let parent = root;
        for (const id of groupChain(byId, layer.groupId)) {
            let bucket = buckets.get(id);
            if (!bucket) {
                bucket = [];
                buckets.set(id, bucket);
                parent.push({ kind: 'group', items: bucket });
            }
            parent = bucket;
        }
        parent.push({ kind: 'layer', layer });
    }

    const ordered: Layer[] = [];
    const flatten = (nodes: Node[]): void => {
        for (const node of nodes) {
            if (node.kind === 'layer') ordered.push(node.layer);
            else flatten(node.items);
        }
    };
    flatten(root);
    ordered.reverse();
    return ordered.every((layer, index) => layer === layers[index]) ? layers : ordered;
}

/**
 * Order after stepping a layer up or down, or `null` if it cannot move. It steps among siblings,
 * hopping a nested group whole. From its group's edge the layer leaves to the parent level.
 */
export function steppedOrder(
    layers: Layer[],
    groups: LayerGroup[],
    layerId: string,
    direction: 'up' | 'down'
): Layer[] | null {
    const index = layers.findIndex((layer) => layer.id === layerId);
    if (index === -1) return null;
    const moved = layers[index];
    const byId = new Map(groups.map((group) => [group.id, group]));
    const level = groupChain(byId, moved.groupId);
    const step = direction === 'up' ? 1 : -1;
    const neighbour = layers[index + step];
    const neighbourChain = neighbour ? groupChain(byId, neighbour.groupId) : [];
    const sameParent = level.every((id, depth) => neighbourChain[depth] === id);

    if (!neighbour || !sameParent) {
        if (level.length === 0) return null;
        const parentId = level.at(-2) ?? null;
        return layers.map((layer) => (layer === moved ? { ...layer, groupId: parentId } : layer));
    }

    const child = neighbourChain[level.length];
    let landing = index + step;
    if (child) {
        const inside = (layer: Layer | undefined) =>
            !!layer && groupChain(byId, layer.groupId).includes(child);
        while (inside(layers[landing + step])) landing += step;
    }

    const next = layers.filter((layer) => layer !== moved);
    next.splice(landing, 0, moved);
    return next;
}

/**
 * Order after moving a layer to the edge of its level (Photoshop "Bring to Front" / "Send to
 * Back"), or `null` if already there. A layer never leaves its group; the group edge is its edge.
 */
export function edgeOrder(
    layers: Layer[],
    groups: LayerGroup[],
    layerId: string,
    direction: 'up' | 'down'
): Layer[] | null {
    const groupId = layers.find((layer) => layer.id === layerId)?.groupId;
    let order: Layer[] | null = null;
    for (let current = layers; ;) {
        const next = steppedOrder(current, groups, layerId, direction);
        if (!next || next.find((layer) => layer.id === layerId)?.groupId !== groupId) {
            return order;
        }
        order = current = next;
    }
}

/**
 * New layer order after a drop, or `null` if there is nowhere to drop. Dragged layers move as one
 * block and adopt the target's group, so a drop inside a group does not split it.
 */
export function applyLayerDrop(
    layers: Layer[],
    groups: LayerGroup[],
    movedIds: readonly string[],
    target: DropTarget
): Layer[] | null {
    const movedSet = new Set(movedIds);
    const moved = layers.filter((layer) => movedSet.has(layer.id));
    if (moved.length === 0) return null;
    if (target.kind === 'layer' && movedSet.has(target.layerId)) return null;

    const rest = layers.filter((layer) => !movedSet.has(layer.id));
    let insertAt: number;
    let groupId: string | null;

    if (target.kind === 'layer') {
        const index = rest.findIndex((layer) => layer.id === target.layerId);
        if (index === -1) return null;
        insertAt = target.place === 'above' ? index + 1 : index;
        groupId = rest[index].groupId ?? null;
    } else {
        const group = groups.find((item) => item.id === target.groupId);
        if (!group) return null;
        const members = subtree(groups, group.id);
        const top = rest.findLastIndex((layer) => layer.groupId && members.has(layer.groupId));
        insertAt = top === -1 ? rest.length : top + 1;
        groupId = target.place === 'into' ? group.id : group.parentId;
    }

    const next = [...rest];
    next.splice(insertAt, 0, ...moved.map((layer) => ({ ...layer, groupId })));
    const unchanged =
        next.every((layer, index) => layer.id === layers[index].id) &&
        moved.every((layer) => (layer.groupId ?? null) === groupId);
    return unchanged ? null : next;
}
