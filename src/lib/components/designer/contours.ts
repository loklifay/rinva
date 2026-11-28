import type { ContourId, ContourShape } from '#lib/types/designer.js';

/** Order of the contour list in the style dialog. */
export const CONTOUR_IDS: readonly ContourId[] = [
    'linear',
    'cone',
    'coneInverted',
    'gaussian',
    'ring',
    'halfRound'
];

function contourAt(id: ContourId, x: number): number {
    switch (id) {
        case 'cone':
            return 1 - Math.abs(2 * x - 1);
        case 'coneInverted':
            return Math.abs(2 * x - 1);
        case 'gaussian':
            return (1 - Math.cos(Math.PI * x)) / 2;
        case 'ring':
            return (1 - Math.cos(2 * Math.PI * x)) / 2;
        case 'halfRound':
            return Math.sqrt(1 - (1 - x) * (1 - x));
        default:
            return x;
    }
}

/** Table steps averaged on each side by contour anti-aliasing. */
const ANTI_ALIAS_RADIUS = 6;

const tables = new Map<string, Float32Array>();

/** A shared, read-only 256-step table: `table[coverage * 255]` is the effect strength 0…1. */
export function contourTable(shape: ContourShape): Float32Array {
    const key = `${shape.contour}:${shape.antiAliased}`;
    let table = tables.get(key);
    if (table) return table;
    const raw = new Float32Array(256);
    for (let i = 0; i < 256; i++) raw[i] = contourAt(shape.contour, i / 255);
    table = raw;
    if (shape.antiAliased) {
        table = new Float32Array(256);
        for (let i = 0; i < 256; i++) {
            let sum = 0;
            let count = 0;
            for (let k = -ANTI_ALIAS_RADIUS; k <= ANTI_ALIAS_RADIUS; k++) {
                const at = i + k;
                if (at < 0 || at > 255) continue;
                sum += raw[at];
                count++;
            }
            table[i] = sum / count;
        }
        table[0] = raw[0];
        table[255] = raw[255];
    }
    tables.set(key, table);
    return table;
}

/** A linear contour lets the effect be drawn with plain canvas operations. */
export function isLinearContour(shape: ContourShape): boolean {
    return shape.contour === 'linear' && !shape.antiAliased;
}
