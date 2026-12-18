import { describe, it, expect, beforeEach, vi } from 'vitest';
import { installFakeCanvas } from '#lib/components/designer/history/fakeCanvas.js';
import { designerStore } from './designer.svelte';

installFakeCanvas();

const WIDTH = 64;
const HEIGHT = 48;

function newDocument(): void {
    designerStore.activate('', WIDTH, HEIGHT);
    designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
}

function layerIds(): string[] {
    return designerStore.state.layers.map((layer) => layer.id);
}

beforeEach(newDocument);

describe('layer composition', () => {
    // This is how an SVG without intrinsic size takes the document's logical size.
    it('the document picture is placed into the background at document size', () => {
        const picture = new OffscreenCanvas(WIDTH / 2, HEIGHT / 2);
        const pictureContext = picture.getContext('2d')!;
        pictureContext.fillStyle = '#ff0000';
        pictureContext.fillRect(0, 0, WIDTH / 2, HEIGHT / 2);

        designerStore.initLayers(WIDTH, HEIGHT, picture, 'Background');

        const [background] = designerStore.state.layers;
        const pixels = background.canvas!.getContext('2d')!.getImageData(0, 0, WIDTH, HEIGHT);
        const last = (WIDTH * HEIGHT - 1) * 4;
        expect([...pixels.data.slice(0, 4)]).toEqual([255, 0, 0, 255]);
        expect([...pixels.data.slice(last, last + 4)]).toEqual([255, 0, 0, 255]);
    });

    it('a new layer goes on top of the others and becomes active', () => {
        const background = designerStore.state.activeLayerId;
        designerStore.addLayer('Layer 2');

        expect(designerStore.state.layers).toHaveLength(2);
        expect(layerIds()[1]).toBe(designerStore.state.activeLayerId);
        expect(designerStore.state.activeLayerId).not.toBe(background);
    });

    it('removing the active layer hands activity to its neighbor', () => {
        designerStore.addLayer('Layer 2');
        const added = designerStore.state.activeLayerId!;
        const background = layerIds()[0];

        designerStore.removeLayer(added);

        expect(layerIds()).toEqual([background]);
        expect(designerStore.state.activeLayerId).toBe(background);
    });

    it('the last layer is not removed: the document needs at least one', () => {
        designerStore.removeLayer(designerStore.state.activeLayerId!);

        expect(designerStore.state.layers).toHaveLength(1);
    });

    it('a layer copy goes above the original and does not share its canvas', () => {
        const original = designerStore.state.layers[0];
        designerStore.duplicateLayer(original.id, 'copy');

        const [first, second] = designerStore.state.layers;
        expect(designerStore.state.layers).toHaveLength(2);
        expect(first.id).toBe(original.id);
        expect(second.name).toBe('Background copy');
        expect(second.canvas).not.toBe(original.canvas);
    });

    it('the new layer number is not reused after a removal', () => {
        const first = designerStore.nextLayerIndex();
        designerStore.addLayer(`Layer ${first}`);
        designerStore.removeLayer(designerStore.state.activeLayerId!);

        expect(designerStore.nextLayerIndex()).toBeGreaterThan(first);
    });

    it('moving a layer past the edge of the stack changes nothing', () => {
        designerStore.addLayer('Layer 2');
        const order = layerIds();

        designerStore.moveLayer(order[0], 'down');
        expect(layerIds()).toEqual(order);

        designerStore.moveLayer(order[1], 'up');
        expect(layerIds()).toEqual(order);
    });

    it('merging down removes the upper layer and gives the lower one the flattened pixels', () => {
        designerStore.addLayer('Layer 2');
        const [lower, upper] = layerIds();
        const merged = new OffscreenCanvas(WIDTH, HEIGHT);

        designerStore.mergeLayerDown(upper, merged);

        expect(layerIds()).toEqual([lower]);
        expect(designerStore.state.activeLayerId).toBe(lower);
        expect(designerStore.state.layers[0].canvas).toBe(merged);
    });

    it('the bottom layer has nothing to merge into', () => {
        const background = designerStore.state.layers[0].id;
        designerStore.mergeLayerDown(background, new OffscreenCanvas(WIDTH, HEIGHT));

        expect(layerIds()).toEqual([background]);
    });

    it('does not merge into a locked layer or across a group boundary', () => {
        designerStore.addLayer('Layer 2');
        const [lower, upper] = layerIds();
        designerStore.setLayerLocked(lower, true);
        expect(designerStore.mergeDownBlocker(upper)).toBe('locked');

        designerStore.setLayerLocked(lower, false);
        designerStore.assignLayerToGroup(upper, designerStore.addLayerGroup('Group').id);
        expect(designerStore.mergeDownBlocker(upper)).toBe('group');

        designerStore.mergeLayerDown(upper, new OffscreenCanvas(WIDTH, HEIGHT));
        expect(layerIds()).toEqual([lower, upper]);
    });
});

describe('layer mask', () => {
    it('is created white and enabled', () => {
        const id = designerStore.state.activeLayerId!;
        designerStore.addLayerMask(id);

        const layer = designerStore.getActiveLayer()!;
        expect(layer.mask).not.toBeNull();
        expect(layer.maskEnabled).toBe(true);
    });

    it('toggling does not delete the mask itself', () => {
        const id = designerStore.state.activeLayerId!;
        designerStore.addLayerMask(id);
        designerStore.toggleLayerMask(id);

        const layer = designerStore.getActiveLayer()!;
        expect(layer.maskEnabled).toBe(false);
        expect(layer.mask).not.toBeNull();
    });

    it('removing the mask disables it along with itself', () => {
        const id = designerStore.state.activeLayerId!;
        designerStore.addLayerMask(id);
        designerStore.removeLayerMask(id);

        const layer = designerStore.getActiveLayer()!;
        expect(layer.mask).toBeNull();
        expect(layer.maskEnabled).toBe(false);
    });
});

describe('layer groups', () => {
    it('dissolving a group returns its layers to the common stack', () => {
        designerStore.addLayer('Layer 2');
        const group = designerStore.addLayerGroup('Group');
        const id = designerStore.state.activeLayerId!;
        designerStore.assignLayerToGroup(id, group.id);

        expect(designerStore.getActiveLayer()?.groupId).toBe(group.id);

        designerStore.removeLayerGroup(group.id);

        expect(designerStore.state.layerGroups).toHaveLength(0);
        expect(designerStore.getActiveLayer()?.groupId).toBeNull();
    });

    it('a new layer above a group layer joins the same group', () => {
        const group = designerStore.addLayerGroup('Group');
        designerStore.assignLayerToGroup(layerIds()[0], group.id);

        designerStore.addLayer('Layer 2');

        expect(designerStore.getActiveLayer()?.groupId).toBe(group.id);
    });

    it('layers gathered into a group line up consecutively at the position of the topmost one', () => {
        designerStore.addLayer('Layer 2');
        designerStore.addLayer('Layer 3');
        const [first, second, third] = layerIds();
        const group = designerStore.addLayerGroup('Group');

        designerStore.assignLayerToGroup(first, group.id);
        designerStore.assignLayerToGroup(third, group.id);

        expect(layerIds()).toEqual([second, first, third]);
    });

    it('moving a layer up steps over a whole group', () => {
        designerStore.addLayer('Layer 2');
        designerStore.addLayer('Layer 3');
        const [first, second, third] = layerIds();
        const group = designerStore.addLayerGroup('Group');
        designerStore.assignLayerToGroup(second, group.id);
        designerStore.assignLayerToGroup(third, group.id);

        designerStore.moveLayer(first, 'up');

        expect(layerIds()).toEqual([second, third, first]);
    });

    it('group opacity is clamped to percent and the blend mode changes only for that group', () => {
        const group = designerStore.addLayerGroup('Group');
        const other = designerStore.addLayerGroup('Other');

        designerStore.setGroupOpacity(group.id, 140);
        designerStore.setGroupBlendMode(group.id, 'multiply');

        const [first, second] = designerStore.state.layerGroups;
        expect(first.id).toBe(group.id);
        expect(first.opacity).toBe(100);
        expect(first.blendMode).toBe('multiply');
        expect(second.id).toBe(other.id);
        expect(second.blendMode).toBe('pass-through');

        designerStore.setGroupOpacity(group.id, -5);
        expect(designerStore.state.layerGroups[0].opacity).toBe(0);
    });
});

describe('selection', () => {
    const rectangle = {
        type: 'rectangle' as const,
        bounds: { x: 2, y: 2, width: 8, height: 8 },
        feather: 0,
        antiAlias: true
    };

    it('clearing the selection also clears the "selecting" flag', () => {
        designerStore.setSelection(rectangle);
        designerStore.setSelecting(true);
        designerStore.clearSelection();

        expect(designerStore.state.selection).toBeNull();
        expect(designerStore.state.isSelecting).toBe(false);
    });
});

describe('colors and zoom', () => {
    it('swapping colors exchanges them', () => {
        designerStore.setForegroundColor('#112233');
        designerStore.setBackgroundColor('#445566');
        designerStore.swapColors();

        expect(designerStore.state.foregroundColor).toBe('#445566');
        expect(designerStore.state.backgroundColor).toBe('#112233');
    });

    it('recent colors are not repeated and the newest goes first', () => {
        designerStore.addRecentColor('#aabbcc');
        designerStore.addRecentColor('#ddeeff');
        designerStore.addRecentColor('#AABBCC');

        expect(designerStore.state.recentColors[0]).toBe('#AABBCC');
        expect(designerStore.state.recentColors.filter((c) => c === '#AABBCC')).toHaveLength(1);
    });

    it('zoom is clamped to its limits', () => {
        designerStore.setZoom(1000);
        expect(designerStore.state.zoom).toBe(32);

        designerStore.setZoom(0);
        expect(designerStore.state.zoom).toBe(0.1);
    });

    it('resetting zoom centers the document in the window', () => {
        designerStore.setCanvasSize(300, 200);
        designerStore.setZoom(4);
        designerStore.setPan(100, 100);
        designerStore.resetZoom();

        expect(designerStore.state.zoom).toBe(1);
        expect(designerStore.state.panX).toBe(-150);
        expect(designerStore.state.panY).toBe(-100);
    });
});

describe('guides', () => {
    it('are created, moved and removed', () => {
        designerStore.addGuide('horizontal', 10);
        const guide = designerStore.state.guides[0];
        expect(guide.orientation).toBe('horizontal');

        designerStore.updateGuidePosition(guide.id, 25);
        expect(designerStore.state.guides[0].position).toBe(25);

        designerStore.removeGuide(guide.id);
        expect(designerStore.state.guides).toHaveLength(0);
    });
});

describe('leaving the mode', () => {
    it('tears down the whole document', () => {
        designerStore.addLayer('Layer 2');
        designerStore.setSelection({
            type: 'rectangle',
            bounds: { x: 0, y: 0, width: 4, height: 4 },
            feather: 0,
            antiAlias: true
        });
        designerStore.saveSelection('Alpha 1', { width: 4, height: 4, data: new Uint8Array(16) });
        designerStore.markUnsaved();

        designerStore.deactivate();

        expect(designerStore.state.active).toBe(false);
        expect(designerStore.state.layers).toHaveLength(0);
        expect(designerStore.state.selection).toBeNull();
        expect(designerStore.state.savedSelections).toHaveLength(0);
        expect(designerStore.state.history).toHaveLength(0);
        expect(designerStore.state.historyMemoryBytes).toBe(0);
    });

    it('frees the comparison original with the document', () => {
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        designerStore.setOriginalImage('blob:first');
        designerStore.setOriginalImage('blob:second');
        expect(revoke).toHaveBeenCalledWith('blob:first');

        designerStore.deactivate();

        expect(revoke).toHaveBeenCalledWith('blob:second');
        expect(designerStore.state.originalImageData).toBeNull();
        revoke.mockRestore();
    });
});

describe('saving over the document file', () => {
    it('replaces only the version the document was read from', () => {
        designerStore.setFileRevision('C:/photos/cat.png', '1.2.3.4');

        expect(designerStore.saveOver('C:/photos/cat.png')).toEqual({ replace: '1.2.3.4' });
        expect(designerStore.saveOver('C:/photos/dog.png')).toBe('refuse');
    });

    it('keeps the versions of the image and of the project apart', () => {
        designerStore.setImagePath('C:/photos/cat.png');
        designerStore.setFileRevision('C:/photos/cat.png', '1.2.3.4');
        designerStore.setProjectFile('C:/photos/cat.rinva', '5.6.7.8');

        expect(designerStore.saveOver('C:/photos/cat.rinva')).toEqual({ replace: '5.6.7.8' });
        expect(designerStore.saveOver('C:/photos/cat.png')).toEqual({ replace: '1.2.3.4' });
        expect(designerStore.documentSource).toEqual({
            path: 'C:/photos/cat.png',
            revision: '1.2.3.4'
        });
    });

    it('treats a file that was absent when read as foreign', () => {
        designerStore.setFileRevision('C:/photos/cat.png', null);

        expect(designerStore.saveOver('C:/photos/cat.png')).toBe('refuse');
    });

    it('forgets the version with the document', () => {
        designerStore.setFileRevision('C:/photos/cat.png', '1.2.3.4');

        newDocument();

        expect(designerStore.saveOver('C:/photos/cat.png')).toBe('refuse');
    });

    it('a restored draft does not inherit the version of the image opened before it', () => {
        designerStore.setFileRevision('C:/photos/cat.png', '1.2.3.4');

        designerStore.installDocument(
            {
                canvasWidth: WIDTH,
                canvasHeight: HEIGHT,
                layers: designerStore.state.layers,
                layerGroups: [],
                activeLayerId: designerStore.state.activeLayerId,
                layerCounter: 1,
                guides: [],
                assistants: [],
                globalLight: { angle: 120, altitude: 30 },
                selection: null,
                samplingArea: null,
                savedSelections: [],
                paths: [],
                foregroundColor: '#000000',
                backgroundColor: '#FFFFFF',
                sourcePath: 'C:/photos/cat.png'
            },
            { imagePath: 'C:/photos/cat.png', projectPath: null, saved: false }
        );

        expect(designerStore.state.imagePath).toBe('C:/photos/cat.png');
        expect(designerStore.saveOver('C:/photos/cat.png')).toBe('refuse');
    });
});

describe('multi-layer selection', () => {
    it('a plain pick keeps a single layer selected', () => {
        designerStore.addLayer('Layer 2');
        designerStore.setActiveLayer(layerIds()[0]);

        expect(designerStore.state.selectedLayerIds).toEqual([layerIds()[0]]);
    });

    it('Ctrl adds a layer to the selection and makes it active', () => {
        designerStore.addLayer('Layer 2');
        const [background, second] = layerIds();
        designerStore.setActiveLayer(background);

        designerStore.toggleLayerSelection(second);

        expect(designerStore.state.selectedLayerIds).toEqual([background, second]);
        expect(designerStore.state.activeLayerId).toBe(second);
    });

    it('the last layer is not removed from the selection', () => {
        const only = layerIds()[0];
        designerStore.toggleLayerSelection(only);

        expect(designerStore.state.selectedLayerIds).toEqual([only]);
    });

    it('a range takes the layers from the active one to the given one', () => {
        designerStore.addLayer('Layer 2');
        designerStore.addLayer('Layer 3');
        const ids = layerIds();
        designerStore.setActiveLayer(ids[0]);

        designerStore.selectLayerRange(ids[2]);

        expect(designerStore.state.selectedLayerIds).toEqual(ids);
    });

    it('a removed layer also leaves the selection', () => {
        designerStore.addLayer('Layer 2');
        const [background, second] = layerIds();
        designerStore.toggleLayerSelection(background);

        designerStore.removeLayer(second);

        expect(designerStore.state.selectedLayerIds).toEqual([background]);
    });
});

describe('adjustment layers and clipping', () => {
    it('an adjustment layer is created without pixels', () => {
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'Invert');

        const layer = designerStore.getActiveLayer();
        expect(layer?.kind).toBe('adjustment');
        expect(layer?.canvas).toBeNull();
        expect(layer?.adjustment).toEqual({ kind: 'invert' });
    });

    it('the bottom layer has nothing to clip to', () => {
        designerStore.toggleLayerClipped(layerIds()[0]);

        expect(designerStore.state.layers[0].clipped).toBe(false);
    });

    it('a layer above another is clipped to it', () => {
        designerStore.addLayer('Layer 2');
        const second = layerIds()[1];

        designerStore.toggleLayerClipped(second);

        expect(designerStore.state.layers[1].clipped).toBe(true);
    });
});

describe('nested groups', () => {
    it('dissolving lifts the layers one level up', () => {
        designerStore.addLayer('Layer 2');
        const outer = designerStore.addLayerGroup('Outer');
        const inner = designerStore.addLayerGroup('Inner');
        designerStore.setGroupParent(inner.id, outer.id);
        designerStore.assignLayerToGroup(layerIds()[1], inner.id);

        designerStore.removeLayerGroup(inner.id);

        expect(designerStore.state.layers[1].groupId).toBe(outer.id);
        expect(designerStore.state.layerGroups.map((g) => g.id)).toEqual([outer.id]);
    });

    it('a group cannot become its own ancestor', () => {
        const outer = designerStore.addLayerGroup('Outer');
        const inner = designerStore.addLayerGroup('Inner');
        designerStore.setGroupParent(inner.id, outer.id);

        designerStore.setGroupParent(outer.id, inner.id);

        expect(designerStore.state.layerGroups.find((g) => g.id === outer.id)?.parentId).toBeNull();
    });
});

describe('merging with the layer below', () => {
    it('an adjustment layer is baked into the lower one and disappears', () => {
        designerStore.addAdjustmentLayer({ kind: 'invert' }, 'Invert');
        const [background, adjustment] = layerIds();

        designerStore.mergeLayerDown(adjustment, new OffscreenCanvas(WIDTH, HEIGHT));

        expect(layerIds()).toEqual([background]);
        expect(designerStore.state.activeLayerId).toBe(background);
    });

    it('the bottom layer has nothing to merge into', () => {
        const only = layerIds()[0];

        designerStore.mergeLayerDown(only, new OffscreenCanvas(WIDTH, HEIGHT));

        expect(layerIds()).toEqual([only]);
    });
});
