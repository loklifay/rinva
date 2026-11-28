import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
    convertFileSrc: (p: string) => `asset://${p}`
}));

import { parseThumbnailEnvelope } from './imageService';

// Same bytes as the Rust test `envelope_binary_layout`; change both together.
const ENVELOPE = new Uint8Array([
    4,
    0,
    0,
    0, // count
    1,
    0,
    0,
    0,
    0x61, // path "a"
    1, // status ok
    0,
    0,
    0,
    0, // w=0 (u32)
    0,
    0,
    0,
    0, // h=0 (u32)
    3,
    0,
    0,
    0,
    1,
    2,
    3, // data
    1,
    0,
    0,
    0,
    0x63, // path "c"
    2, // status error
    1,
    0,
    0,
    0,
    0x78, // message "x"
    1,
    0,
    0,
    0,
    0x64, // path "d"
    3, // status dropped
    1,
    0,
    0,
    0,
    0x65, // path "e"
    4, // status deferred
    1 // final
]);

beforeEach(() => {
    vi.stubGlobal('URL', {
        ...URL,
        createObjectURL: vi.fn(() => 'blob:test-url'),
        revokeObjectURL: vi.fn()
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('parseThumbnailEnvelope', () => {
    it('parses ok/error/dropped/deferred entries from the rust binary layout', () => {
        const { results, done } = parseThumbnailEnvelope(ENVELOPE.buffer.slice(0) as ArrayBuffer);

        expect(results).toHaveLength(4);

        expect(results[0].path).toBe('a');
        expect(results[0].success).toBe(true);
        expect(results[0].data).toBe('blob:test-url');
        expect(results[0].width).toBe(0);
        expect(results[0].height).toBe(0);

        expect(results[1].path).toBe('c');
        expect(results[1].success).toBe(false);
        expect(results[1].error).toBe('x');

        // An entry dropped on cancel is not a failure; the caller must request it again.
        expect(results[2].path).toBe('d');
        expect(results[2].success).toBe(false);
        expect(results[2].cancelled).toBe(true);
        expect(results[2].error).toBeUndefined();

        // A file still being written is not a failure either; it is requested again later.
        expect(results[3].path).toBe('e');
        expect(results[3].success).toBe(false);
        expect(results[3].deferred).toBe(true);
        expect(results[3].error).toBeUndefined();

        expect(done).toBe(true);
    });

    it('throws on an unknown entry status instead of desyncing', () => {
        const broken = new Uint8Array(ENVELOPE);
        broken[9] = 7;

        expect(() => parseThumbnailEnvelope(broken.buffer.slice(0) as ArrayBuffer)).toThrow(
            /Unknown thumbnail envelope status 7/
        );
    });

    it('passes thumbnail bytes into the blob', () => {
        let captured: Blob | null = null;
        vi.stubGlobal('URL', {
            ...URL,
            createObjectURL: vi.fn((b: Blob) => {
                captured = b;
                return 'blob:test-url';
            }),
            revokeObjectURL: vi.fn()
        });

        parseThumbnailEnvelope(ENVELOPE.buffer.slice(0) as ArrayBuffer);
        expect(captured).not.toBeNull();
        expect(captured!.size).toBe(3);
        expect(captured!.type).toBe('image/jpeg');
    });
});
