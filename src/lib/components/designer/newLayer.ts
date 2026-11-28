import type { Layer } from '#lib/types/designer.js';

/** Content and special fields of a new layer; everything else is the shared default. */
type NewLayerFields = Pick<Layer, 'name' | 'kind'> &
    Partial<
        Pick<
            Layer,
            | 'canvas'
            | 'mask'
            | 'maskEnabled'
            | 'maskDensity'
            | 'maskFeather'
            | 'groupId'
            | 'adjustment'
            | 'text'
            | 'shape'
            | 'smart'
            | 'clone'
        >
    >;

/** New layer with a fresh id; `insertLayer` inserts it and makes it active. */
export function newLayer(fields: NewLayerFields): Layer {
    return {
        id: crypto.randomUUID(),
        visible: true,
        opacity: 100,
        blendMode: 'normal',
        locked: false,
        canvas: null,
        mask: null,
        maskEnabled: false,
        maskVisible: false,
        groupId: null,
        adjustment: null,
        text: null,
        shape: null,
        smart: null,
        clone: null,
        clipped: false,
        style: null,
        ...fields
    };
}
