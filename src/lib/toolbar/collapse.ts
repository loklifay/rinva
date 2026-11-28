/** A zone item with its measured width; `priority: null` marks a separator. */
export interface CollapseItem {
    key: string;
    width: number;
    priority: number | null;
    /** Whether the item has an entry in the "More" menu; widgets have none and need no room for it. */
    inMenu: boolean;
}

export interface CollapseInput {
    /** Zones left to right; the "More" button goes at the end of the last one. */
    zones: CollapseItem[][];
    itemGap: number;
    zoneGap: number;
    available: number;
    overflowWidth: number;
}

/** Removes separators at zone edges and consecutive ones. */
export function pruneSeparators<T>(items: readonly T[], isSeparator: (item: T) => boolean): T[] {
    const kept: T[] = [];
    items.forEach((item, i) => {
        if (isSeparator(item)) {
            const last = kept.at(-1);
            const hasNext = items.slice(i + 1).some((next) => !isSeparator(next));
            if (last === undefined || isSeparator(last) || !hasNext) return;
        }
        kept.push(item);
    });
    return kept;
}

const isSeparatorItem = (item: CollapseItem) => item.priority === null;

function hasOverflow(zones: CollapseItem[][], hidden: ReadonlySet<string>): boolean {
    return zones.some((items) => items.some((item) => item.inMenu && hidden.has(item.key)));
}

function visibleEntries(items: CollapseItem[], hidden: ReadonlySet<string>): CollapseItem[] {
    return pruneSeparators(
        items.filter((item) => !hidden.has(item.key)),
        isSeparatorItem
    );
}

/** An empty zone still occupies a slot, so the gap between zones always counts. */
function requiredWidth(input: CollapseInput, hidden: ReadonlySet<string>): number {
    const last = input.zones.length - 1;
    const overflow = hasOverflow(input.zones, hidden);
    const zoneWidths = input.zones.map((items, zone) => {
        const widths = visibleEntries(items, hidden).map((item) => item.width);
        if (zone === last && overflow) widths.push(input.overflowWidth);
        if (widths.length === 0) return 0;
        return widths.reduce((sum, w) => sum + w, 0) + input.itemGap * (widths.length - 1);
    });
    return zoneWidths.reduce((sum, w) => sum + w, 0) + input.zoneGap * Math.max(0, last);
}

/**
 * Keys of items to remove so the bar fits in `available`: lowest priority first, rightmost
 * on ties. Equal-priority neighbors between separators go together, as do orphaned separators.
 */
export function collapseToFit(input: CollapseInput): Set<string> {
    const hidden = new Set<string>();

    const order = input.zones.flatMap((items, zone) => {
        let group = 0;
        return items.map((item) => {
            if (isSeparatorItem(item)) group += 1;
            return { item, zone, group };
        });
    });

    while (requiredWidth(input, hidden) > input.available) {
        let victim: (typeof order)[number] | null = null;
        for (const entry of order) {
            const { priority, key } = entry.item;
            if (priority === null || hidden.has(key)) continue;
            if (victim === null || priority <= (victim.item.priority ?? priority)) victim = entry;
        }
        if (victim === null) break;

        for (const entry of order) {
            if (
                entry.zone === victim.zone &&
                entry.group === victim.group &&
                entry.item.priority === victim.item.priority
            ) {
                hidden.add(entry.item.key);
            }
        }
    }

    for (const items of input.zones) {
        const kept = new Set(visibleEntries(items, hidden).map((item) => item.key));
        for (const item of items) if (!kept.has(item.key)) hidden.add(item.key);
    }

    return hidden;
}
