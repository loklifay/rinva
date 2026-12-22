import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SEEN_MARKER } from './boot';

const STARTUP = resolve(process.cwd(), 'src-tauri/src/startup.rs');

describe('boot script', () => {
    // With another key a reload would request the boot file of the first launch again.
    it('recognizes a reloaded document by the marker the page sets', () => {
        const source = readFileSync(STARTUP, 'utf-8');

        expect(/^const SEEN_MARKER: &str = "([^"]+)";$/m.exec(source)?.[1]).toBe(SEEN_MARKER);
    });
});
