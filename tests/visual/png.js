import { deflateSync, inflateSync } from 'node:zlib';

/** @typedef {{ width: number, height: number, data: Uint8Array }} Image */

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Bytes per pixel by PNG color type at 8-bit depth. */
const CHANNELS = /** @type {Record<number, number>} */ ({ 0: 1, 2: 3, 4: 2, 6: 4 });

/** @type {Uint32Array | null} */
let crcTable = null;

/** @param {Uint8Array} bytes */
function crc32(bytes) {
    if (!crcTable) {
        crcTable = new Uint32Array(256);
        for (let n = 0; n < 256; n++) {
            let c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
            crcTable[n] = c >>> 0;
        }
    }
    let crc = 0xffffffff;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * @param {number} a
 * @param {number} b
 * @param {number} c
 */
function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
}

/**
 * Supports only what a Chromium screenshot and `encodePng` produce: 8 bits per channel,
 * non-interlaced. Anything else is rejected.
 *
 * @param {Uint8Array} file
 * @returns {Image}
 */
export function decodePng(file) {
    const buffer = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
    if (!buffer.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG file');

    let width = 0;
    let height = 0;
    let colorType = -1;
    /** @type {Buffer[]} */
    const idat = [];
    let offset = 8;
    while (offset < buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString('latin1', offset + 4, offset + 8);
        const body = buffer.subarray(offset + 8, offset + 8 + length);
        if (type === 'IHDR') {
            width = body.readUInt32BE(0);
            height = body.readUInt32BE(4);
            const depth = body[8];
            colorType = body[9];
            const interlace = body[12];
            if (depth !== 8 || interlace !== 0 || !(colorType in CHANNELS)) {
                throw new Error(`unsupported PNG: depth ${depth}, color ${colorType}`);
            }
        } else if (type === 'IDAT') {
            idat.push(body);
        } else if (type === 'IEND') {
            break;
        }
        offset += 12 + length;
    }

    const channels = CHANNELS[colorType];
    const stride = width * channels;
    const raw = inflateSync(Buffer.concat(idat));
    const pixels = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        const source = y * (stride + 1) + 1;
        const row = y * stride;
        for (let x = 0; x < stride; x++) {
            const left = x >= channels ? pixels[row + x - channels] : 0;
            const up = y > 0 ? pixels[row - stride + x] : 0;
            const upLeft = y > 0 && x >= channels ? pixels[row - stride + x - channels] : 0;
            let predictor = 0;
            if (filter === 1) predictor = left;
            else if (filter === 2) predictor = up;
            else if (filter === 3) predictor = (left + up) >> 1;
            else if (filter === 4) predictor = paeth(left, up, upLeft);
            pixels[row + x] = (raw[source + x] + predictor) & 0xff;
        }
    }

    const data = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
        const p = i * channels;
        const q = i * 4;
        if (channels >= 3) {
            data[q] = pixels[p];
            data[q + 1] = pixels[p + 1];
            data[q + 2] = pixels[p + 2];
        } else {
            data[q] = data[q + 1] = data[q + 2] = pixels[p];
        }
        data[q + 3] = channels === 4 ? pixels[p + 3] : channels === 2 ? pixels[p + 1] : 255;
    }
    return { width, height, data };
}

/**
 * @param {string} type
 * @param {Buffer} body
 */
function chunk(type, body) {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
    return Buffer.concat([head, body, crc]);
}

/**
 * @param {Image} image
 * @returns {Buffer}
 */
export function encodePng(image) {
    const { width, height, data } = image;
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;

    const stride = width * 4;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        raw[y * (stride + 1)] = 0;
        raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }

    return Buffer.concat([
        SIGNATURE,
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(raw, { level: 9 })),
        chunk('IEND', Buffer.alloc(0))
    ]);
}

/**
 * The per-channel `threshold` absorbs text antialiasing differences between Edge builds.
 * The diff is the baseline in gray with differing pixels in magenta.
 *
 * @param {Image} expected
 * @param {Image} actual
 * @param {number} threshold
 * @returns {{ different: number, total: number, diff: Image } | null} `null` when the sizes differ
 */
export function comparePng(expected, actual, threshold) {
    if (expected.width !== actual.width || expected.height !== actual.height) return null;
    const total = expected.width * expected.height;
    const diff = new Uint8Array(total * 4);
    let different = 0;
    for (let i = 0; i < total; i++) {
        const q = i * 4;
        const delta = Math.max(
            Math.abs(expected.data[q] - actual.data[q]),
            Math.abs(expected.data[q + 1] - actual.data[q + 1]),
            Math.abs(expected.data[q + 2] - actual.data[q + 2]),
            Math.abs(expected.data[q + 3] - actual.data[q + 3])
        );
        if (delta > threshold) {
            different++;
            diff[q] = 255;
            diff[q + 1] = 0;
            diff[q + 2] = 255;
        } else {
            const luma =
                (expected.data[q] * 299 + expected.data[q + 1] * 587 + expected.data[q + 2] * 114) /
                1000;
            diff[q] = diff[q + 1] = diff[q + 2] = Math.round(luma * 0.3);
        }
        diff[q + 3] = 255;
    }
    return {
        different,
        total,
        diff: { width: expected.width, height: expected.height, data: diff }
    };
}
