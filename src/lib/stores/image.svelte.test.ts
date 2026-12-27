import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockLoadImage = vi.fn();
const mockLoadImagesBatch = vi.fn();
const mockTransformImage = vi.fn();
const mockLoadImageFrame = vi.fn();
const mockCancelBatches = vi.fn().mockResolvedValue(undefined);

vi.mock('#lib/services/tauri/index.js', () => ({
    loadImage: mockLoadImage,
    loadImagesBatch: mockLoadImagesBatch,
    transformImage: mockTransformImage,
    loadImageFrame: mockLoadImageFrame,
    cancelBatches: mockCancelBatches,
    setInterfaceZoom: vi.fn().mockResolvedValue(undefined)
}));

/** A backend reply the test resolves manually, so another call can overtake it. */
function deferred<T>() {
    let resolve: (value: T) => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const promise = new Promise<T>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}

function frame(data: string) {
    return { data, width: 100, height: 80, format: 'png' };
}

const mockSettings = {
    appearance: { maxZoomPercent: 600 },
    behavior: { zoomOnNavigate: 'fit' }
};

vi.mock('./settings.svelte', () => ({
    settingsStore: { state: mockSettings }
}));

describe('imageStore', () => {
    let imageStore: (typeof import('./image.svelte'))['imageStore'];

    beforeEach(async () => {
        vi.resetModules();

        vi.mocked(mockLoadImage).mockReset();
        vi.mocked(mockLoadImagesBatch).mockReset();
        vi.mocked(mockTransformImage).mockReset();
        vi.mocked(mockLoadImageFrame).mockReset();
        mockCancelBatches.mockClear();
        mockSettings.behavior.zoomOnNavigate = 'fit';

        const mod = await import('./image.svelte');
        imageStore = mod.imageStore;
    });

    describe('initial state', () => {
        it('has null path and data', () => {
            expect(imageStore.state.path).toBeNull();
            expect(imageStore.state.data).toBeNull();
        });

        it('has default zoom and pan', () => {
            expect(imageStore.state.zoom).toBe(1);
            expect(imageStore.state.panX).toBe(0);
            expect(imageStore.state.panY).toBe(0);
        });

        it('has no transforms', () => {
            expect(imageStore.state.rotation).toBe(0);
            expect(imageStore.state.flipHorizontal).toBe(false);
            expect(imageStore.state.flipVertical).toBe(false);
            expect(imageStore.state.inverted).toBe(false);
        });
    });

    describe('load', () => {
        it('loads image and updates state', async () => {
            mockLoadImage.mockResolvedValue({
                data: 'data:image/png;base64,abc',
                width: 800,
                height: 600,
                format: 'png'
            });

            await imageStore.load('C:\\test.png');

            expect(imageStore.state.path).toBe('C:\\test.png');
            expect(imageStore.state.data).toBe('data:image/png;base64,abc');
            expect(imageStore.state.width).toBe(800);
            expect(imageStore.state.height).toBe(600);
            expect(imageStore.state.format).toBe('png');
            expect(imageStore.state.loading).toBe(false);
        });

        it('tells a downscaled frame from a full one', async () => {
            mockLoadImage.mockResolvedValueOnce({ ...frame('panorama'), downscaled: true });
            await imageStore.load('C:\\panorama.tif');
            expect(imageStore.shownDownscaled).toBe(true);

            mockLoadImage.mockResolvedValueOnce({ ...frame('photo'), downscaled: false });
            await imageStore.load('C:\\photo.tif');
            expect(imageStore.shownDownscaled).toBe(false);
        });

        it('resets transforms on load', async () => {
            mockLoadImage.mockResolvedValue({
                data: 'data',
                width: 100,
                height: 100,
                format: 'png'
            });

            imageStore.state.rotation = 90;
            imageStore.state.flipHorizontal = true;
            imageStore.state.zoom = 2;

            await imageStore.load('C:\\test.png');

            expect(imageStore.state.rotation).toBe(0);
            expect(imageStore.state.flipHorizontal).toBe(false);
            expect(imageStore.state.zoom).toBe(1);
        });

        it('a repeated request for the same file resets nothing', async () => {
            mockLoadImage.mockResolvedValue({
                data: 'data',
                width: 100,
                height: 100,
                format: 'png'
            });

            await imageStore.load('C:\test.png');
            imageStore.state.zoom = 4;
            imageStore.state.rotation = 90;

            await imageStore.load('C:\test.png');

            expect(mockLoadImage).toHaveBeenCalledTimes(1);
            expect(imageStore.state.zoom).toBe(4);
            expect(imageStore.state.rotation).toBe(90);
        });

        it('force re-reads the file and keeps the view of a frame of the same size', async () => {
            mockLoadImage.mockResolvedValue({
                data: 'data',
                width: 100,
                height: 100,
                format: 'png'
            });

            await imageStore.load('C:\test.png');
            imageStore.state.zoom = 4;
            imageStore.state.panX = 30;
            imageStore.state.panY = -20;

            await imageStore.load('C:\test.png', { force: true });

            expect(mockLoadImage).toHaveBeenCalledTimes(2);
            expect(imageStore.state.zoom).toBe(4);
            expect(imageStore.state.panX).toBe(30);
            expect(imageStore.state.panY).toBe(-20);
        });

        it('force fits a frame whose size changed', async () => {
            mockLoadImage.mockResolvedValueOnce({
                data: 'data',
                width: 100,
                height: 100,
                format: 'png'
            });
            mockLoadImage.mockResolvedValueOnce({
                data: 'cropped',
                width: 60,
                height: 100,
                format: 'png'
            });

            await imageStore.load('C:\test.png');
            imageStore.state.zoom = 4;
            imageStore.state.panX = 30;

            await imageStore.load('C:\test.png', { force: true });

            expect(imageStore.state.zoom).toBe(1);
            expect(imageStore.state.panX).toBe(0);
        });

        it('after a failure the same file can be requested again', async () => {
            mockLoadImage.mockRejectedValueOnce(new Error('File not found'));
            mockLoadImage.mockResolvedValue({
                data: 'data',
                width: 100,
                height: 100,
                format: 'png'
            });

            await imageStore.load('C:\broken.png');
            expect(imageStore.state.error).not.toBeNull();

            await imageStore.load('C:\broken.png');

            expect(mockLoadImage).toHaveBeenCalledTimes(2);
            expect(imageStore.state.error).toBeNull();
        });

        describe('view while browsing', () => {
            /** An 800x600 window; frames wider than it fit by width. */
            async function openZoomed(path: string, width: number) {
                mockLoadImage.mockResolvedValueOnce({ data: path, width, height: width / 2 });
                imageStore.setViewport({
                    containerWidth: 800,
                    containerHeight: 600,
                    displayedWidth: 0,
                    displayedHeight: 0
                });
                await imageStore.load(path);
                imageStore.setZoom(4);
                imageStore.setPan(200, 100);
            }

            it('by default the next frame is fitted', async () => {
                await openZoomed('C:\\a\\1.png', 1600);
                mockLoadImage.mockResolvedValueOnce({ data: '2', width: 1600, height: 800 });

                await imageStore.load('C:\\a\\2.png');

                expect(imageStore.state.zoom).toBe(1);
                expect(imageStore.state.panX).toBe(0);
            });

            // A frame twice as large fits the same box, so zoom and pan stay the same.
            it('"keep" carries zoom and pan over as fractions of the frame', async () => {
                mockSettings.behavior.zoomOnNavigate = 'keep';
                await openZoomed('C:\\a\\1.png', 1600);
                mockLoadImage.mockResolvedValueOnce({ data: '2', width: 3200, height: 1600 });

                await imageStore.load('C:\\a\\2.png');

                expect(imageStore.state.zoom).toBe(4);
                expect(imageStore.state.panX).toBe(200);
                expect(imageStore.state.panY).toBe(100);
            });

            it('"keep" carries pan over in proportion to the fitted size', async () => {
                mockSettings.behavior.zoomOnNavigate = 'keep';
                await openZoomed('C:\\a\\1.png', 1600);
                // A narrow frame fits by height: 600x600 instead of 800x400.
                mockLoadImage.mockResolvedValueOnce({ data: '2', width: 600, height: 600 });

                await imageStore.load('C:\\a\\2.png');

                expect(imageStore.state.panX).toBe(150);
                expect(imageStore.state.panY).toBe(150);
            });

            it('"actual size" maps one image pixel to one screen pixel', async () => {
                mockSettings.behavior.zoomOnNavigate = 'actual';
                await openZoomed('C:\\a\\1.png', 1600);
                mockLoadImage.mockResolvedValueOnce({ data: '2', width: 2400, height: 1200 });

                await imageStore.load('C:\\a\\2.png');

                expect(imageStore.state.zoom).toBe(3);
                expect(imageStore.state.panX).toBe(0);
            });

            it.each([1, 1.5])(
                'at interface zoom %s the command and the "actual size" policy agree',
                async (interfaceScale) => {
                    const { uiScale } = await import('./uiScale.svelte');
                    await uiScale.apply(interfaceScale);
                    mockSettings.behavior.zoomOnNavigate = 'actual';
                    await openZoomed('C:\\a\\1.png', 1600);
                    mockLoadImage.mockResolvedValueOnce({ data: '2', width: 2400, height: 1200 });

                    await imageStore.load('C:\\a\\2.png');
                    const byPolicy = imageStore.state.zoom;
                    imageStore.setZoom(1);
                    imageStore.zoomToActualSize();

                    // 2400 image pixels fitted into 800 points of the window.
                    expect(byPolicy).toBeCloseTo(3 / interfaceScale, 10);
                    expect(imageStore.state.zoom).toBe(byPolicy);
                }
            );

            it('opening another folder fits the frame under any policy', async () => {
                mockSettings.behavior.zoomOnNavigate = 'keep';
                await openZoomed('C:\\a\\1.png', 1600);
                mockLoadImage.mockResolvedValueOnce({ data: '2', width: 1600, height: 800 });

                await imageStore.load('C:\\b\\1.png');

                expect(imageStore.state.zoom).toBe(1);
                expect(imageStore.state.panX).toBe(0);
            });
        });

        it('sets error on load failure', async () => {
            mockLoadImage.mockRejectedValue(new Error('File not found'));

            await imageStore.load('C:\\missing.png');

            expect(imageStore.state.error).toContain('File not found');
            expect(imageStore.state.loading).toBe(false);
        });

        describe('fast browsing', () => {
            const cancelled = { code: 'cancelled', params: {}, detail: 'Operation cancelled' };

            function requestIdOf(call: number): number {
                return mockLoadImage.mock.calls[call][1];
            }

            it('cancels loads that the next file has overtaken', async () => {
                const answers = ['a', 'b', 'c'].map(() => deferred<ReturnType<typeof frame>>());
                for (const answer of answers) mockLoadImage.mockReturnValueOnce(answer.promise);

                const loads = ['a', 'b', 'c'].map((name) =>
                    imageStore.load(`C:\\photos\\${name}.tif`)
                );
                answers[2].resolve(frame('asset:c'));
                await loads[2];

                expect(mockCancelBatches.mock.calls).toEqual([
                    [[requestIdOf(0)]],
                    [[requestIdOf(1)]]
                ]);
                expect(imageStore.state.data).toBe('asset:c');
            });

            it('returning to a cancelled file loads it again', async () => {
                const first = deferred<ReturnType<typeof frame>>();
                mockLoadImage
                    .mockReturnValueOnce(first.promise)
                    .mockResolvedValueOnce(frame('asset:b'))
                    .mockResolvedValueOnce(frame('asset:a'));

                const abandoned = imageStore.load('C:\\photos\\a.tif');
                await imageStore.load('C:\\photos\\b.tif');
                await imageStore.load('C:\\photos\\a.tif');
                first.reject(cancelled);
                await abandoned;

                expect(mockLoadImage).toHaveBeenCalledTimes(3);
                expect(mockLoadImage.mock.calls[2][0]).toBe('C:\\photos\\a.tif');
                expect(requestIdOf(2)).not.toBe(requestIdOf(0));
                expect(imageStore.state.data).toBe('asset:a');
                expect(imageStore.state.error).toBeNull();
            });
        });

        it('a repeated request waits for the load in progress', async () => {
            const reply = deferred<ReturnType<typeof frame>>();
            mockLoadImage.mockReturnValueOnce(reply.promise);
            void imageStore.load('C:\\photos\\a.tif');

            const repeated = imageStore.load('C:\\photos\\a.tif');
            reply.resolve(frame('asset:a'));
            await repeated;

            expect(mockLoadImage).toHaveBeenCalledOnce();
            expect(imageStore.shows('C:\\photos\\a.tif')).toBe(true);
        });

        describe('the file the view state belongs to', () => {
            beforeEach(async () => {
                mockLoadImage.mockResolvedValueOnce(frame('asset:a'));
                await imageStore.load('C:\\photos\\a.png');
                mockTransformImage.mockResolvedValue(frame('rotated a'));
                await imageStore.rotate(90);
            });

            it('while the next file loads, the rotation shown belongs to neither file', async () => {
                const next = deferred<ReturnType<typeof frame>>();
                mockLoadImage.mockReturnValueOnce(next.promise);

                const loading = imageStore.load('C:\\photos\\b.png');

                expect(imageStore.state.rotation).toBe(90);
                expect(imageStore.shows('C:\\photos\\a.png')).toBe(false);
                expect(imageStore.shows('C:\\photos\\b.png')).toBe(false);

                next.resolve(frame('asset:b'));
                await loading;

                expect(imageStore.shows('C:\\photos\\b.png')).toBe(true);
            });

            it('a file that failed to load is not shown', async () => {
                mockLoadImage.mockRejectedValueOnce(new Error('File not found'));

                await imageStore.load('C:\\photos\\b.png');

                expect(imageStore.state.path).toBe('C:\\photos\\a.png');
                expect(imageStore.shows('C:\\photos\\a.png')).toBe(false);
                expect(imageStore.shows('C:\\photos\\b.png')).toBe(false);
            });

            it('a rotation does not replace the error of an unreadable file with the previous frame', async () => {
                mockLoadImage.mockRejectedValueOnce(new Error('File not found'));
                await imageStore.load('C:\\photos\\b.png');
                mockTransformImage.mockClear();

                await imageStore.rotate(90);

                expect(mockTransformImage).not.toHaveBeenCalled();
                expect(imageStore.state.error).toContain('File not found');
            });

            it('a frame being reread does not belong to the changed file yet', async () => {
                const reread = deferred<ReturnType<typeof frame>>();
                mockLoadImage.mockReturnValueOnce(reread.promise);

                imageStore.contentChanged('C:\\photos\\a.png');
                expect(imageStore.shows('C:\\photos\\a.png')).toBe(false);

                reread.resolve(frame('asset:a'));
                await vi.waitFor(() => expect(imageStore.shows('C:\\photos\\a.png')).toBe(true));
                expect(imageStore.state.rotation).toBe(0);
            });
        });

        describe('writing the shown view into its file', () => {
            const path = 'C:\\photos\\a.png';
            let stop: () => void;

            beforeEach(async () => {
                mockLoadImage.mockResolvedValue(frame('asset:a'));
                await imageStore.load(path);
                mockLoadImage.mockClear();
                stop = () => {};
            });

            afterEach(() => stop());

            it('the view cannot be applied again until the written file is reread', async () => {
                const write = deferred<string>();
                const reread = deferred<ReturnType<typeof frame>>();
                mockLoadImage.mockReturnValueOnce(reread.promise);

                const writing = imageStore.writeFrom(path, () => write.promise);
                expect(imageStore.shows(path)).toBe(false);
                write.resolve(path);
                await writing;
                expect(imageStore.shows(path)).toBe(false);

                reread.resolve(frame('asset:a'));
                await vi.waitFor(() => expect(imageStore.shows(path)).toBe(true));
            });

            it('a reread the gallery already requested is not repeated', async () => {
                const { onOwnWrites, reportOwnWrites } =
                    await import('#lib/services/own-writes.js');
                stop = onOwnWrites(async (paths) => {
                    await new Promise((resolve) => setTimeout(resolve, 0));
                    for (const written of paths) imageStore.contentChanged(written);
                });

                await imageStore.writeFrom(path, async () => {
                    reportOwnWrites([path]);
                    return path;
                });

                expect(mockLoadImage).toHaveBeenCalledTimes(1);
            });

            it('a failed write and a copy leave the shown frame to its file', async () => {
                await expect(
                    imageStore.writeFrom(path, () => Promise.reject(new Error('disk full')))
                ).rejects.toThrow('disk full');
                expect(imageStore.shows(path)).toBe(true);

                await imageStore.writeFrom(path, async () => 'C:\\photos\\a_crop.png');
                expect(imageStore.shows(path)).toBe(true);
                expect(mockLoadImage).not.toHaveBeenCalled();
            });
        });

        describe('a frame the WebView cannot decode', () => {
            it('a late failure does not cancel the load of the next file', async () => {
                mockLoadImage.mockResolvedValueOnce(frame('asset:a'));
                await imageStore.load('C:\\photos\\a.png');
                const next = deferred<ReturnType<typeof frame>>();
                mockLoadImage.mockReturnValueOnce(next.promise);

                const loading = imageStore.load('C:\\photos\\b.png');
                imageStore.setDecodeError('asset:a', 'decode failed');
                next.resolve(frame('asset:b'));
                await loading;

                expect(mockLoadImage).toHaveBeenCalledTimes(2);
                expect(imageStore.state.data).toBe('asset:b');
                expect(imageStore.state.error).toBeNull();
            });

            it('a missing or damaged cached frame is rebuilt once', async () => {
                mockLoadImage
                    .mockResolvedValueOnce(frame('rendered-1'))
                    .mockResolvedValueOnce(frame('rendered-2'));
                await imageStore.load('C:\\photos\\scan.tif');

                imageStore.setDecodeError('rendered-1', 'decode failed');
                await vi.waitFor(() => expect(imageStore.state.loading).toBe(false));

                expect(mockLoadImage.mock.calls.map(([, , rebuild]) => rebuild)).toEqual([
                    false,
                    true
                ]);
                expect(imageStore.state.data).toMatch(/^rendered-2\?t=/);
                expect(imageStore.state.error).toBeNull();
            });

            it('a failure of the rebuilt frame is shown', async () => {
                mockLoadImage
                    .mockResolvedValueOnce(frame('broken'))
                    .mockResolvedValueOnce(frame('broken'));
                await imageStore.load('C:\\photos\\cut.png');
                imageStore.setDecodeError('broken', 'decode failed');
                await vi.waitFor(() => expect(imageStore.state.loading).toBe(false));

                imageStore.setDecodeError(imageStore.state.data, 'decode failed');

                expect(mockLoadImage).toHaveBeenCalledTimes(2);
                expect(imageStore.state.error).toBe('decode failed');
            });
        });
    });

    describe('zoom', () => {
        it('setZoom clamps to min 0.1', () => {
            imageStore.setZoom(0.01);
            expect(imageStore.state.zoom).toBe(0.1);
        });

        it('setZoom clamps to maxZoomPercent', () => {
            imageStore.setZoom(100);
            expect(imageStore.state.zoom).toBe(6);
        });

        it('zoomIn multiplies by 1.2', () => {
            imageStore.state.zoom = 1;
            imageStore.zoomIn();
            expect(imageStore.state.zoom).toBeCloseTo(1.2);
        });

        it('zoomOut divides by 1.2', () => {
            imageStore.state.zoom = 1.2;
            imageStore.zoomOut();
            expect(imageStore.state.zoom).toBeCloseTo(1);
        });

        it('resetZoom sets zoom to 1 and pan to 0', () => {
            imageStore.state.zoom = 3;
            imageStore.state.panX = 100;
            imageStore.state.panY = -50;
            imageStore.resetZoom();
            expect(imageStore.state.zoom).toBe(1);
            expect(imageStore.state.panX).toBe(0);
            expect(imageStore.state.panY).toBe(0);
        });
    });

    describe('pan', () => {
        it('setPan updates coordinates', () => {
            imageStore.setPan(50, -30);
            expect(imageStore.state.panX).toBe(50);
            expect(imageStore.state.panY).toBe(-30);
        });

        it('without a measured window the pan is unbounded', () => {
            imageStore.setPan(100_000, 100_000);
            expect(imageStore.state.panX).toBe(100_000);
        });

        it('a frame larger than the window can move past the edge, leaving a strip in the window', () => {
            imageStore.setViewport({
                containerWidth: 800,
                containerHeight: 600,
                displayedWidth: 1000,
                displayedHeight: 900
            });

            imageStore.setPan(10_000, -10_000);

            expect(imageStore.state.panX).toBe(836);
            expect(imageStore.state.panY).toBe(-686);
        });

        it('a frame smaller than the window can move past the edge, leaving a strip in the window', () => {
            imageStore.setViewport({
                containerWidth: 800,
                containerHeight: 600,
                displayedWidth: 400,
                displayedHeight: 40
            });

            imageStore.setPan(500, -10_000);

            expect(imageStore.state.panX).toBe(500);
            expect(imageStore.state.panY).toBe(-280);
        });

        it('the limit grows with zoom without a jump, and zooming out brings the frame back', () => {
            imageStore.setViewport({
                containerWidth: 800,
                containerHeight: 600,
                displayedWidth: 800,
                displayedHeight: 600
            });

            imageStore.setZoom(0.999);
            imageStore.setPan(0, 10_000);
            const below = imageStore.state.panY;
            imageStore.setZoom(1.001);
            imageStore.setPan(0, 10_000);
            expect(imageStore.state.panY - below).toBeCloseTo(0.6, 5);

            imageStore.setZoom(2);
            imageStore.setPan(10_000, 0);
            expect(imageStore.state.panX).toBe(1136);

            imageStore.setZoom(1);
            expect(imageStore.state.panX).toBe(736);
        });
    });

    describe('zoom around a point', () => {
        /** Frame coordinate under the cursor, in points of the fitted frame. */
        function under(cursor: number): number {
            return (cursor - imageStore.state.panX) / imageStore.state.zoom;
        }

        beforeEach(() => {
            imageStore.setViewport({
                containerWidth: 1000,
                containerHeight: 800,
                displayedWidth: 500,
                displayedHeight: 400
            });
            imageStore.setZoom(2);
        });

        it('zooming out at the pan limit keeps the point under the cursor', () => {
            imageStore.setPan(10_000, 0);
            expect(imageStore.state.panX).toBe(936);
            const before = under(400);

            imageStore.zoomAround(1.9, 400, 0);

            expect(under(400)).toBeCloseTo(before, 5);
            expect(imageStore.state.panX).toBeCloseTo(909.2, 5);
        });

        it('the pan stays within the limit of the new zoom', () => {
            imageStore.setPan(10_000, 0);

            imageStore.zoomAround(1, 936, 0);

            expect(imageStore.state.panX).toBe(686);
        });
    });

    describe('fitMode', () => {
        it('setFitMode resets zoom and pan', () => {
            imageStore.state.zoom = 2.5;
            imageStore.state.panX = 100;
            imageStore.setFitMode('cover');
            expect(imageStore.state.fitMode).toBe('cover');
            expect(imageStore.state.zoom).toBe(1);
            expect(imageStore.state.panX).toBe(0);
        });
    });

    describe('transforms', () => {
        beforeEach(async () => {
            mockLoadImage.mockResolvedValue({
                data: 'original',
                width: 800,
                height: 600,
                format: 'png'
            });
            await imageStore.load('C:\\test.png');
        });

        it('rotate updates rotation state', async () => {
            mockTransformImage.mockResolvedValue({ data: 'rotated', width: 600, height: 800 });
            await imageStore.rotate(90);
            expect(imageStore.state.rotation).toBe(90);
        });

        it('rotate wraps around 360', async () => {
            mockTransformImage.mockResolvedValue({ data: 'r', width: 800, height: 600 });
            imageStore.state.rotation = 270;
            await imageStore.rotate(180);
            expect(imageStore.state.rotation).toBe(90);
        });

        it('flipH toggles flipHorizontal', async () => {
            mockTransformImage.mockResolvedValue({ data: 'flipped' });
            await imageStore.flipH();
            expect(imageStore.state.flipHorizontal).toBe(true);
            await imageStore.flipH();
            expect(imageStore.state.flipHorizontal).toBe(false);
        });

        it('flipV toggles flipVertical', async () => {
            mockTransformImage.mockResolvedValue({ data: 'flipped' });
            await imageStore.flipV();
            expect(imageStore.state.flipVertical).toBe(true);
        });

        it('invert toggles inverted', async () => {
            mockTransformImage.mockResolvedValue({ data: 'inverted' });
            await imageStore.invert();
            expect(imageStore.state.inverted).toBe(true);
        });

        it('a transform that succeeds after a failed one shows the frame again', async () => {
            mockTransformImage.mockRejectedValueOnce(new Error('decode failed'));
            await imageStore.rotate(90);
            expect(imageStore.state.error).not.toBeNull();

            mockTransformImage.mockResolvedValueOnce({ data: 'rotated', width: 800, height: 600 });
            await imageStore.rotate(90);
            expect(imageStore.state.error).toBeNull();

            mockTransformImage.mockRejectedValueOnce(new Error('decode failed'));
            await imageStore.rotate(90);
            await imageStore.resetTransforms();
            expect(imageStore.state.error).toBeNull();
        });

        describe('the transform of the frame on screen', () => {
            const upright = {
                rotation: 0,
                flipHorizontal: false,
                flipVertical: false,
                inverted: false
            };

            it('changes together with the pixels', async () => {
                const reply = deferred<ReturnType<typeof frame>>();
                mockTransformImage.mockReturnValueOnce(reply.promise);

                const rotating = imageStore.rotate(90);
                expect(imageStore.state.rotation).toBe(90);
                expect(imageStore.shownTransform).toEqual(upright);

                reply.resolve(frame('rotated'));
                await rotating;
                expect(imageStore.shownTransform).toEqual({ ...upright, rotation: 90 });

                await imageStore.resetTransforms();
                expect(imageStore.shownTransform).toEqual(upright);
            });

            it('stays when the new one fails', async () => {
                mockTransformImage.mockResolvedValueOnce(frame('flipped'));
                await imageStore.flipH();
                mockTransformImage.mockRejectedValueOnce(new Error('decode failed'));

                await imageStore.rotate(90);

                expect(imageStore.shownTransform).toEqual({ ...upright, flipHorizontal: true });
            });

            it('arrives with a page requested for the turned view', async () => {
                imageStore.state.frameCount = 3;
                mockTransformImage.mockResolvedValueOnce(frame('rotated'));
                await imageStore.rotate(90);
                const page = deferred<ReturnType<typeof frame>>();
                mockTransformImage.mockReturnValueOnce(page.promise);
                mockTransformImage.mockResolvedValueOnce(frame('turned page 2'));

                const turning = imageStore.setFrame(1);
                await imageStore.rotate(90);
                expect(imageStore.shownTransform).toEqual({ ...upright, rotation: 90 });
                page.resolve(frame('page 2'));
                await turning;

                expect(imageStore.state.data).toBe('turned page 2');
                expect(imageStore.shownTransform).toEqual({ ...upright, rotation: 180 });
            });

            it('is reset by another file', async () => {
                mockTransformImage.mockResolvedValueOnce(frame('rotated'));
                await imageStore.rotate(90);

                await imageStore.load('C:\\other.png');

                expect(imageStore.shownTransform).toEqual(upright);
            });
        });

        it('resetTransforms restores original data and dimensions', async () => {
            mockTransformImage.mockResolvedValue({ data: 'transformed', width: 600, height: 800 });
            await imageStore.rotate(90);
            // A 90 degree rotation swaps the sides.
            expect([imageStore.state.width, imageStore.state.height]).toEqual([600, 800]);

            await imageStore.resetTransforms();
            expect(imageStore.state.rotation).toBe(0);
            expect(imageStore.state.flipHorizontal).toBe(false);
            expect(imageStore.state.data).toBe('original');
            expect([imageStore.state.width, imageStore.state.height]).toEqual([800, 600]);
        });
    });

    describe('embedded profile', () => {
        beforeEach(async () => {
            mockLoadImage.mockResolvedValue({ data: 'managed', width: 10, height: 10 });
            await imageStore.load('C:\\a\\1.jpg');
        });

        it('turning it off shows a copy without the profile', async () => {
            mockLoadImageFrame.mockResolvedValue({ data: 'unmanaged', width: 10, height: 10 });

            await imageStore.setColorManaged(false);

            expect(mockLoadImageFrame).toHaveBeenCalledWith(
                'C:\\a\\1.jpg',
                0,
                false,
                expect.any(Number),
                false
            );
            expect(imageStore.state.data).toBe('unmanaged');
            expect(imageStore.state.colorManaged).toBe(false);
        });

        it('a rotation without the profile also goes without the profile', async () => {
            mockLoadImageFrame.mockResolvedValue({ data: 'unmanaged', width: 10, height: 10 });
            mockTransformImage.mockResolvedValue({ data: 'rotated', width: 10, height: 10 });
            await imageStore.setColorManaged(false);

            await imageStore.rotate(90);

            expect(mockTransformImage).toHaveBeenCalledWith(
                'C:\\a\\1.jpg',
                90,
                false,
                false,
                false,
                0,
                false,
                expect.any(Number)
            );
        });

        it('the next file opens with the profile', async () => {
            mockLoadImageFrame.mockResolvedValue({ data: 'unmanaged', width: 10, height: 10 });
            await imageStore.setColorManaged(false);

            await imageStore.load('C:\\a\\2.jpg');

            expect(imageStore.state.colorManaged).toBe(true);
        });

        it('for a rotated frame the copy without the profile arrives rotated in one request', async () => {
            mockTransformImage.mockResolvedValueOnce({ data: 'rotated', width: 10, height: 10 });
            await imageStore.rotate(90);
            mockTransformImage.mockResolvedValueOnce(frame('rotated unmanaged'));

            await imageStore.setColorManaged(false);

            expect(mockLoadImageFrame).not.toHaveBeenCalled();
            expect(mockTransformImage).toHaveBeenLastCalledWith(
                'C:\\a\\1.jpg',
                90,
                false,
                false,
                false,
                0,
                false,
                expect.any(Number)
            );
            expect(imageStore.state.data).toBe('rotated unmanaged');
        });
    });

    describe('frames of a multi-page file', () => {
        it('a page response is not shown after the file changed', async () => {
            mockLoadImage.mockResolvedValue({ data: 'first', width: 10, height: 10 });
            await imageStore.load('C:\\a\\scan.tiff');
            imageStore.state.frameCount = 3;
            const page = deferred<ReturnType<typeof frame>>();
            mockLoadImageFrame.mockReturnValue(page.promise);

            const turning = imageStore.setFrame(1);
            mockLoadImage.mockResolvedValue({ data: 'other', width: 10, height: 10 });
            await imageStore.load('C:\\a\\other.jpg');
            page.resolve(frame('page 2'));
            await turning;

            expect(imageStore.state.data).toBe('other');
            expect(imageStore.state.frameIndex).toBe(0);
        });

        describe('requests before a response', () => {
            beforeEach(async () => {
                mockLoadImage.mockResolvedValue({ data: 'first', width: 10, height: 10 });
                await imageStore.load('C:\\a\\scan.tiff');
                imageStore.state.frameCount = 4;
            });

            it('two presses before a response advance two pages', async () => {
                const second = deferred<ReturnType<typeof frame>>();
                const third = deferred<ReturnType<typeof frame>>();
                mockLoadImageFrame
                    .mockReturnValueOnce(second.promise)
                    .mockReturnValueOnce(third.promise);

                const first = imageStore.nextFrame();
                const next = imageStore.nextFrame();
                third.resolve(frame('page 3'));
                second.resolve(frame('page 2'));
                await Promise.all([first, next]);

                expect(mockLoadImageFrame).toHaveBeenLastCalledWith(
                    'C:\\a\\scan.tiff',
                    2,
                    true,
                    expect.any(Number),
                    true
                );
                expect(imageStore.state.frameIndex).toBe(2);
                expect(imageStore.state.data).toBe('page 3');
            });

            it('a new request cancels the previous one on the backend', async () => {
                const second = deferred<ReturnType<typeof frame>>();
                mockLoadImageFrame
                    .mockReturnValueOnce(second.promise)
                    .mockResolvedValueOnce(frame('page 3'));

                const first = imageStore.nextFrame();
                const [, , , abandoned] = mockLoadImageFrame.mock.calls[0];
                await imageStore.nextFrame();
                second.resolve(frame('page 2'));
                await first;

                expect(mockCancelBatches.mock.calls.flat(2)).toContain(abandoned);
                const [, , , latest] = mockLoadImageFrame.mock.calls[1];
                expect(mockCancelBatches.mock.calls.flat(2)).not.toContain(latest);
            });

            it('changing the profile during a transition requests a new page', async () => {
                const page = deferred<ReturnType<typeof frame>>();
                const unmanaged = deferred<ReturnType<typeof frame>>();
                mockLoadImageFrame
                    .mockReturnValueOnce(page.promise)
                    .mockReturnValueOnce(unmanaged.promise);

                const turning = imageStore.setFrame(1);
                const switching = imageStore.setColorManaged(false);
                page.resolve(frame('page 2'));
                unmanaged.resolve(frame('page 2 unmanaged'));
                await Promise.all([turning, switching]);

                expect(mockLoadImageFrame).toHaveBeenLastCalledWith(
                    'C:\\a\\scan.tiff',
                    1,
                    false,
                    expect.any(Number),
                    true
                );
                expect(imageStore.state.frameIndex).toBe(1);
                expect(imageStore.state.colorManaged).toBe(false);
                expect(imageStore.state.data).toBe('page 2 unmanaged');
            });

            it('after a failure the shown page is unchanged and the request can be repeated', async () => {
                mockLoadImageFrame.mockRejectedValueOnce(new Error('decode failed'));

                await imageStore.setColorManaged(false);

                expect(imageStore.state.colorManaged).toBe(true);
                expect(imageStore.state.data).toBe('first');
                expect(imageStore.state.error).not.toBeNull();

                mockLoadImageFrame.mockResolvedValueOnce(frame('unmanaged'));
                await imageStore.setColorManaged(false);

                expect(mockLoadImageFrame).toHaveBeenCalledTimes(2);
                expect(imageStore.state.colorManaged).toBe(false);
                expect(imageStore.state.data).toBe('unmanaged');
                expect(imageStore.state.error).toBeNull();
            });

            it('a rotation during a transition applies to the new page', async () => {
                const page = deferred<ReturnType<typeof frame>>();
                mockLoadImageFrame.mockReturnValueOnce(page.promise);
                mockTransformImage.mockResolvedValue(frame('page 2 rotated'));

                const turning = imageStore.setFrame(1);
                await imageStore.rotate(90);
                page.resolve(frame('page 2'));
                await turning;

                expect(mockTransformImage).toHaveBeenCalledTimes(1);
                expect(mockTransformImage).toHaveBeenCalledWith(
                    'C:\\a\\scan.tiff',
                    90,
                    false,
                    false,
                    false,
                    1,
                    true,
                    expect.any(Number)
                );
                expect(imageStore.state.data).toBe('page 2 rotated');
            });

            it('a page turned under a rotation is decoded once, already rotated', async () => {
                mockTransformImage.mockResolvedValue(frame('rotated'));
                await imageStore.rotate(90);
                mockTransformImage.mockResolvedValue(frame('page 2 rotated'));

                await imageStore.nextFrame();

                expect(mockLoadImageFrame).not.toHaveBeenCalled();
                expect(mockTransformImage).toHaveBeenLastCalledWith(
                    'C:\\a\\scan.tiff',
                    90,
                    false,
                    false,
                    false,
                    1,
                    true,
                    expect.any(Number)
                );
                expect(imageStore.state.data).toBe('page 2 rotated');
            });

            it('resetting a page that arrived rotated requests it without the rotation', async () => {
                mockTransformImage.mockResolvedValue(frame('page 2 rotated'));
                await imageStore.rotate(90);
                await imageStore.nextFrame();
                mockLoadImageFrame.mockResolvedValue(frame('page 2'));

                await imageStore.resetTransforms();

                expect(mockLoadImageFrame).toHaveBeenCalledWith(
                    'C:\\a\\scan.tiff',
                    1,
                    true,
                    expect.any(Number),
                    true
                );
                expect(imageStore.state.data).toBe('page 2');
            });
        });
    });

    describe('animation frames', () => {
        beforeEach(async () => {
            mockLoadImage.mockResolvedValue({ data: 'asset:clip.gif', width: 10, height: 10 });
            await imageStore.load('C:\\a\\clip.gif');
            imageStore.state.frameCount = 3;
            imageStore.state.frameKind = 'animation';
        });

        it('"first" holds frame zero still instead of playing the file', async () => {
            mockLoadImageFrame.mockResolvedValue(frame('frame 1'));

            await imageStore.setFrame(0);

            expect(mockLoadImageFrame).toHaveBeenCalledWith(
                'C:\\a\\clip.gif',
                0,
                true,
                expect.any(Number),
                true
            );
            expect(imageStore.state.still).toBe(true);
            expect(imageStore.state.data).toBe('frame 1');
        });

        it('"play" hands the file back after a held frame', async () => {
            mockLoadImageFrame.mockResolvedValueOnce(frame('frame 2'));
            await imageStore.nextFrame();
            mockLoadImageFrame.mockResolvedValueOnce(frame('asset:clip.gif'));

            await imageStore.play();

            expect(mockLoadImageFrame).toHaveBeenLastCalledWith(
                'C:\\a\\clip.gif',
                0,
                true,
                expect.any(Number),
                false
            );
            expect(imageStore.state.still).toBe(false);
            expect(imageStore.state.frameIndex).toBe(0);
        });

        describe('under a rotation', () => {
            it('the playing file is replaced by one still frame', async () => {
                mockTransformImage.mockResolvedValue(frame('rotated frame 1'));

                await imageStore.rotate(90);

                expect(imageStore.state.still).toBe(true);
                expect(imageStore.state.data).toBe('rotated frame 1');
            });

            it('"play" is refused because the backend returns one frame', async () => {
                mockLoadImageFrame.mockResolvedValue(frame('frame 2'));
                await imageStore.nextFrame();
                mockTransformImage.mockResolvedValue(frame('rotated frame 2'));
                await imageStore.rotate(90);
                mockLoadImageFrame.mockClear();

                await imageStore.play();

                expect(mockLoadImageFrame).not.toHaveBeenCalled();
                expect(mockTransformImage).toHaveBeenCalledTimes(1);
                expect(imageStore.state.still).toBe(true);
                expect(imageStore.state.data).toBe('rotated frame 2');
            });

            it.each([
                ['a rotation back', () => imageStore.rotate(90), () => imageStore.rotate(-90)],
                ['a second flip', () => imageStore.flipH(), () => imageStore.flipH()]
            ])('%s resumes the playing file', async (_name, apply, undo) => {
                mockTransformImage.mockResolvedValue(frame('transformed frame 1'));
                await apply();

                await undo();

                expect(mockTransformImage).toHaveBeenCalledTimes(1);
                expect(imageStore.state.still).toBe(false);
                expect(imageStore.state.data).toBe('asset:clip.gif');
            });

            it('a rotation back keeps a frame the user stopped on', async () => {
                mockLoadImageFrame.mockResolvedValueOnce(frame('frame 2'));
                await imageStore.nextFrame();
                mockTransformImage.mockResolvedValue(frame('rotated frame 2'));

                await imageStore.rotate(90);
                await imageStore.rotate(-90);
                expect(imageStore.state.still).toBe(true);
                expect(imageStore.state.data).toBe('frame 2');

                mockLoadImageFrame.mockResolvedValueOnce(frame('asset:clip.gif'));
                await imageStore.play();
                expect(imageStore.state.still).toBe(false);
            });

            it('resetting the rotation resumes the playing file', async () => {
                mockTransformImage.mockResolvedValue(frame('rotated frame 1'));
                await imageStore.rotate(90);

                await imageStore.resetTransforms();

                expect(imageStore.state.still).toBe(false);
                expect(imageStore.state.data).toBe('asset:clip.gif');
            });
        });
    });

    describe('clear', () => {
        it('resets all state', async () => {
            mockLoadImage.mockResolvedValue({
                data: 'data',
                width: 100,
                height: 100,
                format: 'png'
            });
            await imageStore.load('C:\\test.png');

            imageStore.clear();

            expect(imageStore.state.path).toBeNull();
            expect(imageStore.state.data).toBeNull();
            expect(imageStore.state.width).toBe(0);
            expect(imageStore.state.height).toBe(0);
            expect(imageStore.state.loading).toBe(false);
            expect(imageStore.state.error).toBeNull();
        });

        it('a load response that arrives after clearing does not bring the file back', async () => {
            const answer = deferred<ReturnType<typeof frame>>();
            mockLoadImage.mockReturnValue(answer.promise);

            const loading = imageStore.load('C:\\photos\\a.jpg');
            imageStore.clear();
            answer.resolve(frame('asset:a'));
            await loading;

            expect(imageStore.state.path).toBeNull();
            expect(imageStore.state.data).toBeNull();
        });

        it('a rotation that arrives after a reset is not applied over it', async () => {
            mockLoadImage.mockResolvedValue(frame('original'));
            await imageStore.load('C:\\photos\\a.jpg');
            const answer = deferred<ReturnType<typeof frame>>();
            mockTransformImage.mockReturnValue(answer.promise);

            const rotating = imageStore.rotate(90);
            await imageStore.resetTransforms();
            answer.resolve({ ...frame('rotated'), width: 80, height: 100 });
            await rotating;

            expect(imageStore.state.data).toBe('original');
            expect(imageStore.state.rotation).toBe(0);
            expect(imageStore.state.width).toBe(100);
        });
    });

    describe('file content change', () => {
        it('the shown file is re-read', async () => {
            mockLoadImage.mockResolvedValueOnce(frame('v1')).mockResolvedValueOnce({
                ...frame('v2'),
                width: 50
            });
            await imageStore.load('C:\\photos\\a.png');

            imageStore.contentChanged('C:\\photos\\a.png');

            await vi.waitFor(() => expect(imageStore.state.width).toBe(50));
            expect(imageStore.state.data).toMatch(/^v2/);
        });

        it('a file that is not shown is not loaded', async () => {
            mockLoadImage.mockResolvedValue(frame('a'));
            await imageStore.load('C:\\photos\\a.png');

            imageStore.contentChanged('C:\\photos\\b.png');

            expect(mockLoadImage).toHaveBeenCalledTimes(1);
        });

        it('re-reads of the same content share one request', async () => {
            mockLoadImage.mockResolvedValue(frame('a'));
            await imageStore.load('C:\\photos\\a.png');
            mockLoadImage.mockClear();

            imageStore.contentChanged('C:\\photos\\a.png');
            await imageStore.load('C:\\photos\\a.png', { force: true });

            expect(mockLoadImage).toHaveBeenCalledTimes(1);
        });

        it('a prefetch sent before an edit does not put the old frame into the cache', async () => {
            const answer = deferred<[string, ReturnType<typeof frame> | null][]>();
            mockLoadImagesBatch.mockReturnValue(answer.promise);
            const images = ['a', 'b'].map((name) => ({
                path: `C:\\photos\\${name}.png`,
                name: `${name}.png`,
                extension: 'png',
                size: 1,
                modified: 0,
                created: 0,
                isRaw: false,
                isArchive: false
            }));

            imageStore.preloadAdaptive(images, 0);
            await vi.waitFor(() => expect(mockLoadImagesBatch).toHaveBeenCalled());
            imageStore.invalidateCache('C:\\photos\\b.png');
            answer.resolve([['C:\\photos\\b.png', frame('stale-prefetch')]]);
            await new Promise((settled) => setTimeout(settled, 0));
            mockLoadImage.mockResolvedValue(frame('fresh'));

            await imageStore.load('C:\\photos\\b.png');

            expect(imageStore.state.data).toBe('fresh');
        });

        it('a prefetch window served entirely from the cache cancels the previous one', async () => {
            mockLoadImage.mockResolvedValue(frame('a'));
            await imageStore.load('C:\\photos\\a.png');
            mockLoadImagesBatch.mockReturnValue(deferred().promise);
            const images = ['a', 'b'].map((name) => ({
                path: `C:\\photos\\${name}.png`,
                name: `${name}.png`,
                extension: 'png',
                size: 1,
                modified: 0,
                created: 0,
                isRaw: false,
                isArchive: false
            }));
            imageStore.preloadAdaptive(images, 0);
            await vi.waitFor(() => expect(mockLoadImagesBatch).toHaveBeenCalled());
            const [requestId] = mockLoadImagesBatch.mock.calls[0];

            imageStore.preloadAdaptive(images, 1);

            await vi.waitFor(() =>
                expect(mockCancelBatches.mock.calls.flat(2)).toContain(requestId)
            );
        });
    });
});
