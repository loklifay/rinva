import type { DesignerPanelGroupLayout } from '#lib/types/settings.js';

/** Narrowest group fraction; below it only the header strip remains. */
export const MIN_GROUP_FLEX = 0.08;

/** Minimum group height in pixels; boundary resizing cannot go below it. */
export const MIN_GROUP_HEIGHT = 60;

/** Strip at a group edge where a tab drop targets the boundary instead of the group. */
export const SPLIT_EDGE = 10;

export interface PanelGroup<T extends string> {
    tabs: T[];
    active: T;
    flex: number;
}

export function defaultLayout<T extends string>(tabs: readonly T[]): PanelGroup<T>[] {
    return [{ tabs: [...tabs], active: tabs[0], flex: 1 }];
}

/** Makes the `flex-grow` fractions sum to 1, raising groups below [`MIN_GROUP_FLEX`] to it. */
function normalized<T extends string>(groups: PanelGroup<T>[]): PanelGroup<T>[] {
    if (groups.length === 0) return groups;
    const valid = groups.map((group) =>
        Number.isFinite(group.flex) && group.flex > 0 ? group.flex : 1
    );
    const total = valid.reduce((sum, flex) => sum + flex, 0);
    const shares = valid.map((flex) => flex / total);
    const thin = shares.filter((share) => share < MIN_GROUP_FLEX).length;
    const thickTotal = shares.reduce(
        (sum, share) => (share < MIN_GROUP_FLEX ? sum : sum + share),
        0
    );
    const rest = 1 - thin * MIN_GROUP_FLEX;
    return groups.map((group, index) => {
        const share = shares[index];
        const flex =
            share < MIN_GROUP_FLEX || thickTotal === 0
                ? MIN_GROUP_FLEX
                : (share / thickTotal) * rest;
        return { ...group, flex };
    });
}

/** Reconciles a stored layout with current tabs: drops unknown, merges duplicates, adds missing. */
export function restoreLayout<T extends string>(
    saved: readonly DesignerPanelGroupLayout[],
    tabs: readonly T[]
): PanelGroup<T>[] {
    const known = new Set<string>(tabs);
    const seen = new Set<string>();
    const groups: PanelGroup<T>[] = [];
    for (const group of saved) {
        const own = group.tabs.filter((tab): tab is T => {
            if (!known.has(tab) || seen.has(tab)) return false;
            seen.add(tab);
            return true;
        });
        if (own.length === 0) continue;
        const active = own.find((tab) => tab === group.active) ?? own[0];
        groups.push({ tabs: own, active, flex: group.flex });
    }
    if (groups.length === 0) return defaultLayout(tabs);
    const missing = tabs.filter((tab) => !seen.has(tab));
    groups[0] = { ...groups[0], tabs: [...groups[0].tabs, ...missing] };
    return normalized(groups);
}

function withoutTab<T extends string>(groups: PanelGroup<T>[], tab: T): PanelGroup<T>[] {
    return groups
        .map((group) => {
            if (!group.tabs.includes(tab)) return group;
            const tabs = group.tabs.filter((item) => item !== tab);
            return { ...group, tabs, active: group.active === tab ? tabs[0] : group.active };
        })
        .filter((group) => group.tabs.length > 0);
}

/** Moves the tab to the end of group `target` (index before removal) and activates it. */
export function moveTab<T extends string>(
    groups: PanelGroup<T>[],
    tab: T,
    target: number
): PanelGroup<T>[] {
    const destination = groups[target];
    if (!destination || destination.tabs.includes(tab)) return groups;
    return insertTab(groups, tab, target, destination.tabs.length);
}

/**
 * Inserts the tab into group `target` before tab `slot` (`slot` equal to the tab count means the
 * end) and activates it. Indices are as displayed, before the tab is removed.
 */
export function insertTab<T extends string>(
    groups: PanelGroup<T>[],
    tab: T,
    target: number,
    slot: number
): PanelGroup<T>[] {
    const destination = groups[target];
    if (!destination) return groups;
    const own = destination.tabs.indexOf(tab);
    const at = Math.max(0, Math.min(slot, destination.tabs.length));
    if (own !== -1 && (at === own || at === own + 1)) {
        return destination.active === tab
            ? groups
            : groups.map((group, i) => (i === target ? { ...group, active: tab } : group));
    }
    const tabs = destination.tabs.filter((item) => item !== tab);
    tabs.splice(own !== -1 && own < at ? at - 1 : at, 0, tab);
    const placed = groups.map((group, i) =>
        i === target ? { ...group, tabs, active: tab } : withoutTab([group], tab)[0]
    );
    return normalized(placed.filter((group): group is PanelGroup<T> => group !== undefined));
}

/** Shifts the tab by `offset` places within its group, clamped to the group. */
export function shiftTab<T extends string>(
    groups: PanelGroup<T>[],
    tab: T,
    offset: number
): PanelGroup<T>[] {
    const target = groups.findIndex((group) => group.tabs.includes(tab));
    const own = groups[target]?.tabs.indexOf(tab) ?? -1;
    if (own === -1) return groups;
    const at = Math.max(0, Math.min(own + offset, groups[target].tabs.length - 1));
    return at === own ? groups : insertTab(groups, tab, target, at > own ? at + 1 : at);
}

/** Makes the tab its own group at `position` (index before removal), with an equal height share. */
export function splitTab<T extends string>(
    groups: PanelGroup<T>[],
    tab: T,
    position: number
): PanelGroup<T>[] {
    const anchor = groups[position];
    const remaining = normalized(withoutTab(groups, tab));
    const at = anchor ? remaining.findIndex((group) => group.tabs === anchor.tabs) : -1;
    const insertAt = at === -1 ? Math.min(position, remaining.length) : at;
    const share = 1 / (remaining.length + 1);
    const scaled = remaining.map((group) => ({ ...group, flex: group.flex * (1 - share) }));
    scaled.splice(insertAt, 0, { tabs: [tab], active: tab, flex: share });
    return normalized(scaled);
}

export function mergeAll<T extends string>(groups: PanelGroup<T>[]): PanelGroup<T>[] {
    const first = groups[0];
    if (!first) return groups;
    return [{ tabs: groups.flatMap((group) => group.tabs), active: first.active, flex: 1 }];
}

/**
 * Moves the boundary between groups `index - 1` and `index` by a fraction of total height;
 * `minFlex` is a group's `min-height` as a fraction.
 */
export function resizeBoundary<T extends string>(
    groups: PanelGroup<T>[],
    index: number,
    delta: number,
    minFlex = MIN_GROUP_FLEX
): PanelGroup<T>[] {
    const upper = groups[index - 1];
    const lower = groups[index];
    if (!upper || !lower) return groups;
    const pair = upper.flex + lower.flex;
    const floor = Math.min(Math.max(MIN_GROUP_FLEX, minFlex), pair / 2);
    const top = Math.min(pair - floor, Math.max(floor, upper.flex + delta));
    return groups.map((group, i) => {
        if (i === index - 1) return { ...group, flex: top };
        if (i === index) return { ...group, flex: pair - top };
        return group;
    });
}

/** Where a dragged tab lands: a group's end, `slot` in its tabs, or a new group at `position`. */
export type TabDropTarget =
    | { kind: 'into'; group: number }
    | { kind: 'insert'; group: number; slot: number }
    | { kind: 'split'; position: number };

export interface GroupSpan {
    top: number;
    bottom: number;
}

/** Tab button edges along its row: x in a header, y on the rail. */
export interface TabSpan {
    start: number;
    end: number;
}

export interface TabOrigin {
    group: number;
    slot: number;
}

/** Slot before the first tab whose midpoint is past the pointer. */
function slotAt(position: number, tabs: readonly TabSpan[]): number {
    const index = tabs.findIndex((tab) => position < (tab.start + tab.end) / 2);
    return index === -1 ? tabs.length : index;
}

function insertTarget(group: number, slot: number, source: TabOrigin): TabDropTarget | null {
    if (group === source.group && (slot === source.slot || slot === source.slot + 1)) return null;
    return { kind: 'insert', group, slot };
}

export function headerDropTarget(
    x: number,
    group: number,
    tabs: readonly TabSpan[],
    source: TabOrigin
): TabDropTarget | null {
    return insertTarget(group, slotAt(x, tabs), source);
}

/**
 * Drop target along the icon rail, which stacks all groups with one segment per group. Over a
 * segment the tab goes between its icons; over a divider or gap it goes to the nearest group.
 */
export function railDropTarget(
    y: number,
    groups: readonly (readonly TabSpan[])[],
    source: TabOrigin
): TabDropTarget | null {
    let nearest = -1;
    let nearestDistance = Number.POSITIVE_INFINITY;
    groups.forEach((tabs, group) => {
        const first = tabs[0];
        const last = tabs.at(-1);
        if (!first || !last) return;
        const distance = Math.max(0, first.start - y, y - last.end);
        if (distance < nearestDistance) {
            nearest = group;
            nearestDistance = distance;
        }
    });
    return nearest === -1 ? null : insertTarget(nearest, slotAt(y, groups[nearest]), source);
}

/**
 * Drop target by pointer height: a [`SPLIT_EDGE`] strip at a group junction, the gaps and the
 * panel edges make a new group; elsewhere over a group the tab joins it. No-op drops are no target.
 */
export function tabDropTarget(
    y: number,
    spans: readonly GroupSpan[],
    source: { group: number; alone: boolean }
): TabDropTarget | null {
    const first = spans[0];
    const last = spans.at(-1);
    if (!first || !last) return null;
    const boundary = spans.findIndex(
        (span, index) =>
            index > 0 && y >= spans[index - 1].bottom - SPLIT_EDGE && y < span.top + SPLIT_EDGE
    );
    const group = spans.findIndex((span) => y < span.bottom);
    let target: TabDropTarget;
    if (y < first.top + SPLIT_EDGE) target = { kind: 'split', position: 0 };
    else if (y >= last.bottom - SPLIT_EDGE) target = { kind: 'split', position: spans.length };
    else if (boundary !== -1) target = { kind: 'split', position: boundary };
    else target = { kind: 'into', group: Math.max(0, group) };
    if (target.kind === 'into' && target.group === source.group) return null;
    if (
        target.kind === 'split' &&
        source.alone &&
        (target.position === source.group || target.position === source.group + 1)
    ) {
        return null;
    }
    return target;
}

export function applyTabDrop<T extends string>(
    groups: PanelGroup<T>[],
    tab: T,
    target: TabDropTarget
): PanelGroup<T>[] {
    switch (target.kind) {
        case 'into':
            return moveTab(groups, tab, target.group);
        case 'insert':
            return insertTab(groups, tab, target.group, target.slot);
        case 'split':
            return splitTab(groups, tab, target.position);
    }
}
