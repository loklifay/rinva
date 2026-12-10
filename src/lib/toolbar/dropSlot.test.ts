import { describe, it, expect } from 'vitest';
import { dropSlot } from './dropSlot';

/** A zone with two items, each 100 px along both axes, starting at the origin. */
function zoneWithItems() {
    const zone = document.createElement('div');
    const items = [0, 1].map((index) => {
        const item = document.createElement('div');
        item.setAttribute('data-drop-index', String(index));
        item.append(document.createElement('span'));
        item.getBoundingClientRect = () => new DOMRect(index * 100, index * 100, 100, 100);
        zone.append(item);
        return item;
    });
    return { zone, items };
}

function dragOver(zone: Element, target: Element, clientX: number, clientY: number): DragEvent {
    const event = new MouseEvent('dragover', { clientX, clientY }) as DragEvent;
    Object.defineProperty(event, 'target', { value: target });
    Object.defineProperty(event, 'currentTarget', { value: zone });
    return event;
}

describe('dropSlot', () => {
    it('splits an item at its middle along the horizontal axis', () => {
        const { zone, items } = zoneWithItems();
        expect(dropSlot(dragOver(zone, items[1], 140, 0), 'left', 2, 'x')).toEqual({
            zone: 'left',
            index: 1
        });
        expect(dropSlot(dragOver(zone, items[1], 160, 0), 'left', 2, 'x')).toEqual({
            zone: 'left',
            index: 2
        });
    });

    it('splits an item at its middle along the vertical axis', () => {
        const { zone, items } = zoneWithItems();
        expect(dropSlot(dragOver(zone, items[0], 90, 40), 'center', 2, 'y').index).toBe(0);
        expect(dropSlot(dragOver(zone, items[0], 10, 60), 'center', 2, 'y').index).toBe(1);
    });

    it('a child of an item keeps the exact position', () => {
        const { zone, items } = zoneWithItems();
        const child = items[1].firstElementChild as Element;
        expect(dropSlot(dragOver(zone, child, 110, 0), 'right', 2, 'x').index).toBe(1);
    });

    it('free space of the zone inserts at its end even after hovering an item', () => {
        const { zone, items } = zoneWithItems();
        expect(dropSlot(dragOver(zone, items[0], 10, 0), 'left', 2, 'x').index).toBe(0);
        expect(dropSlot(dragOver(zone, zone, 10, 0), 'left', 2, 'x').index).toBe(2);
    });
});
