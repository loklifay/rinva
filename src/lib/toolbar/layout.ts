import type { ToolbarItemConfig, ToolbarZone } from '#lib/types/index.js';
import {
    SEPARATOR_PREFIX,
    getAction,
    isSeparator,
    makeSeparatorId,
    TOOLBAR_ZONES
} from './actions';

/** The three-zone layout the editor modifies and saves to settings. */
export type ZoneMap = Record<ToolbarZone, ToolbarItemConfig[]>;

function clone(zones: ZoneMap): ZoneMap {
    return {
        left: [...zones.left],
        center: [...zones.center],
        right: [...zones.right]
    };
}

/**
 * Moves an item. `toIndex` is the insert position in the target zone's array, computed
 * BEFORE the item is removed from the source, as the drop handler reports it.
 */
export function moveItem(
    zones: ZoneMap,
    fromZone: ToolbarZone,
    fromIndex: number,
    toZone: ToolbarZone,
    toIndex: number
): ZoneMap {
    const next = clone(zones);
    const item = next[fromZone][fromIndex];
    if (!item) return next;

    next[fromZone].splice(fromIndex, 1);

    if (fromZone === toZone) {
        next[fromZone].splice(fromIndex < toIndex ? toIndex - 1 : toIndex, 0, item);
    } else {
        next[toZone].splice(toIndex, 0, item);
    }

    return next;
}

/** Moves one position; past the zone edge the item moves to the neighboring zone. */
export function stepItem(zones: ZoneMap, zone: ToolbarZone, index: number, delta: -1 | 1): ZoneMap {
    const next = clone(zones);
    const items = next[zone];
    if (!items[index]) return next;

    const target = index + delta;
    if (target >= 0 && target < items.length) {
        [items[index], items[target]] = [items[target], items[index]];
        return next;
    }

    const neighbour = TOOLBAR_ZONES[TOOLBAR_ZONES.indexOf(zone) + delta];
    if (!neighbour) return next;

    const [item] = items.splice(index, 1);
    if (delta > 0) next[neighbour].unshift(item);
    else next[neighbour].push(item);

    return next;
}

export function toggleVisible(zones: ZoneMap, zone: ToolbarZone, index: number): ZoneMap {
    const next = clone(zones);
    const item = next[zone][index];
    if (!item) return next;
    next[zone][index] = { ...item, visible: !item.visible };
    return next;
}

/**
 * A priority equal to the action's default is not stored, so a later default change still
 * reaches the item.
 */
export function setPriority(
    zones: ZoneMap,
    zone: ToolbarZone,
    index: number,
    priority: number
): ZoneMap {
    const next = clone(zones);
    const item = next[zone][index];
    const action = item && getAction(item.id);
    if (!item || !action) return next;

    const { priority: _previous, ...rest } = item;
    const clamped = Math.round(Math.min(100, Math.max(0, priority)));
    next[zone][index] = clamped === action.priority ? rest : { ...rest, priority: clamped };
    return next;
}

export function removeItem(zones: ZoneMap, zone: ToolbarZone, index: number): ZoneMap {
    const next = clone(zones);
    next[zone].splice(index, 1);
    return next;
}

export function insertItem(zones: ZoneMap, id: string, zone: ToolbarZone, index: number): ZoneMap {
    const next = clone(zones);
    next[zone].splice(index, 0, { id, visible: true });
    return next;
}

export function appendItem(zones: ZoneMap, id: string, zone: ToolbarZone): ZoneMap {
    const next = clone(zones);
    next[zone].push({ id, visible: true });
    return next;
}

/** A free separator id; each must be unique to keep `{#each}` keys distinct. */
export function nextSeparatorId(zones: ZoneMap): string {
    const used = TOOLBAR_ZONES.flatMap((zone) => zones[zone])
        .filter((item) => isSeparator(item.id))
        .map((item) => parseInt(item.id.slice(SEPARATOR_PREFIX.length), 10))
        .filter((n) => Number.isFinite(n));

    return makeSeparatorId((used.length ? Math.max(...used) : 0) + 1);
}
