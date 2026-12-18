import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { designerStore } from '#lib/stores/designer.svelte.js';
import { getDefaultToolOptions, type PixelRect } from '#lib/types/designer.js';
import { installFakeCanvas } from './history/fakeCanvas';
import { createHistoryOps, type HistoryOps } from './history/historyOps';
import { newCloneLayer } from './cloneLayers';
import { layerBounds } from './layerBounds';
import { newShape } from './vectorOptions';
import { alignShifts, arrangeLayers, distributeShifts, type ArrangeRequest } from './layerAlign';

installFakeCanvas();

const WIDTH = 200;
const HEIGHT = 150;

let ops: HistoryOps;

function box(x: number, y: number, width: number, height: number): PixelRect {
    return { x, y, width, height };
}

describe('alignment offsets', () => {
    const boxes = [box(10, 10, 20, 10), box(50, 40, 40, 30), box(120, 20, 10, 10)];

    it('left edges move to the left edge of the anchor', () => {
        expect(alignShifts(boxes, 'left', box(10, 10, 120, 60))).toEqual([
            { x: 0, y: 0 },
            { x: -40, y: 0 },
            { x: -110, y: 0 }
        ]);
    });

    it('vertical centers move to the middle of the anchor', () => {
        expect(alignShifts(boxes, 'centerY', box(0, 0, 200, 100))).toEqual([
            { x: 0, y: 35 },
            { x: 0, y: -5 },
            { x: 0, y: 25 }
        ]);
    });
});

describe('distribution offsets', () => {
    it('centers are spaced evenly between the outermost ones', () => {
        const boxes = [box(100, 0, 20, 10), box(0, 0, 10, 10), box(30, 0, 40, 10)];

        expect(distributeShifts(boxes, 'centerX')).toEqual([
            { x: 0, y: 0 },
            { x: 0, y: 0 },
            { x: 7.5, y: 0 }
        ]);
    });

    it('gaps come out equal, the outermost layers stay', () => {
        const boxes = [box(0, 0, 10, 10), box(0, 15, 10, 30), box(0, 90, 10, 10)];

        expect(distributeShifts(boxes, 'spaceY')).toEqual([
            { x: 0, y: 0 },
            { x: 0, y: 20 },
            { x: 0, y: 0 }
        ]);
    });

    it('two layers are not enough to distribute', () => {
        expect(distributeShifts([box(0, 0, 10, 10), box(50, 0, 10, 10)], 'spaceX')).toEqual([
            { x: 0, y: 0 },
            { x: 0, y: 0 }
        ]);
    });
});

describe('aligning document layers', () => {
    beforeAll(installFakeCanvas);

    /** A background with a red square, a layer with a blue one, and a shape linked to the blue. */
    let background: string;
    let blue: string;
    let shape: string;

    function fill(layerId: string, color: string, rect: PixelRect): void {
        const ctx = designerStore.state.layers
            .find((layer) => layer.id === layerId)
            ?.canvas?.getContext('2d');
        if (!ctx) throw new Error(`no canvas ${layerId}`);
        ctx.fillStyle = color;
        ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    }

    function opaqueColumns(layerId: string, y: number): number[] {
        const ctx = designerStore.state.layers
            .find((layer) => layer.id === layerId)
            ?.canvas?.getContext('2d');
        if (!ctx) throw new Error(`no canvas ${layerId}`);
        const row = ctx.getImageData(0, y, WIDTH, 1).data;
        const columns: number[] = [];
        for (let x = 0; x < WIDTH; x++) if (row[x * 4 + 3] > 0) columns.push(x);
        return [columns[0], columns[columns.length - 1]];
    }

    function shapeShift(): number[] {
        const transform = designerStore.state.layers.find((layer) => layer.id === shape)?.shape
            ?.transform;
        return transform ? [transform[4], transform[5]] : [];
    }

    function arrange(request: ArrangeRequest): boolean {
        return arrangeLayers(request, {
            width: WIDTH,
            height: HEIGHT,
            selection: designerStore.state.selection,
            composite: () => {},
            history: (action) => ops.saveHistoryState(action, { layerIds: [] })
        });
    }

    function undo(): void {
        const index = designerStore.state.historyIndex;
        ops.applyTransition(index, index - 1);
        designerStore.goToHistory(index - 1);
    }

    beforeEach(() => {
        designerStore.activate('', WIDTH, HEIGHT);
        designerStore.initLayers(WIDTH, HEIGHT, undefined, 'Background');
        ops = createHistoryOps({
            docSize: () => ({ width: WIDTH, height: HEIGHT }),
            resizeDoc: () => {},
            composite: () => {},
            clearOverlay: () => {}
        });
        ops.syncMirror();
        ops.saveHistoryState('open');

        background = designerStore.state.layers[0].id;
        fill(background, '#ff0000', box(20, 20, 10, 10));
        designerStore.addLayer('blue');
        blue = designerStore.state.activeLayerId ?? '';
        fill(blue, '#0000ff', box(100, 60, 30, 30));
        designerStore.addVectorLayer('shape', {
            kind: 'shape',
            shape: newShape(
                'rectangle',
                { ...getDefaultToolOptions(), shapeFill: true, shapeStroke: false },
                '#00ff00',
                { x: 150, y: 70, width: 20, height: 20 }
            )
        });
        shape = designerStore.state.activeLayerId ?? '';
        designerStore.linkLayers([blue, shape]);
        designerStore.setActiveLayer(background);
        ops.saveHistoryState('setup', { layerIds: [background, blue] });
    });

    it('selected layers align to the common left edge and the linked shape follows', () => {
        designerStore.toggleLayerSelection(blue);
        const steps = designerStore.state.history.length;

        expect(arrange({ mode: 'align', kind: 'left' })).toBe(true);

        expect(designerStore.state.history.length).toBe(steps + 1);
        expect(opaqueColumns(background, 25)).toEqual([20, 29]);
        expect(opaqueColumns(blue, 75)).toEqual([20, 49]);
        expect(shapeShift()).toEqual([-80, 0]);
    });

    it('one undo step restores all moved layers', () => {
        designerStore.toggleLayerSelection(blue);
        arrange({ mode: 'align', kind: 'left' });

        undo();

        expect(opaqueColumns(blue, 75)).toEqual([100, 129]);
        expect(shapeShift()).toEqual([0, 0]);
    });

    it('a clone selected with its source lands where the source does', () => {
        const source = designerStore.getActiveLayer();
        const clone = source && newCloneLayer(source, 'clone');
        if (!clone) throw new Error('no clone');
        designerStore.insertLayer({
            ...clone,
            clone: { sourceId: background, transform: [1, 0, 0, 1, 60, 30] }
        });
        designerStore.toggleLayerSelection(background);
        const left = (layerId: string) => {
            const layer = designerStore.state.layers.find((item) => item.id === layerId);
            return layer && layerBounds(layer)?.x;
        };
        expect([left(background), left(clone.id)]).toEqual([20, 80]);

        expect(arrange({ mode: 'align', kind: 'right' })).toBe(true);

        expect([left(background), left(clone.id)]).toEqual([80, 80]);
    });

    it('a single layer aligns to the canvas, or to the selection when there is one', () => {
        expect(arrange({ mode: 'align', kind: 'right' })).toBe(true);
        expect(opaqueColumns(background, 25)).toEqual([190, 199]);

        designerStore.setSelection({
            type: 'rectangle',
            bounds: box(40, 0, 60, 60),
            feather: 0,
            antiAlias: true
        });
        arrange({ mode: 'align', kind: 'centerX' });
        expect(opaqueColumns(background, 25)).toEqual([65, 74]);
    });

    it('distributing without three items does nothing and writes no step', () => {
        designerStore.toggleLayerSelection(shape);
        const steps = designerStore.state.history.length;

        expect(arrange({ mode: 'distribute', kind: 'spaceX' })).toBe(false);
        expect(designerStore.state.history.length).toBe(steps);
    });
});
