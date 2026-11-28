import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MAX_COLORIZE_PIXELS, MAX_IMAGE_SIDE } from './limits';

const UTILS = resolve(process.cwd(), 'src-tauri/src/utils.rs');
const LINEART = resolve(process.cwd(), 'src-tauri/src/lineart.rs');

describe('frame limits', () => {
    it('the side limit matches the backend MAX_IMAGE_DIMENSIONS', () => {
        const source = readFileSync(UTILS, 'utf-8');
        const found = /^pub const MAX_IMAGE_DIMENSIONS: u32 = (\d+);$/m.exec(source);

        expect(found, `MAX_IMAGE_DIMENSIONS not found in ${UTILS}`).not.toBeNull();
        expect(Number(found?.[1])).toBe(MAX_IMAGE_SIDE);
    });

    it('the colorize area limit matches the backend MAX_COLORIZE_PIXELS', () => {
        const source = readFileSync(LINEART, 'utf-8');
        const found = /^pub const MAX_COLORIZE_PIXELS: u64 = (\d+) \* 1024 \* 1024;$/m.exec(source);

        expect(found, `MAX_COLORIZE_PIXELS not found in ${LINEART}`).not.toBeNull();
        expect(Number(found?.[1]) * 1024 * 1024).toBe(MAX_COLORIZE_PIXELS);
    });
});
