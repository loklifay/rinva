import type { ToolbarZone } from '#lib/types/index.js';

/** Insert position in a zone's array, as `moveItem` and `insertItem` take it. */
export interface DropSlot {
    zone: ToolbarZone;
    index: number;
}

/** Marks an item element of a zone with its index in the zone's array. */
export const DROP_INDEX_ATTRIBUTE = 'data-drop-index';

/**
 * Insert position over a zone: before or after the item under the pointer by its middle along
 * `axis`, the zone's end over free space.
 */
export function dropSlot(
    event: DragEvent,
    zone: ToolbarZone,
    zoneLength: number,
    axis: 'x' | 'y'
): DropSlot {
    const target = event.target instanceof Element ? event.target : null;
    const item = target?.closest<HTMLElement>(`[${DROP_INDEX_ATTRIBUTE}]`);
    const zoneElement = event.currentTarget instanceof Element ? event.currentTarget : null;
    if (!item || !zoneElement?.contains(item)) return { zone, index: zoneLength };

    const index = Number(item.getAttribute(DROP_INDEX_ATTRIBUTE));
    const rect = item.getBoundingClientRect();
    const offset = axis === 'x' ? event.clientX - rect.left : event.clientY - rect.top;
    const size = axis === 'x' ? rect.width : rect.height;
    return { zone, index: offset > size / 2 ? index + 1 : index };
}
