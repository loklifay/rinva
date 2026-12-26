import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ListingEvent } from '#lib/services/tauri/index.js';
import { pathKey } from '#lib/paths.js';

vi.mock('#lib/services/tauri/index.js', () => ({
    listImages: vi.fn().mockResolvedValue([]),
    listImagesStreaming: vi.fn().mockResolvedValue(undefined),
    cancelBatches: vi.fn().mockResolvedValue(undefined),
    entriesForPaths: vi.fn().mockResolvedValue([]),
    probeListingPaths: vi.fn().mockResolvedValue({ entries: [], folders: [], uncertain: false }),
    getDirectoryFromFile: vi.fn().mockResolvedValue('C:\\test'),
    getNaturalNameOrder: vi.fn().mockResolvedValue([]),
    getSupportedExtensions: vi.fn().mockResolvedValue([]),
    getArchiveExtensions: vi.fn().mockResolvedValue(['zip', 'cbz']),
    listArchiveImages: vi.fn().mockResolvedValue([]),
    getTypeNames: vi.fn().mockResolvedValue([]),
    startWatching: vi.fn().mockResolvedValue(undefined),
    stopWatching: vi.fn().mockResolvedValue(undefined),
    checkDirectoryAccessible: vi.fn().mockResolvedValue(true),
    isDirectory: vi.fn().mockResolvedValue(false),
    getMarks: vi.fn().mockResolvedValue({ rating: 0, label: null }),
    getMarksBatch: vi.fn().mockResolvedValue([]),
    setMark: vi.fn().mockResolvedValue(undefined),
    NO_MARKS: { rating: 0, label: null },
    getCaptureDatesBatch: vi.fn().mockResolvedValue([]),
    saveSettings: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn().mockResolvedValue(() => {})
}));

vi.mock('#lib/services/thumbnail-cache.js', () => ({
    clearThumbnailCache: vi.fn(),
    removeFromThumbnailCache: vi.fn(),
    retainThumbUrl: vi.fn(),
    releaseThumbUrl: vi.fn()
}));

vi.mock('#lib/stores/toast.svelte.js', () => ({
    toast: { error: vi.fn(), success: vi.fn(), info: vi.fn(), warning: vi.fn() }
}));

vi.mock('#lib/i18n/index.js', () => ({
    t: {
        subscribe: vi.fn((cb: (v: unknown) => void) => {
            cb((k: string) => k);
            return () => {};
        })
    }
}));

vi.mock('svelte/store', () => ({
    get: vi.fn(() => (k: string) => k)
}));

const sampleImages = [
    {
        path: 'C:\\test\\a.png',
        name: 'a.png',
        extension: 'png',
        size: 100,
        modified: 1000,
        created: 4000,
        isRaw: false,
        isArchive: false
    },
    {
        path: 'C:\\test\\b.jpg',
        name: 'b.jpg',
        extension: 'jpg',
        size: 200,
        modified: 2000,
        created: 100,
        isRaw: false,
        isArchive: false
    },
    {
        path: 'C:\\test\\c.gif',
        name: 'c.gif',
        extension: 'gif',
        size: 50,
        modified: 500,
        created: 2500,
        isRaw: false,
        isArchive: false
    },
    {
        path: 'C:\\test\\d.webp',
        name: 'd.webp',
        extension: 'webp',
        size: 300,
        modified: 3000,
        created: 1200,
        isRaw: false,
        isArchive: false
    },
    {
        path: 'C:\\test\\e.bmp',
        name: 'e.bmp',
        extension: 'bmp',
        size: 150,
        modified: 1500,
        created: 700,
        isRaw: false,
        isArchive: false
    }
];

/** The full listing and the targeted reply see the same disk; each reply returns fresh objects, as after IPC. */
async function mockDisk(images: typeof sampleImages, folders: string[] = []) {
    const tauri = await import('#lib/services/tauri/index.js');
    vi.mocked(tauri.listImages).mockImplementation(async () =>
        images.map((image) => ({ ...image }))
    );
    vi.mocked(tauri.probeListingPaths).mockImplementation(async (_directory, _recursive, paths) => {
        const keys = new Set(paths.map(pathKey));
        return {
            entries: images
                .filter((image) => keys.has(pathKey(image.path)))
                .map((image) => ({ ...image })),
            folders: folders.filter((folder) => keys.has(pathKey(folder))),
            uncertain: false
        };
    });
    return tauri;
}

describe('galleryStore', () => {
    let galleryStore: (typeof import('./gallery.svelte'))['galleryStore'];

    beforeEach(async () => {
        vi.resetModules();
        const mod = await import('./gallery.svelte');
        galleryStore = mod.galleryStore;

        galleryStore.state.images = [...sampleImages];
        galleryStore.state.totalCount = sampleImages.length;
        galleryStore.state.currentIndex = 0;
        galleryStore.state.directory = 'C:\\test';
    });

    describe('navigation', () => {
        it('next() advances index', () => {
            galleryStore.next();
            expect(galleryStore.state.currentIndex).toBe(1);
        });

        it('next() loops to start when at end', () => {
            galleryStore.state.currentIndex = 4;
            galleryStore.next(true);
            expect(galleryStore.state.currentIndex).toBe(0);
        });

        it('next() does not loop when loop=false', () => {
            galleryStore.state.currentIndex = 4;
            galleryStore.next(false);
            expect(galleryStore.state.currentIndex).toBe(4);
        });

        it('prev() decrements index', () => {
            galleryStore.state.currentIndex = 3;
            galleryStore.prev();
            expect(galleryStore.state.currentIndex).toBe(2);
        });

        it('prev() loops to end when at start', () => {
            galleryStore.state.currentIndex = 0;
            galleryStore.prev(true);
            expect(galleryStore.state.currentIndex).toBe(4);
        });

        it('prev() does not loop when loop=false', () => {
            galleryStore.state.currentIndex = 0;
            galleryStore.prev(false);
            expect(galleryStore.state.currentIndex).toBe(0);
        });

        it('goTo() sets exact index', () => {
            galleryStore.goTo(3);
            expect(galleryStore.state.currentIndex).toBe(3);
        });

        it('goTo() ignores out-of-range index', () => {
            galleryStore.goTo(99);
            expect(galleryStore.state.currentIndex).toBe(0);
            galleryStore.goTo(-1);
            expect(galleryStore.state.currentIndex).toBe(0);
        });

        it('goToPath() moves to the file with that path', () => {
            expect(galleryStore.goToPath('C:\\test\\d.webp')).toBe(true);
            expect(galleryStore.state.currentIndex).toBe(3);
        });

        it('goToPath() ignores an unknown path', () => {
            expect(galleryStore.goToPath('C:\\test\\missing.png')).toBe(false);
            expect(galleryStore.state.currentIndex).toBe(0);
        });

        it('goToFirst() sets index to 0', () => {
            galleryStore.state.currentIndex = 3;
            galleryStore.goToFirst();
            expect(galleryStore.state.currentIndex).toBe(0);
        });

        it('goToLast() sets index to last', () => {
            galleryStore.goToLast();
            expect(galleryStore.state.currentIndex).toBe(4);
        });
    });

    describe('names that differ only in case', () => {
        const upper = { ...sampleImages[0], path: 'C:\\test\\A.png', name: 'A.png' };

        it('an opened file lands on its exact spelling, not on the first folded match', async () => {
            galleryStore.state.images = [upper, ...sampleImages];

            expect(await galleryStore.navigateToFile('C:\\test\\a.png')).toBe(true);
            expect(galleryStore.currentImage?.path).toBe('C:\\test\\a.png');
        });

        it('another spelling is accepted when only one file matches it', async () => {
            expect(await galleryStore.navigateToFile('c:\\TEST\\D.WEBP')).toBe(true);
            expect(galleryStore.currentImage?.path).toBe('C:\\test\\d.webp');
        });

        it('another spelling matching two files reopens the folder instead of guessing', async () => {
            galleryStore.state.images = [upper, ...sampleImages];

            expect(await galleryStore.navigateToFile('C:\\test\\A.PNG')).toBe(false);
        });
    });

    describe('currentImage', () => {
        it('returns image at currentIndex', () => {
            galleryStore.state.currentIndex = 2;
            expect(galleryStore.currentImage?.name).toBe('c.gif');
        });

        it('returns null for empty gallery', () => {
            galleryStore.state.images = [];
            expect(galleryStore.currentImage).toBeNull();
        });
    });

    describe('hasNext / hasPrev', () => {
        it('hasNext true when not at end', () => {
            galleryStore.state.currentIndex = 0;
            expect(galleryStore.hasNext).toBe(true);
        });

        it('hasNext false at last image', () => {
            galleryStore.state.currentIndex = 4;
            expect(galleryStore.hasNext).toBe(false);
        });

        it('hasPrev false at first image', () => {
            galleryStore.state.currentIndex = 0;
            expect(galleryStore.hasPrev).toBe(false);
        });

        it('hasPrev true when not at start', () => {
            galleryStore.state.currentIndex = 2;
            expect(galleryStore.hasPrev).toBe(true);
        });
    });

    describe('type filtering', () => {
        function include(...types: string[]) {
            galleryStore.setTypeFilter({ mode: 'include', types: new Set(types) });
        }

        it('next() skips filtered-out files', () => {
            include('png', 'gif');
            galleryStore.next();
            expect(galleryStore.currentImage?.name).toBe('c.gif');
        });

        it('prev() skips filtered-out files', () => {
            include('png', 'gif');
            galleryStore.state.currentIndex = 2;
            galleryStore.prev();
            expect(galleryStore.currentImage?.name).toBe('a.png');
        });

        it('next() wraps around the filtered files, not the folder', () => {
            include('png', 'gif');
            galleryStore.state.currentIndex = 2;
            galleryStore.next(true);
            expect(galleryStore.currentImage?.name).toBe('a.png');
        });

        it('hasNext is false when only filtered-out files follow', () => {
            include('png', 'gif');
            galleryStore.state.currentIndex = 2;
            expect(galleryStore.hasNext).toBe(false);
            expect(galleryStore.hasPrev).toBe(true);
        });

        it('an exclusion set keeps everything else', () => {
            galleryStore.setTypeFilter({ mode: 'exclude', types: new Set(['png']) });
            galleryStore.next();
            expect(galleryStore.currentImage?.name).toBe('b.jpg');
        });

        it('goToFirst and goToLast land on the edges of the filtered set', () => {
            include('jpg', 'webp');
            galleryStore.goToLast();
            expect(galleryStore.currentImage?.name).toBe('d.webp');
            galleryStore.goToFirst();
            expect(galleryStore.currentImage?.name).toBe('b.jpg');
        });

        it('keeps a filtered-out current file open', () => {
            galleryStore.state.currentIndex = 1;
            include('png', 'gif');

            expect(galleryStore.currentImage?.name).toBe('b.jpg');
            expect(galleryStore.navigable).toEqual({ position: 0, count: 2 });

            galleryStore.next(false);
            expect(galleryStore.currentImage?.name).toBe('c.gif');
        });

        it('the counter counts the filtered files', () => {
            include('png', 'gif');
            galleryStore.state.currentIndex = 2;
            expect(galleryStore.navigable).toEqual({ position: 2, count: 2 });
        });

        it('filters the list once per list or filter change, not per step', () => {
            include('png', 'gif');
            const filtered = galleryStore.navigableImages;

            galleryStore.next();
            expect(galleryStore.navigableImages).toBe(filtered);
            expect(galleryStore.navigable).toEqual({ position: 2, count: 2 });

            include('png');
            expect(galleryStore.navigableImages).not.toBe(filtered);
            expect(galleryStore.navigable).toEqual({ position: 0, count: 1 });
        });

        it('is reset by opening another folder', async () => {
            const { listImagesStreaming } = await import('#lib/services/tauri/index.js');
            vi.mocked(listImagesStreaming).mockResolvedValue(0);
            include('png');

            await galleryStore.openDirectory('C:\\other');

            expect(galleryStore.state.typeFilter.types.size).toBe(0);
        });
    });

    describe('removeImage', () => {
        it('removes image and adjusts count', () => {
            galleryStore.removeImage('C:\\test\\b.jpg');
            expect(galleryStore.state.images.length).toBe(4);
            expect(galleryStore.state.totalCount).toBe(4);
        });

        it('keeps the current file when an image before it is removed', () => {
            galleryStore.state.currentIndex = 3;
            galleryStore.removeImage('C:\\test\\a.png');
            expect(galleryStore.state.currentIndex).toBe(2);
            expect(galleryStore.currentImage?.name).toBe('d.webp');
        });

        it('several images removed at once keep the current file or move to its successor', () => {
            galleryStore.state.currentIndex = 3;
            const [a, b, , d] = sampleImages.map((image) => image.path);

            galleryStore.removeImages(new Set([a, b]));
            expect(galleryStore.currentImage?.name).toBe('d.webp');

            galleryStore.removeImages(new Set([d]));
            expect(galleryStore.currentImage?.name).toBe('e.bmp');
            expect(galleryStore.state.totalCount).toBe(2);
        });

        it('clamps currentIndex when removing last image', () => {
            galleryStore.state.currentIndex = 4;
            galleryStore.removeImage('C:\\test\\e.bmp');
            expect(galleryStore.state.currentIndex).toBe(3);
        });

        describe('the browsing direction picks the replacement', () => {
            it('a series of deletions after prev() keeps moving back', () => {
                galleryStore.state.currentIndex = 4;
                galleryStore.prev();

                galleryStore.removeImage('C:\\test\\d.webp');
                expect(galleryStore.currentImage?.name).toBe('c.gif');

                galleryStore.removeImage('C:\\test\\c.gif');
                expect(galleryStore.currentImage?.name).toBe('b.jpg');
            });

            it('next() after prev() turns it forward again', () => {
                galleryStore.state.currentIndex = 2;
                galleryStore.prev();
                galleryStore.next();

                galleryStore.removeImage('C:\\test\\c.gif');

                expect(galleryStore.currentImage?.name).toBe('d.webp');
            });

            it('a jump to a file resets it to forward', () => {
                galleryStore.state.currentIndex = 4;
                galleryStore.prev();
                galleryStore.goToPath('C:\\test\\c.gif');

                galleryStore.removeImage('C:\\test\\c.gif');

                expect(galleryStore.currentImage?.name).toBe('d.webp');
            });

            it('opening another folder resets it to forward', async () => {
                galleryStore.state.currentIndex = 4;
                galleryStore.prev();
                await galleryStore.openDirectory('C:\\test');
                galleryStore.state.images = [...sampleImages];
                galleryStore.state.currentIndex = 2;

                galleryStore.removeImage('C:\\test\\c.gif');

                expect(galleryStore.currentImage?.name).toBe('d.webp');
            });

            it('at the start after prev() the next image is shown', () => {
                galleryStore.state.currentIndex = 1;
                galleryStore.prev();

                galleryStore.removeImage('C:\\test\\a.png');

                expect(galleryStore.currentImage?.name).toBe('b.jpg');
            });

            it('a file deleted outside the app follows it too', async () => {
                galleryStore.state.currentIndex = 3;
                galleryStore.prev();
                await mockDisk(sampleImages.filter((image) => image.name !== 'c.gif'));

                await galleryStore.syncDirectory();

                expect(galleryStore.currentImage?.name).toBe('b.jpg');
            });
        });

        describe('an archive next to the removed image is skipped', () => {
            const archive = {
                ...sampleImages[0],
                path: 'C:\\test\\vol1.cbz',
                name: 'vol1.cbz',
                extension: 'cbz',
                isArchive: true
            };

            it('moving forward', () => {
                galleryStore.state.images = [sampleImages[0], archive, sampleImages[1]];
                galleryStore.state.currentIndex = 0;

                galleryStore.removeImage('C:\\test\\a.png');

                expect(galleryStore.currentImage?.name).toBe('b.jpg');
            });

            it('moving back from the end', () => {
                galleryStore.state.images = [sampleImages[0], archive, sampleImages[1]];
                galleryStore.state.currentIndex = 2;

                galleryStore.removeImage('C:\\test\\b.jpg');

                expect(galleryStore.currentImage?.name).toBe('a.png');
            });

            it('leaving no image to show when only archives remain', () => {
                galleryStore.state.images = [archive, sampleImages[0]];
                galleryStore.state.currentIndex = 1;

                galleryStore.removeImage('C:\\test\\a.png');

                expect(galleryStore.currentImage).toBeNull();
            });
        });

        describe('a restored image', () => {
            async function restore(...names: string[]) {
                const listed = [...galleryStore.state.images.map((image) => image.name), ...names];
                await mockDisk(sampleImages.filter((image) => listed.includes(image.name)));
                const paths = names.map((name) => `C:\\test\\${name}`);
                await galleryStore.syncOwnWrites(paths);
                galleryStore.returnToRestored(paths);
            }

            it('is shown again and keeps the browsing direction', async () => {
                galleryStore.state.currentIndex = 3;
                galleryStore.prev();
                galleryStore.removeImage('C:\\test\\c.gif');

                await restore('c.gif');
                expect(galleryStore.currentImage?.name).toBe('c.gif');

                galleryStore.removeImage('C:\\test\\c.gif');
                expect(galleryStore.currentImage?.name).toBe('b.jpg');
            });

            it('does not pull the viewer from a file opened since', async () => {
                galleryStore.state.currentIndex = 2;
                galleryStore.removeImage('C:\\test\\c.gif');
                galleryStore.goToFirst();

                await restore('c.gif');

                expect(galleryStore.state.images).toHaveLength(5);
                expect(galleryStore.currentImage?.name).toBe('a.png');
            });

            it('from a series is shown whichever deletion is undone first', async () => {
                galleryStore.state.currentIndex = 1;
                galleryStore.removeImage('C:\\test\\b.jpg');
                galleryStore.removeImage('C:\\test\\c.gif');

                await restore('b.jpg');

                expect(galleryStore.currentImage?.name).toBe('b.jpg');
            });

            it('of a batch that is shown is the one open before it', async () => {
                galleryStore.state.currentIndex = 1;
                galleryStore.removeImage('C:\\test\\b.jpg');
                galleryStore.removeImage('C:\\test\\c.gif');

                await restore('b.jpg', 'c.gif');

                expect(galleryStore.currentImage?.name).toBe('b.jpg');
            });

            it('is awaited while another reconcile runs', async () => {
                galleryStore.state.currentIndex = 2;
                galleryStore.removeImage('C:\\test\\c.gif');
                await mockDisk(galleryStore.state.images);
                void galleryStore.syncDirectory();
                await mockDisk(sampleImages);

                await galleryStore.syncOwnWrites(['C:\\test\\c.gif']);

                expect(galleryStore.state.images.map((image) => image.name)).toContain('c.gif');
            });

            it('is shown again after the file shown in its place changed the case of its name', async () => {
                galleryStore.state.currentIndex = 4;
                galleryStore.removeImage('C:\\test\\e.bmp');
                const recased = { ...sampleImages[3], path: 'C:\\test\\D.webp', name: 'D.webp' };
                await mockDisk([...sampleImages.slice(0, 3), recased]);
                await galleryStore.syncDirectory(['C:\\test\\d.webp', 'C:\\test\\D.webp']);
                expect(galleryStore.currentImage?.name).toBe('D.webp');
                await mockDisk([...sampleImages.slice(0, 3), recased, sampleImages[4]]);
                await galleryStore.syncOwnWrites(['C:\\test\\e.bmp']);

                galleryStore.returnToRestored(['C:\\test\\e.bmp']);

                expect(galleryStore.currentImage?.name).toBe('e.bmp');
            });

            it('is found under another spelling of its path', async () => {
                galleryStore.state.currentIndex = 2;
                galleryStore.removeImage('C:\\test\\c.gif');
                await mockDisk(sampleImages);
                await galleryStore.syncOwnWrites(['C:\\test\\c.gif']);

                galleryStore.returnToRestored(['c:\\Test\\C.gif']);

                expect(galleryStore.currentImage?.name).toBe('c.gif');
            });

            it('is told from a neighbour whose name differs only in case', async () => {
                const upper = { ...sampleImages[0], path: 'C:\\test\\A.png', name: 'A.png' };
                galleryStore.state.images = [upper, sampleImages[0], sampleImages[1]];
                galleryStore.removeImage(upper.path);
                expect(galleryStore.currentImage?.name).toBe('a.png');
                galleryStore.removeImage(sampleImages[0].path);
                await mockDisk([upper, sampleImages[0], sampleImages[1]]);
                await galleryStore.syncDirectory();

                galleryStore.returnToRestored([upper.path]);

                expect(galleryStore.currentImage?.name).toBe('A.png');
            });
        });

        it.each([
            [
                'deleted in the app',
                async (path: string) => {
                    await mockDisk(sampleImages);
                    galleryStore.removeImage(path);
                }
            ],
            [
                'found missing by a full reconcile',
                async (path: string) => {
                    await mockDisk(sampleImages.filter((image) => image.path !== path));
                    await galleryStore.syncDirectory();
                }
            ],
            [
                'found missing by a targeted reconcile',
                async (path: string) => {
                    await mockDisk(sampleImages.filter((image) => image.path !== path));
                    await galleryStore.syncDirectory([path]);
                }
            ]
        ])(
            'nothing cached of a file %s is left for a new file of that name',
            async (_way, remove) => {
                const cache = await import('#lib/services/thumbnail-cache.js');
                const tauri = await import('#lib/services/tauri/index.js');
                const { galleryCache } = await import('./galleryCache.svelte');
                const { imageStore } = await import('./image.svelte');
                const { marksStore } = await import('./marks.svelte');
                const path = 'C:\\test\\b.jpg';
                const invalidateCache = vi.spyOn(imageStore, 'invalidateCache');
                galleryCache.deliver(path, 'blob:old', 256);
                vi.mocked(tauri.getMarks).mockResolvedValueOnce({ rating: 3, label: null });
                await marksStore.ensure(path);
                vi.mocked(tauri.getMarks).mockClear();
                vi.mocked(cache.removeFromThumbnailCache).mockClear();

                await remove(path);

                expect(galleryStore.state.images.map((image) => image.path)).not.toContain(path);
                expect(cache.removeFromThumbnailCache).toHaveBeenCalledWith(path);
                expect(galleryCache.thumbnails.has(path)).toBe(false);
                expect(invalidateCache).toHaveBeenCalledWith(path);
                expect(marksStore.of(path).rating).toBe(0);
                expect(tauri.getMarks).not.toHaveBeenCalled();
            }
        );

        it('no-op for non-existent path', () => {
            galleryStore.removeImage('C:\\nonexistent.png');
            expect(galleryStore.state.images.length).toBe(5);
        });
    });

    describe('syncDirectory', () => {
        const mockListing = mockDisk;

        it('drops files that disappeared from disk', async () => {
            await mockListing(sampleImages.filter((img) => img.name !== 'c.gif'));

            await galleryStore.syncDirectory();

            expect(galleryStore.state.images.map((i) => i.name)).toEqual([
                'a.png',
                'b.jpg',
                'd.webp',
                'e.bmp'
            ]);
            expect(galleryStore.state.totalCount).toBe(4);
        });

        it('picks up files that appeared on disk', async () => {
            const added = {
                path: 'C:\\test\\f.png',
                name: 'f.png',
                extension: 'png',
                size: 400,
                modified: 4000,
                created: 4000,
                isRaw: false,
                isArchive: false
            };
            await mockListing([...sampleImages, added]);

            await galleryStore.syncDirectory();

            expect(galleryStore.state.images.map((i) => i.name)).toEqual([
                'a.png',
                'b.jpg',
                'c.gif',
                'd.webp',
                'e.bmp',
                'f.png'
            ]);
        });

        it('keeps currentIndex on the same file when neighbours change', async () => {
            galleryStore.state.currentIndex = 3;
            await mockListing(sampleImages.filter((img) => img.name !== 'a.png'));

            await galleryStore.syncDirectory();

            expect(galleryStore.currentImage?.name).toBe('d.webp');
            expect(galleryStore.state.currentIndex).toBe(2);
        });

        it('falls back to the file taking the freed position when current one is gone', async () => {
            galleryStore.state.currentIndex = 2;
            await mockListing(sampleImages.filter((img) => img.name !== 'c.gif'));

            await galleryStore.syncDirectory();

            expect(galleryStore.currentImage?.name).toBe('d.webp');
        });

        it('skips an archive taking the freed position', async () => {
            const archive = {
                ...sampleImages[2],
                path: 'C:\\test\\czz.cbz',
                name: 'czz.cbz',
                extension: 'cbz',
                isArchive: true
            };
            await mockListing([...sampleImages, archive]);
            await galleryStore.syncDirectory();
            galleryStore.state.currentIndex = 2;
            await mockListing([...sampleImages.filter((img) => img.name !== 'c.gif'), archive]);

            await galleryStore.syncDirectory();

            expect(galleryStore.state.images[2].name).toBe('czz.cbz');
            expect(galleryStore.currentImage?.name).toBe('d.webp');
        });

        it('leaves state untouched when nothing changed', async () => {
            const before = galleryStore.state.images;
            await mockListing(sampleImages);

            await galleryStore.syncDirectory();

            expect(galleryStore.state.images).toBe(before);
            expect(galleryStore.state.loading).toBe(false);
        });

        it('drops cached preview of a file rewritten on disk', async () => {
            const cache = await import('#lib/services/thumbnail-cache.js');
            vi.mocked(cache.removeFromThumbnailCache).mockClear();

            await mockListing(
                sampleImages.map((img) =>
                    img.name === 'b.jpg' ? { ...img, size: 999, modified: 9000 } : img
                )
            );

            await galleryStore.syncDirectory();

            expect(cache.removeFromThumbnailCache).toHaveBeenCalledWith('C:\\test\\b.jpg');
            expect(galleryStore.state.images[1].size).toBe(999);
        });

        it('takes a new creation date without dropping the cached preview', async () => {
            const cache = await import('#lib/services/thumbnail-cache.js');
            const { galleryCache } = await import('./galleryCache.svelte');
            const path = 'C:\\test\\b.jpg';
            galleryCache.deliver(path, 'blob:old', 256);
            vi.mocked(cache.removeFromThumbnailCache).mockClear();

            await mockListing(
                sampleImages.map((img) => (img.path === path ? { ...img, created: 9000 } : img))
            );
            await galleryStore.syncDirectory();

            expect(galleryStore.state.images.find((img) => img.path === path)?.created).toBe(9000);
            expect(cache.removeFromThumbnailCache).not.toHaveBeenCalled();
            expect(galleryCache.isDelivered(path, 256)).toBe(true);
        });

        it('keeps the tile picture of a rewritten file until a new one arrives', async () => {
            const { galleryCache } = await import('./galleryCache.svelte');
            const path = 'C:\\test\\b.jpg';
            galleryCache.deliver(path, 'blob:old', 256);
            const before = galleryCache.staleVersion;

            await mockListing(
                sampleImages.map((img) => (img.path === path ? { ...img, modified: 9000 } : img))
            );
            await galleryStore.syncDirectory([path]);

            expect(galleryCache.thumbnails.get(path)?.data).toBe('blob:old');
            expect(galleryCache.isDelivered(path, 256)).toBe(false);
            expect(galleryCache.staleVersion).toBeGreaterThan(before);
        });

        it('stops trusting the dimensions of a rewritten file', async () => {
            const { galleryCache } = await import('./galleryCache.svelte');
            const path = 'C:\\test\\b.jpg';
            galleryCache.dimensions.setPrecise(path, 1080, 1920);
            galleryCache.dimensions.flush();
            const before = galleryCache.staleVersion;

            await mockListing(
                sampleImages.map((img) => (img.path === path ? { ...img, modified: 9000 } : img))
            );
            await galleryStore.syncDirectory();

            expect(galleryCache.dimensions.hasPrecise(path)).toBe(false);
            expect(galleryCache.dimensions.dimensions.get(path)).toEqual({
                width: 1080,
                height: 1920
            });
            expect(galleryCache.staleVersion).toBeGreaterThan(before);
        });

        // An EXIF rewrite may change neither size nor mtime.
        it('re-reads the capture date of a rewritten file', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            const { captureDatesStore } = await import('./captureDates.svelte');
            const path = 'C:\\test\\b.jpg';
            vi.mocked(tauri.getCaptureDatesBatch).mockResolvedValueOnce(['2024-01-15T10:30:00']);
            captureDatesStore.load('filter', 'C:\\test', [{ path }]);
            await vi.waitFor(() =>
                expect(captureDatesStore.of(path)).toBe(new Date(2024, 0, 15, 10, 30).getTime())
            );

            vi.mocked(tauri.getCaptureDatesBatch).mockResolvedValueOnce(['2025-03-01T08:00:00']);
            await mockListing(sampleImages);
            await galleryStore.syncDirectory([path]);

            await vi.waitFor(() =>
                expect(captureDatesStore.of(path)).toBe(new Date(2025, 2, 1, 8).getTime())
            );
            captureDatesStore.stop('filter');
        });

        it('gives a reported file a new entry even when the listing looks the same', async () => {
            const [untouched, before] = galleryStore.state.images;
            await mockListing(sampleImages.map((img) => ({ ...img })));

            await galleryStore.syncDirectory(['c:/TEST/b.jpg']);

            expect(galleryStore.state.images[1]).not.toBe(before);
            expect(galleryStore.state.images[1]).toEqual(before);
            expect(galleryStore.state.images[0]).toBe(untouched);
        });

        it('trusts no entry after the watcher lost events', async () => {
            const { marksStore } = await import('./marks.svelte');
            const cache = await import('#lib/services/thumbnail-cache.js');
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.getMarks).mockResolvedValueOnce({ rating: 3, label: null });
            await marksStore.ensure('C:\\test\\b.jpg');
            vi.mocked(cache.removeFromThumbnailCache).mockClear();
            const before = galleryStore.state.images;
            await mockListing(sampleImages.map((img) => ({ ...img })));

            await galleryStore.resyncAfterLostEvents(['C:\\test']);

            expect(galleryStore.state.images).not.toBe(before);
            expect(galleryStore.state.images.every((image, i) => image !== before[i])).toBe(true);
            expect(galleryStore.state.images).toEqual(before);
            expect(cache.removeFromThumbnailCache).toHaveBeenCalledTimes(sampleImages.length);
            expect(marksStore.of('C:\\test\\b.jpg').rating).toBe(0);
        });

        it('trusts no entry below a folder that returned and keeps the others', async () => {
            const { marksStore } = await import('./marks.svelte');
            const cache = await import('#lib/services/thumbnail-cache.js');
            const tauri = await import('#lib/services/tauri/index.js');
            const nested = {
                ...sampleImages[0],
                path: 'C:\\test\\2026\\deep.png',
                name: 'deep.png'
            };
            galleryStore.state.recursive = true;
            galleryStore.state.images = [...sampleImages, nested];
            vi.mocked(tauri.getMarks).mockResolvedValueOnce({ rating: 3, label: null });
            await marksStore.ensure(nested.path);
            vi.mocked(cache.removeFromThumbnailCache).mockClear();
            const before = galleryStore.state.images;
            await mockListing([...sampleImages, nested].map((img) => ({ ...img })));

            await galleryStore.resyncAfterLostEvents(['c:/TEST/2026']);

            const after = galleryStore.state.images;
            expect(after.find((image) => image.path === nested.path)).not.toBe(nested);
            expect(after.filter((image) => before.includes(image))).toHaveLength(
                sampleImages.length
            );
            expect(cache.removeFromThumbnailCache).toHaveBeenCalledTimes(1);
            expect(cache.removeFromThumbnailCache).toHaveBeenCalledWith(nested.path);
            expect(marksStore.of(nested.path).rating).toBe(0);
        });

        it('refreshes the marks of an image whose sidecar changed and keeps its tile', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            const cache = await import('#lib/services/thumbnail-cache.js');
            vi.mocked(tauri.getMarks).mockClear();
            vi.mocked(cache.removeFromThumbnailCache).mockClear();
            const [untouched, before] = galleryStore.state.images;
            await mockListing(sampleImages.map((img) => ({ ...img })));

            await galleryStore.syncDirectory(['C:\\test\\b.jpg.xmp']);

            expect(galleryStore.state.images[1]).not.toBe(before);
            expect(galleryStore.state.images[1]).toEqual(before);
            expect(galleryStore.state.images[0]).toBe(untouched);
            expect(tauri.getMarks).toHaveBeenCalledWith('C:\\test\\b.jpg');
            expect(cache.removeFromThumbnailCache).not.toHaveBeenCalled();
        });

        // `IMG.xmp` belongs to `IMG.nef` unless a second image with the stem `IMG` sits beside it.
        it('refreshes images sharing the base name of a Lightroom sidecar or a sibling', async () => {
            const raw = {
                path: 'C:\\test\\IMG.nef',
                name: 'IMG.nef',
                extension: 'nef',
                size: 900,
                modified: 900,
                created: 900,
                isRaw: true,
                isArchive: false
            };
            const jpeg = { ...raw, path: 'C:\\test\\IMG.jpg', name: 'IMG.jpg', extension: 'jpg' };
            galleryStore.state.images = [raw];

            await mockListing([{ ...raw }]);
            await galleryStore.syncDirectory(['C:\\test\\img.xmp']);
            const afterSidecar = galleryStore.state.images[0];
            expect(afterSidecar).not.toBe(raw);

            await mockListing([{ ...raw }, jpeg]);
            await galleryStore.syncDirectory([jpeg.path]);
            const afterSibling = galleryStore.state.images.find((img) => img.name === 'IMG.nef');
            expect(afterSibling).not.toBe(afterSidecar);

            await mockListing([{ ...raw }]);
            await galleryStore.syncDirectory([jpeg.path]);
            expect(galleryStore.state.images[0]).not.toBe(afterSibling);
        });

        it('resyncs on own writes only when they touch the open folder', async () => {
            const tauri = await mockListing(sampleImages);
            vi.mocked(tauri.probeListingPaths).mockClear();

            galleryStore.syncOwnWrites(['D:\\elsewhere\\copy.png']);
            await Promise.resolve();
            expect(tauri.probeListingPaths).not.toHaveBeenCalled();

            galleryStore.syncOwnWrites(['c:/TEST/a.png']);
            await Promise.resolve();
            expect(tauri.probeListingPaths).toHaveBeenCalledWith('C:\\test', false, [
                'C:\\test\\a.png'
            ]);
        });

        it('stands aside while the directory is still streaming in', async () => {
            galleryStore.state.loading = true;
            await mockListing([]);

            await galleryStore.syncDirectory();

            expect(galleryStore.state.images.length).toBe(5);
            galleryStore.state.loading = false;
        });

        it('does not wipe the list on listing failure', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.listImages).mockRejectedValue(new Error('access denied'));

            await galleryStore.syncDirectory();

            expect(galleryStore.state.images.length).toBe(5);
        });
    });

    // A targeted reconcile must end with the same list as a full one.
    describe('targeted reconciliation', () => {
        function file(name: string, size: number, modified: number) {
            return {
                path: `C:\\test\\${name}`,
                name,
                extension: name.slice(name.lastIndexOf('.') + 1),
                size,
                modified,
                created: modified,
                isRaw: false,
                isArchive: false
            };
        }

        async function syncNarrowly(disk: typeof sampleImages, paths: string[]) {
            const tauri = await mockDisk(disk);
            vi.mocked(tauri.listImages).mockClear();
            await galleryStore.syncDirectory(paths);
            expect(tauri.listImages).not.toHaveBeenCalled();
        }

        async function expectSameAsFull() {
            const tauri = await import('#lib/services/tauri/index.js');
            const narrow = galleryStore.state.images;
            const current = galleryStore.currentImage?.path;
            vi.mocked(tauri.listImages).mockClear();

            await galleryStore.syncDirectory();

            expect(tauri.listImages).toHaveBeenCalled();
            expect(galleryStore.state.images).toBe(narrow);
            expect(galleryStore.currentImage?.path).toBe(current);
        }

        it.each([
            { sortBy: 'name', sortOrder: 'asc', groupBy: 'none' },
            { sortBy: 'size', sortOrder: 'desc', groupBy: 'none' },
            { sortBy: 'date', sortOrder: 'asc', groupBy: 'size' }
        ] as const)(
            'arrives at the same list as a full one ($sortBy $sortOrder, $groupBy)',
            async (ordering) => {
                galleryStore.applyOrdering({ ...ordering, groupOrder: 'asc' });
                galleryStore.goToPath('C:\\test\\c.gif');
                let disk = [...sampleImages];

                disk = [...disk, file('f.png', 120, 1200)];
                await syncNarrowly(disk, ['C:\\test\\f.png']);
                await expectSameAsFull();

                disk = disk.map((img) =>
                    img.name === 'b.jpg' ? file('b.jpg', 99_999, 2001) : img
                );
                await syncNarrowly(disk, ['C:\\test\\b.jpg']);
                await expectSameAsFull();

                const sameSecond = galleryStore.state.images.find((img) => img.name === 'd.webp');
                await syncNarrowly(disk, ['C:\\test\\d.webp']);
                expect(galleryStore.state.images).toContainEqual(sameSecond);
                expect(galleryStore.state.images).not.toContain(sameSecond);
                await expectSameAsFull();

                disk = disk.map((img) => (img.name === 'a.png' ? file('z.png', 100, 1000) : img));
                await syncNarrowly(disk, ['C:\\test\\a.png', 'C:\\test\\z.png']);
                await expectSameAsFull();

                const labelled = galleryStore.state.images.find((img) => img.name === 'c.gif');
                await syncNarrowly(disk, ['C:\\test\\c.gif.xmp']);
                expect(galleryStore.state.images).not.toContain(labelled);
                await expectSameAsFull();

                disk = disk.filter((img) => img.name !== 'e.bmp');
                await syncNarrowly(disk, ['C:\\test\\e.bmp']);
                await expectSameAsFull();

                disk = [...disk, file('g.png', 10, 10)];
                await mockDisk(disk);
                galleryStore.syncOwnWrites(['C:\\test\\g.png']);
                await vi.waitFor(() =>
                    expect(galleryStore.state.images.map((img) => img.name)).toContain('g.png')
                );
                await expectSameAsFull();

                expect(galleryStore.currentImage?.name).toBe('c.gif');
            }
        );

        it('asks about stem neighbors that appeared or disappeared in targeted reconciliation', async () => {
            const raw = file('IMG.nef', 900, 900);
            const jpeg = file('IMG.jpg', 800, 800);
            const sidecar = 'C:\\test\\IMG.xmp';
            galleryStore.state.images = [raw];

            await syncNarrowly([raw, jpeg], [jpeg.path]);
            const tauri = await mockDisk([raw, jpeg]);
            vi.mocked(tauri.probeListingPaths).mockClear();
            await galleryStore.syncDirectory([sidecar]);
            expect(vi.mocked(tauri.probeListingPaths).mock.calls[0][2].sort()).toEqual(
                [jpeg.path, raw.path, sidecar].sort()
            );

            await syncNarrowly([raw], [jpeg.path]);
            vi.mocked(tauri.probeListingPaths).mockClear();
            await galleryStore.syncDirectory([sidecar]);
            expect(vi.mocked(tauri.probeListingPaths).mock.calls[0][2].sort()).toEqual(
                [raw.path, sidecar].sort()
            );
        });

        it('events lost during listing make the whole folder be re-read', async () => {
            const tauri = await mockDisk(sampleImages);
            vi.mocked(tauri.listImagesStreaming).mockImplementation(
                async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                    onEvent({ kind: 'batch', data: sampleImages });
                    void galleryStore.syncDirectory(['C:\\test\\a.png']);
                    void galleryStore.syncDirectory([]);
                    return sampleImages.length;
                }
            );
            vi.mocked(tauri.listImages).mockClear();

            await galleryStore.openDirectory('C:\\test');

            await vi.waitFor(() =>
                expect(tauri.listImages).toHaveBeenCalledWith('C:\\test', false)
            );
        });

        it('a response for the previous folder does not touch the open one', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            let answer: (
                probe: Awaited<ReturnType<typeof tauri.probeListingPaths>>
            ) => void = () => {};
            vi.mocked(tauri.probeListingPaths).mockImplementationOnce(
                () => new Promise((resolve) => (answer = resolve))
            );
            vi.mocked(tauri.listImagesStreaming).mockResolvedValue(0);
            const syncing = galleryStore.syncDirectory(['C:\\test\\f.png']);

            await galleryStore.openDirectory('C:\\other');
            answer({ entries: [file('f.png', 1, 1)], folders: [], uncertain: false });
            await syncing;

            expect(galleryStore.state.images).toEqual([]);
        });

        it('a pending response for the previous folder does not hold back the open one', async () => {
            const other = { ...file('g.png', 1, 1), path: 'C:\\other\\g.png' };
            const tauri = await mockDisk([other]);
            let answer: (
                probe: Awaited<ReturnType<typeof tauri.probeListingPaths>>
            ) => void = () => {};
            vi.mocked(tauri.probeListingPaths).mockImplementationOnce(
                () => new Promise((resolve) => (answer = resolve))
            );
            vi.mocked(tauri.listImagesStreaming).mockResolvedValue(0);
            const syncing = galleryStore.syncDirectory(['C:\\test\\f.png']);
            const queued = galleryStore.syncDirectory(['C:\\test\\a.png']);

            await galleryStore.openDirectory('C:\\other');
            await galleryStore.syncDirectory([other.path]);
            expect(galleryStore.state.images).toEqual([other]);

            vi.mocked(tauri.probeListingPaths).mockClear();
            answer({ entries: [], folders: [], uncertain: false });
            await Promise.all([syncing, queued]);

            expect(tauri.probeListingPaths).not.toHaveBeenCalled();
        });

        it('an unread path and differing spellings of one file make the folder be re-read', async () => {
            const tauri = await mockDisk(sampleImages);
            vi.mocked(tauri.probeListingPaths).mockResolvedValueOnce({
                entries: [],
                folders: [],
                uncertain: true
            });
            vi.mocked(tauri.listImages).mockClear();

            await galleryStore.syncDirectory(['C:\\test\\a.png']);
            expect(tauri.listImages).toHaveBeenCalledTimes(1);

            await galleryStore.syncDirectory(['C:\\test\\A.png', 'C:\\test\\a.png']);
            expect(tauri.listImages).toHaveBeenCalledTimes(2);
            expect(galleryStore.state.images.map((img) => img.name)).toContain('a.png');
        });

        it('a single event for another spelling of a listed name makes the folder be re-read', async () => {
            const upper = { ...sampleImages[0], path: 'C:\\test\\A.png', name: 'A.png' };
            const tauri = await mockDisk([...sampleImages, upper]);
            vi.mocked(tauri.listImages).mockClear();

            await galleryStore.syncDirectory([upper.path]);

            expect(tauri.listImages).toHaveBeenCalledTimes(1);
            expect(galleryStore.state.images.map((img) => img.name)).toEqual(
                expect.arrayContaining(['a.png', 'A.png'])
            );
        });

        it('files of subfolders that differ only in case are told apart', async () => {
            const upper = { ...file('a.png', 5, 5), path: 'C:\\test\\Sub\\a.png' };
            const lower = { ...file('a.png', 6, 6), path: 'C:\\test\\sub\\a.png' };
            galleryStore.state.recursive = true;
            galleryStore.state.images = [upper];

            await mockDisk([upper, lower]);
            await galleryStore.syncDirectory([lower.path]);
            expect(galleryStore.state.images).toHaveLength(2);

            await mockDisk([lower]);
            await galleryStore.syncDirectory([upper.path]);
            expect(galleryStore.state.images).toEqual([lower]);
        });

        // An event for a folder already in the list is only a changed modification time.
        it('in subfolder mode a new or removed branch makes the folder be re-read', async () => {
            const nested = { ...file('deep.png', 5, 5), path: 'C:\\test\\2026\\deep.png' };
            const added = { ...file('new.png', 6, 6), path: 'C:\\test\\2026\\new.png' };
            galleryStore.state.recursive = true;
            galleryStore.state.images = [...sampleImages, nested];
            const tauri = await mockDisk([...sampleImages, nested, added], ['C:\\test\\2026']);
            vi.mocked(tauri.listImages).mockClear();

            await galleryStore.syncDirectory(['C:\\test\\2026\\new.png', 'C:\\test\\2026']);
            expect(tauri.listImages).not.toHaveBeenCalled();
            expect(galleryStore.state.images).toContainEqual(added);

            await mockDisk([...sampleImages, nested, added], ['C:\\test\\2026', 'C:\\test\\2027']);
            await galleryStore.syncDirectory(['C:\\test\\2027']);
            expect(tauri.listImages).toHaveBeenCalledTimes(1);

            await mockDisk(sampleImages);
            await galleryStore.syncDirectory(['C:\\test\\2026']);
            expect(tauri.listImages).toHaveBeenCalledTimes(2);
            expect(galleryStore.state.images).not.toContainEqual(nested);
        });
    });

    describe('updateImagePath', () => {
        it('updates path and name', () => {
            galleryStore.updateImagePath('C:\\test\\a.png', 'C:\\test\\renamed.png');
            expect(galleryStore.state.images[0].path).toBe('C:\\test\\renamed.png');
            expect(galleryStore.state.images[0].name).toBe('renamed.png');
        });

        it('no-op for non-existent path', () => {
            galleryStore.updateImagePath('C:\\nonexistent.png', 'C:\\new.png');
            expect(galleryStore.state.images[0].path).toBe('C:\\test\\a.png');
        });

        it('takes over the entry of a file that is gone', () => {
            galleryStore.updateImagePath('C:\\test\\c.gif', 'C:\\test\\a.png');

            expect(galleryStore.state.images.map((image) => image.name)).toEqual([
                'b.jpg',
                'a.png',
                'd.webp',
                'e.bmp'
            ]);
        });

        it('a file restored after the one shown in its place was renamed is shown again', async () => {
            galleryStore.state.currentIndex = 4;
            galleryStore.removeImage('C:\\test\\e.bmp');
            galleryStore.updateImagePath('C:\\test\\d.webp', 'C:\\test\\z.webp');
            galleryStore.state.images = [...galleryStore.state.images, sampleImages[4]];

            galleryStore.returnToRestored(['C:\\test\\e.bmp']);

            expect(galleryStore.currentImage?.name).toBe('e.bmp');
        });
    });

    describe('sort', () => {
        it('sorts by name ascending', () => {
            galleryStore.sort('name', 'asc');
            expect(galleryStore.state.images[0].name).toBe('a.png');
            expect(galleryStore.state.images[4].name).toBe('e.bmp');
        });

        it('sorts by name descending', () => {
            galleryStore.sort('name', 'desc');
            expect(galleryStore.state.images[0].name).toBe('e.bmp');
            expect(galleryStore.state.images[4].name).toBe('a.png');
        });

        it('sorts by size ascending', () => {
            galleryStore.sort('size', 'asc');
            expect(galleryStore.state.images[0].name).toBe('c.gif');
            expect(galleryStore.state.images[4].name).toBe('d.webp');
        });

        it('sorts by date ascending', () => {
            galleryStore.sort('date', 'asc');
            expect(galleryStore.state.images[0].name).toBe('c.gif');
            expect(galleryStore.state.images[4].name).toBe('d.webp');
        });

        it('sorts by creation date apart from modification date', () => {
            galleryStore.sort('created', 'asc');
            expect(galleryStore.state.images.map((image) => image.name)).toEqual([
                'b.jpg',
                'e.bmp',
                'd.webp',
                'c.gif',
                'a.png'
            ]);
        });

        // a.png and c.gif have no capture date, e.bmp is not read yet.
        it.each([
            ['asc', ['d.webp', 'b.jpg', 'c.gif', 'a.png', 'e.bmp']],
            ['desc', ['b.jpg', 'd.webp', 'e.bmp', 'a.png', 'c.gif']]
        ] as const)(
            'sorts by capture date %s with undated files last by modification date',
            async (order, names) => {
                const tauri = await import('#lib/services/tauri/index.js');
                const { captureDatesStore } = await import('./captureDates.svelte');
                const read = ['C:\\test\\a.png', 'C:\\test\\b.jpg', 'C:\\test\\c.gif'];
                vi.mocked(tauri.getCaptureDatesBatch).mockResolvedValueOnce([
                    null,
                    '2024-05-01T10:00:00',
                    null,
                    '2023-01-01T08:00:00'
                ]);
                // A folder key of its own drops dates read by other tests.
                captureDatesStore.load('sort', `C:\\sorted-${order}`, [
                    ...read.map((path) => ({ path })),
                    { path: 'C:\\test\\d.webp' }
                ]);
                await vi.waitFor(() =>
                    expect(captureDatesStore.of('C:\\test\\d.webp')).toBeDefined()
                );
                captureDatesStore.stop('sort');

                galleryStore.sort('taken', order);

                expect(galleryStore.state.images.map((image) => image.name)).toEqual(names);
            }
        );

        it('keeps the list unchanged when the order did not change', () => {
            galleryStore.sort('name', 'asc');
            const sorted = galleryStore.state.images;

            galleryStore.resort();

            expect(galleryStore.state.images).toBe(sorted);
        });

        it('preserves currentImage after sort', () => {
            galleryStore.state.currentIndex = 1;
            galleryStore.sort('size', 'desc');
            expect(galleryStore.currentImage?.name).toBe('b.jpg');
        });

        it('handles natural sort order for numbered files', () => {
            galleryStore.state.images = [
                {
                    path: 'C:\\test\\img10.png',
                    name: 'img10.png',
                    extension: 'png',
                    size: 100,
                    modified: 1000,
                    created: 1000,
                    isRaw: false,
                    isArchive: false
                },
                {
                    path: 'C:\\test\\img2.png',
                    name: 'img2.png',
                    extension: 'png',
                    size: 100,
                    modified: 1000,
                    created: 1000,
                    isRaw: false,
                    isArchive: false
                },
                {
                    path: 'C:\\test\\img1.png',
                    name: 'img1.png',
                    extension: 'png',
                    size: 100,
                    modified: 1000,
                    created: 1000,
                    isRaw: false,
                    isArchive: false
                }
            ];
            galleryStore.state.totalCount = 3;
            galleryStore.sort('name', 'asc');
            expect(galleryStore.state.images.map((i) => i.name)).toEqual([
                'img1.png',
                'img2.png',
                'img10.png'
            ]);
        });
    });

    describe('grouping', () => {
        const DAY = 86_400;
        const now = Math.floor(Date.now() / 1000);

        function entry(name: string, modified: number, size = 100) {
            return {
                path: `C:\\test\\${name}`,
                name,
                extension: name.slice(name.lastIndexOf('.') + 1),
                size,
                modified,
                created: modified,
                isRaw: false,
                isArchive: false
            };
        }

        function names(): string[] {
            return galleryStore.state.images.map((image) => image.name);
        }

        it('comes before sorting', () => {
            galleryStore.state.images = [
                entry('a-old.png', now - 400 * DAY),
                entry('z-today.png', now)
            ];
            galleryStore.state.currentIndex = 0;

            galleryStore.applyOrdering({
                sortBy: 'name',
                sortOrder: 'asc',
                groupBy: 'date',
                groupOrder: 'desc'
            });

            expect(names()).toEqual(['z-today.png', 'a-old.png']);
        });

        it('the group order flips together with groupOrder', () => {
            galleryStore.state.images = [
                entry('a-old.png', now - 400 * DAY),
                entry('z-today.png', now)
            ];
            galleryStore.state.currentIndex = 0;

            galleryStore.applyOrdering({
                sortBy: 'name',
                sortOrder: 'asc',
                groupBy: 'date',
                groupOrder: 'asc'
            });

            expect(names()).toEqual(['a-old.png', 'z-today.png']);
        });

        it('of an imported profile stays when only the direction changes', async () => {
            const { settingsStore } = await import('./settings.svelte');
            const { defaultSettings } = await import('#lib/types/index.js');
            galleryStore.applyOrdering({ sortBy: 'name', groupBy: 'none' });

            galleryStore.followSettings({
                ...defaultSettings.behavior,
                sortBy: 'size',
                groupBy: 'type'
            });
            galleryStore.setSortOrder('desc');

            expect(settingsStore.state.behavior).toMatchObject({
                sortBy: 'size',
                sortOrder: 'desc',
                groupBy: 'type'
            });
        });

        it('by size uses Explorer ranges, not bytes', () => {
            // a and b are "small" (16 KB to 1 MB): one group, ordered by name.
            galleryStore.state.images = [
                entry('b.png', now, 900 * 1024),
                entry('a.png', now, 20 * 1024),
                entry('c.png', now, 4 * 1024)
            ];
            galleryStore.state.currentIndex = 0;

            galleryStore.applyOrdering({
                sortBy: 'name',
                sortOrder: 'asc',
                groupBy: 'size',
                groupOrder: 'asc'
            });

            // "Tiny" (4 KB) comes before "small", and those are ordered by name.
            expect(names()).toEqual(['c.png', 'a.png', 'b.png']);
        });

        it('by name does not reorder a list already sorted by name', () => {
            galleryStore.state.images = [
                entry('apple.png', now),
                entry('10.png', now),
                entry('banana.png', now)
            ];
            galleryStore.state.currentIndex = 0;

            galleryStore.applyOrdering({ sortBy: 'name', sortOrder: 'asc', groupBy: 'none' });
            const plain = names();

            galleryStore.applyOrdering({ groupBy: 'name', groupOrder: 'asc' });

            expect(names()).toEqual(plain);
        });

        it('collapsed groups apply only while the header bars are visible', async () => {
            const { settingsStore } = await import('./settings.svelte');
            galleryStore.applyOrdering({ groupBy: 'date' });
            galleryStore.setGroupsCollapsed(['today'], true);

            expect([...galleryStore.collapsedGroups]).toEqual(['today']);

            settingsStore.state.gallery.showGroupHeaders = false;
            expect(galleryStore.collapsedGroups.size).toBe(0);
            settingsStore.state.gallery.showGroupHeaders = true;

            galleryStore.applyOrdering({ groupBy: 'none' });
            expect(galleryStore.collapsedGroups.size).toBe(0);
        });
    });

    describe('sorting by type', () => {
        // By extension gif would be first; by type name it is last.
        const TYPE_NAMES: Record<string, string> = {
            gif: 'Анимация GIF',
            jpg: 'JPEG Image File',
            png: 'PNG Image File'
        };

        beforeEach(async () => {
            const { getSupportedExtensions, getTypeNames, getNaturalNameOrder } =
                await import('#lib/services/tauri/index.js');
            const extensions = Object.keys(TYPE_NAMES);
            vi.mocked(getSupportedExtensions).mockResolvedValue(extensions);
            vi.mocked(getTypeNames).mockResolvedValue(extensions.map((e) => TYPE_NAMES[e]));
            vi.mocked(getNaturalNameOrder).mockImplementation(async (values: string[]) => {
                // Latin before Cyrillic as in StrCmpLogicalW; Node's ICU is inconsistent here.
                const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
                return values.map((value) => sorted.indexOf(value));
            });
        });

        it('follows the system type name, not the extension', async () => {
            galleryStore.state.images = [
                {
                    path: 'C:\\test\\a.gif',
                    name: 'a.gif',
                    extension: 'gif',
                    size: 1,
                    modified: 1,
                    created: 1,
                    isRaw: false,
                    isArchive: false
                },
                {
                    path: 'C:\\test\\b.png',
                    name: 'b.png',
                    extension: 'png',
                    size: 1,
                    modified: 1,
                    created: 1,
                    isRaw: false,
                    isArchive: false
                },
                {
                    path: 'C:\\test\\c.jpg',
                    name: 'c.jpg',
                    extension: 'jpg',
                    size: 1,
                    modified: 1,
                    created: 1,
                    isRaw: false,
                    isArchive: false
                }
            ];
            galleryStore.state.currentIndex = 0;

            galleryStore.applyOrdering({ sortBy: 'type', sortOrder: 'asc' });
            await galleryStore.ensureTypeNames();

            expect(galleryStore.state.images.map((image) => image.name)).toEqual([
                'c.jpg',
                'b.png',
                'a.gif'
            ]);
        });
    });

    describe('exact name order', () => {
        // Ranks opposite to the JS approximation, so a reorder shows only if the reply was applied.
        const reversedRanks = sampleImages.map((_, i) => sampleImages.length - 1 - i);
        let answerRanks: (ranks: number[]) => void;

        function names(): string[] {
            return galleryStore.state.images.map((image) => image.name);
        }

        async function settle() {
            await vi.waitFor(() => expect(galleryStore.state.loading).toBe(false));
        }

        beforeEach(async () => {
            const { listImagesStreaming, getNaturalNameOrder } =
                await import('#lib/services/tauri/index.js');
            vi.mocked(listImagesStreaming).mockImplementation(
                async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                    onEvent({ kind: 'batch', data: sampleImages });
                    return sampleImages.length;
                }
            );
            vi.mocked(getNaturalNameOrder).mockImplementation(
                () => new Promise<number[]>((resolve) => (answerRanks = resolve))
            );
        });

        it('reorders the list and stays on the current file', async () => {
            await galleryStore.openDirectory('C:\\test');
            await settle();
            galleryStore.goToPath('C:\\test\\b.jpg');

            answerRanks(reversedRanks);

            await vi.waitFor(() =>
                expect(names()).toEqual(['e.bmp', 'd.webp', 'c.gif', 'b.jpg', 'a.png'])
            );
            expect(galleryStore.currentImage?.name).toBe('b.jpg');
        });

        it('sorts with parameters changed while waiting for the response', async () => {
            await galleryStore.openDirectory('C:\\test');
            await settle();
            galleryStore.applyOrdering({ sortOrder: 'desc' });

            answerRanks(reversedRanks);

            await vi.waitFor(() =>
                expect(names()).toEqual(['a.png', 'b.jpg', 'c.gif', 'd.webp', 'e.bmp'])
            );
        });

        it('a late response for the previous folder does not touch the new one', async () => {
            await galleryStore.openDirectory('C:\\previous');
            await settle();
            const answerPrevious = answerRanks;
            await galleryStore.openDirectory('C:\\test');
            await settle();
            const sorted = galleryStore.state.images;

            answerPrevious(reversedRanks);
            await Promise.resolve();

            expect(galleryStore.state.images).toBe(sorted);
        });

        it('orders made during a request merge into one based on the latest snapshot', async () => {
            const { getNaturalNameOrder } = await import('#lib/services/tauri/index.js');
            await galleryStore.openDirectory('C:\\test');
            await settle();
            const answerStale = answerRanks;
            vi.mocked(getNaturalNameOrder).mockClear();

            galleryStore.updateImagePath('C:\\test\\a.png', 'C:\\test\\z.png');
            galleryStore.updateImagePath('C:\\test\\b.jpg', 'C:\\test\\y.jpg');
            const renamed = galleryStore.state.images;
            answerStale(reversedRanks);

            await vi.waitFor(() => expect(getNaturalNameOrder).toHaveBeenCalledTimes(1));
            expect(vi.mocked(getNaturalNameOrder).mock.calls[0][0]).toEqual([
                'z.png',
                'y.jpg',
                'c.gif',
                'd.webp',
                'e.bmp'
            ]);
            expect(galleryStore.state.images).toBe(renamed);

            answerRanks([4, 3, 2, 1, 0]);
            await vi.waitFor(() =>
                expect(names()).toEqual(['e.bmp', 'd.webp', 'c.gif', 'y.jpg', 'z.png'])
            );
        });
    });

    describe('dropped file set', () => {
        const first = {
            path: 'D:\\a\\1.jpg',
            name: '1.jpg',
            extension: 'jpg',
            size: 10,
            modified: 1,
            created: 1,
            isRaw: false,
            isArchive: false
        };
        const second = {
            path: 'D:\\b\\2.jpg',
            name: '2.jpg',
            extension: 'jpg',
            size: 20,
            modified: 2,
            created: 2,
            isRaw: false,
            isArchive: false
        };

        async function openSet() {
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.getDirectoryFromFile).mockResolvedValueOnce('D:\\a');
            vi.mocked(tauri.entriesForPaths).mockResolvedValueOnce([first, second]);
            await galleryStore.openPaths([first.path, second.path]);
            return tauri;
        }

        it('reconciliation keeps files from other folders', async () => {
            const tauri = await openSet();
            const edited = { ...first, size: 11, modified: 3 };
            vi.mocked(tauri.entriesForPaths).mockResolvedValueOnce([edited, second]);
            vi.mocked(tauri.listImages).mockResolvedValue([edited]);

            await galleryStore.syncDirectory([first.path]);

            expect(galleryStore.state.images.map((image) => image.path)).toEqual([
                first.path,
                second.path
            ]);
            expect(galleryStore.state.images[0].size).toBe(11);
        });

        it('a file that disappeared from disk leaves the set', async () => {
            const tauri = await openSet();
            vi.mocked(tauri.entriesForPaths).mockResolvedValueOnce([first]);

            await galleryStore.syncDirectory([second.path]);

            expect(galleryStore.state.images.map((image) => image.path)).toEqual([first.path]);
        });

        it('a file missing at the open joins the set when it appears', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.getDirectoryFromFile).mockResolvedValueOnce('D:\\a');
            vi.mocked(tauri.entriesForPaths).mockResolvedValueOnce([first]);
            await galleryStore.openPaths([first.path, second.path]);
            vi.mocked(tauri.entriesForPaths).mockImplementationOnce(async (paths) =>
                [first, second].filter((entry) => paths.includes(entry.path))
            );

            await galleryStore.syncDirectory([second.path]);

            expect(galleryStore.state.images.map((image) => image.path)).toEqual([
                first.path,
                second.path
            ]);
        });

        it.each([
            ['first', 0],
            ['second', 1]
        ])('of two names that differ only in case the %s leaves alone', async (_name, gone) => {
            const tauri = await import('#lib/services/tauri/index.js');
            const upper = { ...first, path: 'D:\\a\\A.jpg', name: 'A.jpg' };
            const lower = { ...first, path: 'D:\\a\\a.jpg', name: 'a.jpg' };
            const pair = [upper, lower];
            vi.mocked(tauri.getDirectoryFromFile).mockResolvedValueOnce('D:\\a');
            vi.mocked(tauri.entriesForPaths).mockResolvedValueOnce(pair);
            await galleryStore.openPaths(pair.map((image) => image.path));
            const left = pair[1 - gone];
            vi.mocked(tauri.entriesForPaths).mockImplementationOnce(async (paths) =>
                [left].filter((entry) => paths.includes(entry.path))
            );

            await galleryStore.syncDirectory([pair[gone].path]);

            expect(galleryStore.state.images.map((image) => image.path)).toEqual([left.path]);
        });

        it('watches each folder of the set exactly once', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.startWatching).mockClear();
            vi.mocked(tauri.getDirectoryFromFile).mockResolvedValueOnce('D:\\a');
            vi.mocked(tauri.entriesForPaths).mockResolvedValueOnce([
                first,
                second,
                { ...second, path: 'd:/B/3.jpg', name: '3.jpg' },
                { ...first, path: 'C:\\4.jpg', name: '4.jpg' }
            ]);

            await galleryStore.openPaths([first.path, second.path, 'd:/B/3.jpg', 'C:\\4.jpg']);

            expect(tauri.startWatching).toHaveBeenCalledWith(['D:\\a', 'D:\\b', 'C:\\'], false);
        });

        it('installs the watcher before reading the entries', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            const order: string[] = [];
            vi.mocked(tauri.startWatching).mockImplementationOnce(async () => {
                order.push('watch');
            });
            vi.mocked(tauri.getDirectoryFromFile).mockResolvedValueOnce('D:\\a');
            vi.mocked(tauri.entriesForPaths).mockImplementationOnce(async () => {
                order.push('read');
                return [first, second];
            });

            await galleryStore.openPaths([first.path, second.path]);

            expect(order).toEqual(['watch', 'read']);
        });

        it('reconciles changes that arrived while reading the entries', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.getDirectoryFromFile).mockResolvedValueOnce('D:\\a');
            vi.mocked(tauri.entriesForPaths)
                .mockImplementationOnce(async () => {
                    void galleryStore.syncDirectory([second.path]);
                    return [first, second];
                })
                .mockResolvedValueOnce([]);

            await galleryStore.openPaths([first.path, second.path]);

            await vi.waitFor(() =>
                expect(galleryStore.state.images.map((image) => image.path)).toEqual([first.path])
            );
        });

        it('reconciles after its own write to a file from another folder', async () => {
            const tauri = await openSet();
            vi.mocked(tauri.entriesForPaths).mockClear();

            galleryStore.syncOwnWrites(['d:/B/2.jpg']);
            await Promise.resolve();

            expect(tauri.entriesForPaths).toHaveBeenCalledTimes(1);
        });

        it('a renamed file stays in the set', async () => {
            const tauri = await openSet();
            const renamed = { ...second, path: 'D:\\b\\3.jpg', name: '3.jpg' };
            galleryStore.updateImagePath(second.path, renamed.path);
            vi.mocked(tauri.entriesForPaths).mockImplementationOnce(async (paths) =>
                [first, renamed].filter((entry) => paths.includes(entry.path))
            );

            await galleryStore.syncDirectory();

            expect(galleryStore.state.images.map((image) => image.path)).toEqual([
                first.path,
                renamed.path
            ]);
        });

        it('files renamed together stay in the set, and an exchange of names keeps the current one', async () => {
            const tauri = await openSet();
            const beside = { ...second, path: 'D:\\a\\3.jpg', name: '3.jpg' };
            const moved = { ...second, path: 'D:\\b\\4.jpg', name: '4.jpg' };
            vi.mocked(tauri.getDirectoryFromFile).mockResolvedValueOnce('D:\\a');
            vi.mocked(tauri.entriesForPaths).mockResolvedValueOnce([first, beside, second]);
            await galleryStore.openPaths([first.path, beside.path, second.path]);
            expect(galleryStore.currentImage?.size).toBe(first.size);
            const renames = new Map([
                [first.path, beside.path],
                [beside.path, first.path],
                [second.path, moved.path]
            ]);
            const onDisk = [
                { ...beside, path: first.path, name: first.name },
                { ...first, path: beside.path, name: beside.name },
                moved
            ];
            vi.mocked(tauri.entriesForPaths).mockImplementation(async (paths) =>
                onDisk.filter((entry) => paths.includes(entry.path))
            );

            await galleryStore.syncOwnWrites([...renames].flat(), renames);
            await galleryStore.syncDirectory();
            vi.mocked(tauri.entriesForPaths).mockReset().mockResolvedValue([]);

            expect(galleryStore.state.images).toEqual(onDisk);
            expect(galleryStore.currentImage).toEqual(onDisk[1]);
        });
    });

    describe('archives', () => {
        const page = {
            path: 'C:\\cache\\ab12\\001.png',
            name: '001.png',
            extension: 'png',
            size: 10,
            modified: 5,
            created: 5,
            isRaw: false,
            isArchive: false
        };

        it('are opened with their own command, not a directory listing', async () => {
            const { listArchiveImages, listImagesStreaming, startWatching } =
                await import('#lib/services/tauri/index.js');
            vi.mocked(listArchiveImages).mockResolvedValue([page]);
            // Call counters are shared across the file, and earlier tests already opened directories.
            vi.mocked(listImagesStreaming).mockClear();
            vi.mocked(startWatching).mockClear();

            await galleryStore.openDirectory('D:\\books\\vol1.cbz');

            expect(listArchiveImages).toHaveBeenCalledWith('D:\\books\\vol1.cbz');
            expect(listImagesStreaming).not.toHaveBeenCalled();
            expect(galleryStore.state.source).toBe('archive');
            expect(galleryStore.readOnly).toBe(true);
            expect(galleryStore.state.images).toEqual([page]);
            expect(galleryStore.state.loading).toBe(false);
            expect(startWatching).not.toHaveBeenCalled();
        });

        it('are sorted by name while the capture date is the chosen order', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            const later = { ...page, path: 'C:\\cache\\ab12\\002.png', name: '002.png' };
            vi.mocked(tauri.listArchiveImages).mockResolvedValueOnce([
                { ...later, modified: 1 },
                page
            ]);
            galleryStore.setSortBy('taken');

            await galleryStore.openDirectory('D:\\books\\vol1.cbz');

            expect(galleryStore.effectiveSortBy).toBe('name');
            expect(galleryStore.state.sortBy).toBe('taken');
            expect(galleryStore.state.images.map((image) => image.name)).toEqual([
                '001.png',
                '002.png'
            ]);
        });

        it('a folder named like an archive opens as a folder', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.isDirectory).mockResolvedValueOnce(true);
            vi.mocked(tauri.listArchiveImages).mockClear();
            vi.mocked(tauri.listImagesStreaming).mockResolvedValue(0);

            const opened = await galleryStore.openDirectory('D:\\Photos.zip');

            expect(opened).toBe(true);
            expect(tauri.listArchiveImages).not.toHaveBeenCalled();
            expect(galleryStore.state.source).toBe('folder');
        });

        it('an archive that cannot be read is not reported as opened', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.listArchiveImages).mockRejectedValueOnce(new Error('broken'));

            expect(await galleryStore.openDirectory('D:\\books\\vol1.cbz')).toBe(false);
        });

        it('an archive tile in a folder is not opened by browsing', () => {
            galleryStore.state.images = [
                { ...page, path: 'C:\\test\\a.png', name: 'a.png' },
                {
                    ...page,
                    path: 'C:\\test\\vol1.cbz',
                    name: 'vol1.cbz',
                    extension: 'cbz',
                    isArchive: true
                },
                { ...page, path: 'C:\\test\\b.png', name: 'b.png' }
            ];
            galleryStore.state.currentIndex = 0;

            galleryStore.next(false);

            expect(galleryStore.currentImage?.name).toBe('b.png');
            expect(galleryStore.navigable).toEqual({ position: 2, count: 2 });
            // Prefetch picks neighbors by the position from this counter.
            expect(galleryStore.navigableImages.map((image) => image.name)).toEqual([
                'a.png',
                'b.png'
            ]);
        });
    });

    describe('clipboard', () => {
        const snapshot = {
            path: 'C:\\cache\\clipboard\\0123456789abcdef.png',
            name: '0123456789abcdef.png',
            extension: 'png',
            size: 10,
            modified: 5,
            created: 5,
            isRaw: false,
            isArchive: false
        };

        it('a snapshot opens alone, without a folder and read-only', async () => {
            const { stopWatching } = await import('#lib/services/tauri/index.js');
            vi.mocked(stopWatching).mockClear();

            galleryStore.openClipboard(snapshot);

            expect(galleryStore.state.source).toBe('clipboard');
            expect(galleryStore.readOnly).toBe(true);
            expect(galleryStore.state.directory).toBeNull();
            expect(galleryStore.state.images).toEqual([
                { ...snapshot, name: 'clipboard.snapshotName.png' }
            ]);
            expect(galleryStore.currentImage?.path).toBe(snapshot.path);
            expect(stopWatching).toHaveBeenCalled();
        });

        it('a paste claimed before a file open is superseded by it', async () => {
            const paste = galleryStore.claimOpen();
            expect(galleryStore.isLatestOpen(paste)).toBe(true);

            await galleryStore.openFile('C:\\test\\b.jpg');

            expect(galleryStore.isLatestOpen(paste)).toBe(false);
        });

        it('opening a folder after a snapshot allows edits again', async () => {
            galleryStore.openClipboard(snapshot);

            await galleryStore.openDirectory('C:\\test');

            expect(galleryStore.state.source).toBe('folder');
            expect(galleryStore.readOnly).toBe(false);
        });
    });

    describe('completion of streaming listing', () => {
        type Listener = (event: ListingEvent) => void;

        async function mockStreaming(emit: (batch: Listener) => void, total: number) {
            const { listImagesStreaming } = await import('#lib/services/tauri/index.js');
            vi.mocked(listImagesStreaming).mockImplementation(
                async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                    emit(onEvent);
                    return total;
                }
            );
        }

        function batchEvent(): ListingEvent {
            return { kind: 'batch', data: sampleImages };
        }

        it('completes when the complete message never arrived', async () => {
            await mockStreaming((batch) => batch(batchEvent()), sampleImages.length);

            await galleryStore.openDirectory('C:\\test');

            expect(galleryStore.state.loading).toBe(false);
            expect(galleryStore.state.images).toHaveLength(sampleImages.length);
            expect(galleryStore.state.totalCount).toBe(sampleImages.length);
        });

        it('waits for a batch that arrives after the command returns', async () => {
            await mockStreaming(
                (batch) => setTimeout(() => batch(batchEvent()), 10),
                sampleImages.length
            );

            await galleryStore.openDirectory('C:\\test');

            expect(galleryStore.state.loading).toBe(false);
            expect(galleryStore.state.images).toHaveLength(sampleImages.length);
        });

        it('publishes the first chunk immediately and the following ones at most once per frame', async () => {
            const frames: (() => void)[] = [];
            vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb));
            vi.stubGlobal('cancelAnimationFrame', (id: number) => {
                frames[id - 1] = () => {};
            });
            const { listImagesStreaming } = await import('#lib/services/tauri/index.js');
            let listener: Listener | null = null;
            let finishListing: (total: number) => void = () => {};
            vi.mocked(listImagesStreaming).mockImplementationOnce(
                async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                    listener = onEvent;
                    return await new Promise<number>((resolve) => (finishListing = resolve));
                }
            );

            const opening = galleryStore.openDirectory('C:\\test');
            await vi.waitFor(() => expect(listener).not.toBeNull());
            listener!({ kind: 'batch', data: sampleImages.slice(0, 2) });
            expect(galleryStore.state.images).toHaveLength(2);

            listener!({ kind: 'batch', data: sampleImages.slice(2, 3) });
            listener!({ kind: 'batch', data: sampleImages.slice(3, 4) });
            expect(galleryStore.state.images).toHaveLength(2);
            expect(frames).toHaveLength(1);
            frames[0]();
            expect(galleryStore.state.images).toHaveLength(4);

            listener!({ kind: 'batch', data: sampleImages.slice(4) });
            finishListing(sampleImages.length);
            await opening;
            vi.unstubAllGlobals();

            expect(galleryStore.state.loading).toBe(false);
            expect(galleryStore.state.images.map((image) => image.path)).toEqual(
                sampleImages.map((image) => image.path)
            );
            frames[1]();
            expect(galleryStore.state.images).toHaveLength(sampleImages.length);
        });

        it('installs the watcher before enumerating the folder', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            const order: string[] = [];
            vi.mocked(tauri.startWatching).mockImplementationOnce(async () => {
                order.push('watch');
            });
            await mockStreaming((batch) => {
                order.push('list');
                batch(batchEvent());
            }, sampleImages.length);

            await galleryStore.openDirectory('C:\\test');

            expect(order).toEqual(['watch', 'list']);
        });

        it('reconciles changes that arrived during listing after it ends', async () => {
            const added = { ...sampleImages[0], path: 'C:\\test\\late.png', name: 'late.png' };
            await mockDisk([...sampleImages, added]);
            await mockStreaming((batch) => {
                batch(batchEvent());
                void galleryStore.syncDirectory([added.path]);
            }, sampleImages.length);

            await galleryStore.openDirectory('C:\\test');

            await vi.waitFor(() =>
                expect(galleryStore.state.images.map((image) => image.name)).toContain('late.png')
            );
        });

        // The previous listing notices a cancel only at a batch boundary.
        it('late messages from the previous folder do not reach the new one', async () => {
            const { listImagesStreaming } = await import('#lib/services/tauri/index.js');
            let previous: Listener | null = null;
            let finishPrevious: (total: number) => void = () => {};
            vi.mocked(listImagesStreaming)
                .mockImplementationOnce(
                    async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                        previous = onEvent;
                        return await new Promise<number>((resolve) => (finishPrevious = resolve));
                    }
                )
                .mockImplementationOnce(
                    async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                        onEvent(batchEvent());
                        return sampleImages.length;
                    }
                );

            const opening = galleryStore.openDirectory('C:\\previous');
            await vi.waitFor(() => expect(previous).not.toBeNull());
            await galleryStore.openDirectory('C:\\test');

            const stale = {
                ...sampleImages[0],
                path: 'C:\\previous\\stale.png',
                name: 'stale.png'
            };
            previous!({ kind: 'batch', data: [stale] });
            previous!({ kind: 'complete', data: 1 });
            finishPrevious(1);
            await opening;

            expect(galleryStore.state.images.map((image) => image.path)).toEqual(
                sampleImages.map((image) => image.path)
            );
        });

        it('a slow access check of a recent folder does not override a later open', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            let answerCheck: (accessible: boolean) => void = () => {};
            vi.mocked(tauri.checkDirectoryAccessible).mockImplementationOnce(
                () => new Promise<boolean>((resolve) => (answerCheck = resolve))
            );
            await mockStreaming((batch) => batch(batchEvent()), sampleImages.length);

            const reopening = galleryStore.openDirectoryWithTimeout('C:\\slow');
            await galleryStore.openDirectory('C:\\test');
            answerCheck(true);

            expect(await reopening).toBe(false);
            expect(galleryStore.state.directory).toBe('C:\\test');
            const listed = vi.mocked(tauri.listImagesStreaming).mock.calls.map((call) => call[1]);
            expect(listed).not.toContain('C:\\slow');
        });

        it('late messages of a failed listing do not overwrite the fallback result', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            let failed: Listener | null = null;
            vi.mocked(tauri.listImagesStreaming).mockImplementationOnce(
                async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                    failed = onEvent;
                    throw new Error('channel closed');
                }
            );
            vi.mocked(tauri.listImages).mockResolvedValueOnce(sampleImages.slice(0, 2));

            await galleryStore.openDirectory('C:\\test');

            failed!({ kind: 'batch', data: sampleImages.slice(2) });
            failed!({ kind: 'progress', data: 99 });
            expect(galleryStore.state.images.map((image) => image.path)).toEqual(
                sampleImages.slice(0, 2).map((image) => image.path)
            );
            expect(galleryStore.state.totalCount).toBe(2);
        });

        async function openFileStreaming(path: string) {
            const { listImagesStreaming } = await import('#lib/services/tauri/index.js');
            let listener: Listener | null = null;
            let finishListing: (total: number) => void = () => {};
            vi.mocked(listImagesStreaming).mockImplementationOnce(
                async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                    listener = onEvent;
                    return await new Promise<number>((resolve) => (finishListing = resolve));
                }
            );
            const opening = galleryStore.openFile(path);
            await vi.waitFor(() => expect(listener).not.toBeNull());
            return { emit: listener!, finish: (total: number) => finishListing(total), opening };
        }

        it('does not make another entry current while the requested one is not in the chunk', async () => {
            const frames: (() => void)[] = [];
            vi.stubGlobal('requestAnimationFrame', (cb: () => void) => frames.push(cb));
            vi.stubGlobal('cancelAnimationFrame', (id: number) => {
                frames[id - 1] = () => {};
            });
            galleryStore.state.currentIndex = 1;
            const { emit, finish, opening } = await openFileStreaming('C:\\test\\e.bmp');

            emit({ kind: 'batch', data: sampleImages.slice(0, 2) });
            emit({ kind: 'batch', data: sampleImages.slice(2, 3) });
            frames[0]();
            expect(galleryStore.state.images).toHaveLength(3);
            expect(galleryStore.currentImage).toBeNull();
            expect(galleryStore.hasNext).toBe(false);
            expect(galleryStore.navigable).toEqual({ position: 0, count: 3 });
            expect(galleryStore.state.pendingPath).toBe('C:\\test\\e.bmp');

            emit({ kind: 'batch', data: sampleImages.slice(3) });
            frames[1]();
            expect(galleryStore.currentImage?.path).toBe('C:\\test\\e.bmp');

            finish(sampleImages.length);
            await opening;
            vi.unstubAllGlobals();

            expect(galleryStore.state.pendingPath).toBeNull();
            expect(galleryStore.currentImage?.path).toBe('C:\\test\\e.bmp');
        });

        it('lands on the requested file as soon as its entry arrives', async () => {
            const { emit, finish, opening } = await openFileStreaming('C:\\test\\b.jpg');

            emit({ kind: 'batch', data: [sampleImages[3], sampleImages[1]] });
            expect(galleryStore.state.loading).toBe(true);
            expect(galleryStore.currentImage?.path).toBe('C:\\test\\b.jpg');

            emit({ kind: 'complete', data: 2 });
            finish(2);
            await opening;

            expect(galleryStore.state.images.map((image) => image.name)).toEqual([
                'b.jpg',
                'd.webp'
            ]);
            expect(galleryStore.currentImage?.path).toBe('C:\\test\\b.jpg');
        });

        it('a user selection during listing survives the final sort', async () => {
            const { emit, finish, opening } = await openFileStreaming('C:\\test\\d.webp');

            emit({ kind: 'batch', data: [sampleImages[3], sampleImages[0]] });
            galleryStore.goToPath('C:\\test\\a.png');
            emit({ kind: 'complete', data: 2 });
            finish(2);
            await opening;

            expect(galleryStore.currentImage?.path).toBe('C:\\test\\a.png');
        });

        it('a step through a folder listing survives the final sort', async () => {
            const { listImagesStreaming } = await import('#lib/services/tauri/index.js');
            let listener: Listener | null = null;
            let finishListing: (total: number) => void = () => {};
            vi.mocked(listImagesStreaming).mockImplementationOnce(
                async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                    listener = onEvent;
                    return await new Promise<number>((resolve) => (finishListing = resolve));
                }
            );
            const opening = galleryStore.openDirectory('C:\\test');
            await vi.waitFor(() => expect(listener).not.toBeNull());

            listener!({ kind: 'batch', data: [sampleImages[3], sampleImages[0]] });
            galleryStore.next();
            listener!({ kind: 'complete', data: 2 });
            finishListing(2);
            await opening;

            expect(galleryStore.state.images.map((image) => image.name)).toEqual([
                'a.png',
                'd.webp'
            ]);
            expect(galleryStore.currentImage?.path).toBe('C:\\test\\a.png');
        });

        it('sorting during listing does not switch to another file', async () => {
            let showFrame = () => {};
            vi.stubGlobal('requestAnimationFrame', (cb: () => void) => (showFrame = cb));
            vi.stubGlobal('cancelAnimationFrame', () => {});
            const { emit, finish, opening } = await openFileStreaming('C:\\test\\d.webp');

            emit({ kind: 'batch', data: [sampleImages[3], sampleImages[0]] });
            galleryStore.setSortBy('name');
            emit({ kind: 'batch', data: [sampleImages[1]] });
            showFrame();
            vi.unstubAllGlobals();
            expect(galleryStore.state.images).toHaveLength(3);
            expect(galleryStore.currentImage?.path).toBe('C:\\test\\d.webp');
            emit({ kind: 'complete', data: 3 });
            finish(3);
            await opening;

            expect(galleryStore.currentImage?.path).toBe('C:\\test\\d.webp');
            expect(galleryStore.state.images.map((image) => image.name)).toEqual([
                'a.png',
                'b.jpg',
                'd.webp'
            ]);
        });

        it('without a step a folder opens at the first file of the final order', async () => {
            await mockStreaming(
                (batch) => batch({ kind: 'batch', data: [sampleImages[3], sampleImages[0]] }),
                2
            );

            await galleryStore.openDirectory('C:\\test');

            expect(galleryStore.currentImage?.path).toBe('C:\\test\\a.png');
        });
    });

    describe('files from subfolders', () => {
        const nested = {
            ...sampleImages[0],
            path: 'C:\\test\\2026\\deep.png',
            name: 'deep.png'
        };

        async function mockSubtreeListing() {
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.listImagesStreaming).mockClear();
            vi.mocked(tauri.startWatching).mockClear();
            vi.mocked(tauri.listImagesStreaming).mockImplementation(
                async (_requestId, _directory, _recursive, _batchSize, onEvent) => {
                    const data = [...sampleImages, nested];
                    onEvent({ kind: 'batch', data });
                    return data.length;
                }
            );
            return tauri;
        }

        it('re-reads the folder with its subfolders and stays on the current file', async () => {
            const tauri = await mockSubtreeListing();
            galleryStore.state.currentIndex = 1;

            await galleryStore.setRecursive(true);

            expect(tauri.listImagesStreaming).toHaveBeenCalledWith(
                expect.any(Number),
                'C:\\test',
                true,
                200,
                expect.any(Function)
            );
            expect(galleryStore.state.recursive).toBe(true);
            expect(galleryStore.state.images.map((image) => image.name)).toContain('deep.png');
            expect(galleryStore.currentImage?.name).toBe('b.jpg');
            expect(tauri.startWatching).toHaveBeenCalledWith(['C:\\test'], true);
        });

        it('is turned off by opening another folder', async () => {
            await mockSubtreeListing();
            await galleryStore.setRecursive(true);

            await galleryStore.openDirectory('C:\\other');

            expect(galleryStore.state.recursive).toBe(false);
        });

        it('a file from a subfolder opens within the list without turning the mode off', async () => {
            await mockSubtreeListing();
            await galleryStore.setRecursive(true);

            const handled = await galleryStore.navigateToFile('c:/TEST/2026/deep.png');

            expect(handled).toBe(true);
            expect(galleryStore.state.recursive).toBe(true);
            expect(galleryStore.currentImage?.path).toBe(nested.path);
        });

        it('reconciles after its own write to a subfolder only when it is in the list', async () => {
            const tauri = await import('#lib/services/tauri/index.js');
            vi.mocked(tauri.probeListingPaths).mockClear();

            galleryStore.syncOwnWrites(['c:/test/2026/new.png']);
            await Promise.resolve();
            expect(tauri.probeListingPaths).not.toHaveBeenCalled();

            galleryStore.state.recursive = true;
            galleryStore.syncOwnWrites(['c:/test/2026/new.png']);
            await Promise.resolve();
            expect(tauri.probeListingPaths).toHaveBeenCalledWith('C:\\test', true, [
                'c:/test/2026/new.png'
            ]);
        });
    });
});
