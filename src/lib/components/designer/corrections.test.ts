import { describe, it, expect } from 'vitest';
import type { Layer, SmartObjectData } from '#lib/types/designer.js';
import { blendByCoverage, compositeReach, type Correction } from './corrections';
import { filterReach } from './filters';
import { DEFAULT_LAYER_STYLE, withEffect } from './layerStyleFormat';
import { installFakeCanvas } from './history/fakeCanvas';
import { newSmartFilter, newSmartObject } from './smartObjects';

installFakeCanvas();

function layer(id: string, adjustment: Correction | null, visible = true): Layer {
    return {
        id,
        name: id,
        kind: adjustment ? 'adjustment' : 'raster',
        visible,
        opacity: 100,
        blendMode: 'normal',
        locked: false,
        canvas: null,
        mask: null,
        maskEnabled: false,
        maskVisible: false,
        groupId: null,
        adjustment,
        text: null,
        shape: null,
        smart: null,
        clipped: false,
        style: null
    };
}

const BLUR: Correction = { kind: 'gaussianBlur', radius: 8 };
const MOTION: Correction = { kind: 'motionBlur', angle: 0, distance: 30 };

describe('screen-sized copy margin', () => {
    it('color corrections need no margin', () => {
        expect(compositeReach([layer('a', null), layer('b', { kind: 'invert' })])).toBe(0);
    });

    it('windows of visible filters add up, hidden ones are ignored', () => {
        const layers = [
            layer('a', null),
            layer('b', BLUR),
            layer('c', MOTION),
            layer('d', BLUR, false)
        ];
        expect(compositeReach(layers)).toBe(filterReach(BLUR) + filterReach(MOTION));
    });

    it('also counts a filter not yet written to the layer', () => {
        expect(compositeReach([layer('a', BLUR)], 1, MOTION)).toBe(
            filterReach(BLUR) + filterReach(MOTION)
        );
    });

    it('windows of visible smart filters add up with the windows of filter layers', () => {
        const smart = (filters: SmartObjectData['filters'], visible = true): Layer => ({
            ...layer('s', null),
            kind: 'smart',
            visible,
            smart: { ...newSmartObject(new OffscreenCanvas(1, 1), [1, 0, 0, 1, 0, 0]), filters }
        });
        const hidden = { ...newSmartFilter(BLUR), visible: false };
        const layers = [
            smart([newSmartFilter(MOTION), hidden]),
            smart([newSmartFilter(BLUR)], false),
            layer('b', BLUR)
        ];
        expect(compositeReach(layers)).toBe(filterReach(MOTION) + filterReach(BLUR));

        const off = layers[0].smart && { ...layers[0].smart, filtersVisible: false };
        expect(compositeReach([{ ...layers[0], smart: off }])).toBe(0);
    });

    it('the layer style is added to the filter windows', () => {
        const styled = {
            ...layer('a', null),
            style: withEffect(DEFAULT_LAYER_STYLE, 'stroke', { enabled: true, width: 5 })
        };
        expect(compositeReach([styled, layer('b', BLUR)])).toBe(5 + filterReach(BLUR));
    });
});

describe('blending by selection coverage', () => {
    it('blends alpha too, and color in premultiplied alpha', () => {
        const source = new Uint8ClampedArray([200, 0, 0, 255, 10, 20, 30, 255]);
        const next = new Uint8ClampedArray([0, 0, 200, 0, 50, 60, 70, 255]);
        blendByCoverage(source, next, new Uint8Array([128, 0]));

        expect(next[3]).toBe(127);
        expect(Array.from(next.slice(0, 3))).toEqual([200, 0, 0]);
        expect(Array.from(next.slice(4))).toEqual([10, 20, 30, 255]);
    });

    it('with equal alpha matches the plain color blend', () => {
        const source = new Uint8ClampedArray([100, 100, 100, 180]);
        const next = new Uint8ClampedArray([200, 0, 50, 180]);
        blendByCoverage(source, next, new Uint8Array([255]));

        expect(Array.from(next)).toEqual([200, 0, 50, 180]);
    });
});
