import { expect } from 'vitest';

type TypedArray = ArrayBufferView & ArrayLike<number | bigint>;

function isTypedArray(value: unknown): value is TypedArray {
    return ArrayBuffer.isView(value) && !(value instanceof DataView);
}

/**
 * Fast typed-array equality for `toEqual`: the built-in deep comparison takes seconds on a
 * megapixel frame. Same constructor, same length, element-wise `Object.is`.
 */
function typedArrayEquality(a: unknown, b: unknown): boolean | undefined {
    if (!isTypedArray(a) || !isTypedArray(b)) return undefined;
    if (a.constructor !== b.constructor || a.length !== b.length) return false;
    for (let index = 0; index < a.length; index++) {
        if (!Object.is(a[index], b[index])) return false;
    }
    return true;
}

expect.addEqualityTesters([typedArrayEquality]);
