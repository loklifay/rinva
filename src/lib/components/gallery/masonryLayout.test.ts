import { describe, it, expect } from 'vitest';
import {
    createMasonryLayout,
    groupSize,
    headersInRange,
    shownOrder,
    shownPosition,
    visibleInRange,
    type Layout
} from './masonryLayout';
import type { ImageSize } from './dimensionRegistry';
import type { ImageEntry } from '#lib/types/index.js';

const PARAMS = { columns: 3, columnWidth: 200, gap: 10 };

function makeImages(count: number, offset = 0): ImageEntry[] {
    return Array.from({ length: count }, (_, i) => ({
        path: `C:\\test\\${i + offset}.jpg`,
        name: `${i + offset}.jpg`,
        extension: 'jpg',
        size: 100,
        modified: 1000,
        created: 1000,
        isRaw: false,
        isArchive: false
    }));
}

/** Dimensions with a reproducible spread of aspect ratios. */
function makeSizes(images: ImageEntry[], skip: (index: number) => boolean = () => false) {
    const sizes = new Map<string, ImageSize>();
    images.forEach((image, i) => {
        if (skip(i)) return;
        sizes.set(image.path, { width: 100 + (i % 7) * 20, height: 60 + (i % 5) * 30 });
    });
    return sizes;
}

/**
 * Reference layout: the same algorithm without caching. The incremental result must match it for
 * any call history.
 */
function reference(
    images: ImageEntry[],
    sizes: ReadonlyMap<string, ImageSize>,
    { columns, columnWidth, gap } = PARAMS
) {
    const heights = new Array(columns).fill(0);
    const items = images.map((image, index) => {
        const dims = sizes.get(image.path);
        const height = dims ? Math.round(columnWidth / (dims.width / dims.height)) : columnWidth;

        let column = 0;
        for (let j = 1; j < columns; j++) {
            if (heights[j] < heights[column]) column = j;
        }

        const item = {
            path: image.path,
            index,
            x: column * (columnWidth + gap),
            y: heights[column],
            width: columnWidth,
            height
        };
        heights[column] += height + gap;
        return item;
    });

    return { items, totalHeight: Math.max(...heights) };
}

function asPlain(layout: Layout) {
    return {
        items: layout.items.map((item) => ({
            path: item.image.path,
            index: item.index,
            x: item.x,
            y: item.y,
            width: item.width,
            height: item.height
        })),
        totalHeight: layout.totalHeight
    };
}

describe('createMasonryLayout', () => {
    it('lays out like the reference implementation', () => {
        const images = makeImages(40);
        const sizes = makeSizes(images);

        const layout = createMasonryLayout().compute(images, sizes, PARAMS);

        expect(asPlain(layout)).toEqual(reference(images, sizes));
    });

    it('items without dimensions take a column-wide square', () => {
        const images = makeImages(4);
        const layout = createMasonryLayout().compute(images, new Map(), PARAMS);

        expect(layout.items.every((item) => item.height === PARAMS.columnWidth)).toBe(true);
    });

    it('appending to the tail matches a full recomputation', () => {
        const masonry = createMasonryLayout();
        const all = makeImages(1500);
        const sizes = makeSizes(all);

        for (let count = 200; count < all.length; count += 200) {
            masonry.compute(all.slice(0, count), sizes, PARAMS);
        }
        const incremental = masonry.compute(all, sizes, PARAMS);

        expect(asPlain(incremental)).toEqual(reference(all, sizes));
    });

    // Recompute resumes from the nearest height snapshot (step 512), so indices on both sides of
    // a snapshot take different paths.
    it.each([3, 700, 1300])('late dimensions of item %i rebuild the tail', (changed) => {
        const masonry = createMasonryLayout();
        const images = makeImages(1500);
        masonry.compute(
            images,
            makeSizes(images, (i) => i === changed),
            PARAMS
        );

        const full = makeSizes(images);
        const incremental = masonry.compute(images, full, PARAMS);

        expect(asPlain(incremental)).toEqual(reference(images, full));
    });

    // The first update of a list compares the prefix, later ones start at the reported paths.
    it('reported size changes of the same list rebuild the tail from the first one', () => {
        const masonry = createMasonryLayout();
        const images = makeImages(1500);
        const sizes = makeSizes(images);
        masonry.compute(images, sizes, PARAMS, null);

        for (const changed of [[1400, 1499], [700, 1300], [3]]) {
            const paths = changed.map((index) => images[index].path);
            paths.forEach((path) => sizes.set(path, { width: 300, height: 100 + changed[0] }));
            const incremental = masonry.compute(images, sizes, PARAMS, new Set(paths));

            expect(asPlain(incremental)).toEqual(reference(images, sizes));
        }
    });

    it('an empty report on the same list keeps the result', () => {
        const masonry = createMasonryLayout();
        const images = makeImages(30);
        const sizes = makeSizes(images);
        const first = masonry.compute(images, sizes, PARAMS, null);
        masonry.compute(images, sizes, PARAMS, new Set());

        expect(masonry.compute(images, sizes, PARAMS, new Set())).toBe(first);
    });

    it('changing the column count or width resets the cache', () => {
        const masonry = createMasonryLayout();
        const images = makeImages(60);
        const sizes = makeSizes(images);
        masonry.compute(images, sizes, PARAMS);

        const wider = { columns: 5, columnWidth: 150, gap: 8 };
        const layout = masonry.compute(images, sizes, wider);

        expect(asPlain(layout)).toEqual(reference(images, sizes, wider));
    });

    it('removing a file from the middle matches a full recomputation', () => {
        const masonry = createMasonryLayout();
        const images = makeImages(50);
        const sizes = makeSizes(images);
        masonry.compute(images, sizes, PARAMS);

        const without = images.filter((_, i) => i !== 10);
        const layout = masonry.compute(without, sizes, PARAMS);

        expect(asPlain(layout)).toEqual(reference(without, sizes));
    });

    it('a repeated call with the same input returns the same result', () => {
        const masonry = createMasonryLayout();
        const images = makeImages(30);
        const sizes = makeSizes(images);

        const first = masonry.compute(images, sizes, PARAMS);
        // A new array with the same entries, as the gallery filter produces.
        const second = masonry.compute([...images], sizes, PARAMS);

        expect(second).toBe(first);
    });

    it('reset forces everything to be recomputed', () => {
        const masonry = createMasonryLayout();
        const images = makeImages(20);
        const sizes = makeSizes(images);

        const first = masonry.compute(images, sizes, PARAMS);
        masonry.reset();
        const second = masonry.compute(images, sizes, PARAMS);

        expect(second).not.toBe(first);
        expect(asPlain(second)).toEqual(reference(images, sizes));
    });

    it('an empty list and zero columns give an empty layout', () => {
        const masonry = createMasonryLayout();

        expect(masonry.compute([], new Map(), PARAMS).items).toEqual([]);
        expect(masonry.compute(makeImages(3), new Map(), { ...PARAMS, columns: 0 }).items).toEqual(
            []
        );
    });
});

describe('visibleInRange', () => {
    function naiveVisible(layout: Layout, top: number, bottom: number) {
        return layout.items
            .filter((item) => item.y + item.height > top && item.y < bottom)
            .sort((a, b) => a.y - b.y)
            .map((item) => item.image.path);
    }

    it('matches brute-force enumeration on any window', () => {
        const images = makeImages(300);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout().compute(images, sizes, PARAMS);

        for (const top of [0, 137, 800, 2500, layout.totalHeight - 50, layout.totalHeight + 500]) {
            const bottom = top + 700;
            expect(visibleInRange(layout, top, bottom).map((i) => i.image.path)).toEqual(
                naiveVisible(layout, top, bottom)
            );
        }
    });

    it('includes an item that crosses the top edge', () => {
        const images = makeImages(30);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout().compute(images, sizes, PARAMS);

        const tall = layout.items[0];
        const top = tall.y + Math.floor(tall.height / 2);

        expect(visibleInRange(layout, top, top + 10)).toContain(tall);
    });

    it('an empty layout yields no visible items', () => {
        const layout = createMasonryLayout().compute([], new Map(), PARAMS);

        expect(visibleInRange(layout, 0, 1000)).toEqual([]);
    });
});

describe('group header bands', () => {
    const HEADER = 44;

    /** One key per item: three consecutive groups of 4, 3 and 5. */
    function keys(): string[] {
        return [...Array(4).fill('today'), ...Array(3).fill('yesterday'), ...Array(5).fill('old')];
    }

    it('one is created per group and sits on its first item', () => {
        const images = makeImages(12);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout().compute(images, sizes, {
            ...PARAMS,
            groupKeys: keys(),
            headerHeight: HEADER
        });

        expect(layout.headers.map((h) => [h.key, h.index])).toEqual([
            ['today', 0],
            ['yesterday', 4],
            ['old', 7]
        ]);
    });

    it('a group starts below the whole previous one', () => {
        const images = makeImages(12);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout().compute(images, sizes, {
            ...PARAMS,
            groupKeys: keys(),
            headerHeight: HEADER
        });

        for (const header of layout.headers) {
            const before = layout.items.filter((item) => item.index < header.index);
            const after = layout.items.filter((item) => item.index >= header.index);

            const lowestBefore = Math.max(0, ...before.map((item) => item.y + item.height));
            const highestAfter = Math.min(...after.map((item) => item.y));

            expect(header.y).toBeGreaterThanOrEqual(lowestBefore);
            expect(highestAfter).toBeGreaterThanOrEqual(header.y + HEADER);
        }
    });

    // The incremental cache must also compare group keys, not only dimensions.
    it('are recomputed when an item changes group', () => {
        const images = makeImages(12);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout();

        layout.compute(images, sizes, { ...PARAMS, groupKeys: keys(), headerHeight: HEADER });

        const moved = keys();
        moved[4] = 'today';
        const after = layout.compute(images, sizes, {
            ...PARAMS,
            groupKeys: moved,
            headerHeight: HEADER
        });

        expect(after.headers.map((h) => h.index)).toEqual([0, 5, 7]);
        expect(after.items.map((item) => item.y)).toEqual(
            createMasonryLayout()
                .compute(images, sizes, { ...PARAMS, groupKeys: moved, headerHeight: HEADER })
                .items.map((item) => item.y)
        );
    });

    it('the group count is derived from the next header and grows on append', () => {
        const images = makeImages(12);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout();
        const first = layout.compute(images, sizes, {
            ...PARAMS,
            groupKeys: keys(),
            headerHeight: HEADER
        });

        expect(first.headers.map((header) => groupSize(first, header))).toEqual([4, 3, 5]);

        const more = [...images, ...makeImages(2, 12)];
        const appended = layout.compute(more, makeSizes(more), {
            ...PARAMS,
            groupKeys: [...keys(), 'old', 'old'],
            headerHeight: HEADER
        });

        expect(appended.headers.map((header) => groupSize(appended, header))).toEqual([4, 3, 7]);
    });

    it('the layout stays the same without a header height', () => {
        const images = makeImages(12);
        const sizes = makeSizes(images);
        const plain = createMasonryLayout().compute(images, sizes, PARAMS);
        const grouped = createMasonryLayout().compute(images, sizes, {
            ...PARAMS,
            groupKeys: keys(),
            headerHeight: 0
        });

        expect(grouped.headers).toEqual([]);
        expect(grouped.items.map((item) => item.y)).toEqual(plain.items.map((item) => item.y));
    });

    it('only headers that intersect the range are included', () => {
        const images = makeImages(12);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout().compute(images, sizes, {
            ...PARAMS,
            groupKeys: keys(),
            headerHeight: HEADER
        });

        const second = layout.headers[1];

        expect(headersInRange(layout, second.y, second.y + 1)).toEqual([second]);
        expect(headersInRange(layout, second.y + HEADER, second.y + HEADER + 1)).not.toContain(
            second
        );
    });

    it('a collapsed group leaves one band with the full file count', () => {
        const images = makeImages(12);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout().compute(images, sizes, {
            ...PARAMS,
            groupKeys: keys(),
            headerHeight: HEADER,
            collapsed: new Set(['yesterday'])
        });
        const [, yesterday, old] = layout.headers;

        expect(layout.headers.map((header) => header.collapsed)).toEqual([false, true, false]);
        expect(layout.headers.map((header) => groupSize(layout, header))).toEqual([4, 3, 5]);
        expect(old.y).toBe(yesterday.y + HEADER);
        expect(
            visibleInRange(layout, 0, layout.totalHeight).map((item) => item.index)
        ).not.toContain(yesterday.index);
        expect(layout.items.filter((item) => item.hidden).map((item) => item.index)).toEqual([
            4, 5, 6
        ]);
    });

    it('there are no collapsed groups without a header height', () => {
        const images = makeImages(12);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout().compute(images, sizes, {
            ...PARAMS,
            groupKeys: keys(),
            headerHeight: 0,
            collapsed: new Set(['yesterday'])
        });

        expect(layout.items.some((item) => item.hidden)).toBe(false);
        expect(asPlain(layout)).toEqual(reference(images, sizes));
    });

    describe('collapsing during incremental recomputation', () => {
        const images = makeImages(1500);
        const sizes = makeSizes(images);
        /** Groups of 100 items: `group-5` crosses the height snapshot at 512. */
        const groupKeys = images.map((_, i) => `group-${Math.floor(i / 100)}`);
        const params = (collapsed: ReadonlySet<string>) => ({
            ...PARAMS,
            groupKeys,
            headerHeight: HEADER,
            collapsed
        });

        it.each(['group-0', 'group-5', 'group-14'])(
            'collapsing and expanding %s match a full recomputation',
            (key) => {
                const masonry = createMasonryLayout();
                masonry.compute(images, sizes, params(new Set()));

                const collapsed = masonry.compute(images, sizes, params(new Set([key])));
                expect(collapsed).toEqual(
                    createMasonryLayout().compute(images, sizes, params(new Set([key])))
                );

                const expanded = masonry.compute(images, sizes, params(new Set()));
                expect(expanded).toEqual(
                    createMasonryLayout().compute(images, sizes, params(new Set()))
                );
            }
        );

        it('appending to a collapsed group matches a full recomputation', () => {
            const masonry = createMasonryLayout();
            const collapsed = new Set(['group-5']);

            for (let count = 150; count < images.length; count += 150) {
                masonry.compute(images.slice(0, count), sizes, params(collapsed));
            }
            const incremental = masonry.compute(images, sizes, params(collapsed));

            expect(incremental).toEqual(
                createMasonryLayout().compute(images, sizes, params(collapsed))
            );
        });
    });

    it('the range matches brute-force enumeration at band boundaries too', () => {
        const images = makeImages(200);
        const sizes = makeSizes(images);
        const layout = createMasonryLayout().compute(images, sizes, {
            ...PARAMS,
            groupKeys: images.map((_, i) => `group-${Math.floor(i / 3)}`),
            headerHeight: HEADER
        });
        const naive = (top: number, bottom: number) =>
            layout.headers.filter((header) => header.y < bottom && header.y + header.height > top);

        const edges = layout.headers.flatMap((header) => [header.y, header.y + HEADER]);
        for (const top of [-500, 0, ...edges, layout.totalHeight + 100]) {
            for (const bottom of [top, top + 1, top + HEADER, top + 600]) {
                expect(headersInRange(layout, top, bottom)).toEqual(naive(top, bottom));
            }
        }
    });
});

describe('shownOrder', () => {
    const paths = ['a', 'b', 'c', 'd', 'e'];
    const groupKeys = ['x', 'x', 'y', 'y', 'z'];

    it('returns the same list without collapsed groups', () => {
        const order = shownOrder(paths, groupKeys, new Set());

        expect(order.paths).toBe(paths);
        expect(shownPosition(order, 3)).toBe(3);
    });

    it('skips collapsed groups and translates layout indices', () => {
        const order = shownOrder(paths, groupKeys, new Set(['y']));

        expect(order.paths).toEqual(['a', 'b', 'e']);
        expect(order.indices).toEqual([0, 1, 4]);
        expect([0, 1, 2, 3, 4].map((index) => shownPosition(order, index))).toEqual([
            0, 1, -1, -1, 2
        ]);
    });
});
