import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ImageData, ImageEntry } from './image';
import type {
    BatchEditOutcome,
    ConvertSource,
    Converted,
    DateChange,
    DatePreview,
    FileDates,
    FileFailure,
    FrameInfo,
    FramePreview,
    ImageMetadata,
    MetadataPatch,
    PaperSize,
    StorageInfo
} from '#lib/services/tauri/index.js';
import type { Copied, Moved, Renamed } from '#lib/services/tauri/fileService.js';
import type { DeletedImageInfo, Restored, TrashOutcome } from '#lib/services/tauri/trashService.js';
import type {
    DeleteDuplicatesOutcome,
    DuplicateScan,
    ScanProgress,
    ScanRequest
} from '#lib/services/tauri/duplicatesService.js';

// `svelte-check` knows nothing about Rust, so this comparison against the serialized DTO
// snapshot is what catches a field renamed in Rust.
const SNAPSHOT = resolve(process.cwd(), 'src-tauri/tests/snapshots/dto_shapes__dto_shapes.snap');

function readRustShapes(): Record<string, unknown> {
    const raw = readFileSync(SNAPSHOT, 'utf-8');
    const body = raw
        .split(/^---\r?$|^---$/m)
        .slice(2)
        .join('---');
    if (!body.trim()) throw new Error(`empty DTO snapshot: ${SNAPSHOT}`);
    return JSON.parse(body) as Record<string, unknown>;
}

/** Flat map of leaf path to value type; an array reduces to its first element. */
function shape(value: unknown, prefix = ''): Map<string, string> {
    const out = new Map<string, string>();
    if (Array.isArray(value)) {
        if (value.length > 0) {
            for (const [key, kind] of shape(value[0], `${prefix}[]`)) out.set(key, kind);
        }
        return out;
    }
    if (value !== null && typeof value === 'object') {
        for (const [key, nested] of Object.entries(value)) {
            for (const [path, kind] of shape(nested, prefix ? `${prefix}.${key}` : key)) {
                out.set(path, kind);
            }
        }
        return out;
    }
    out.set(prefix, value === null ? 'null' : typeof value);
    return out;
}

/**
 * An extra field fails to compile through `satisfies`; a missing one fails the comparison.
 * Only leaf paths and types matter, not values.
 */
const samples: Record<string, unknown> = {
    ImageEntry: {
        path: '',
        name: '',
        extension: '',
        size: 0,
        modified: 0,
        created: 0,
        isRaw: false,
        isArchive: false
    } satisfies ImageEntry,

    ImageData: {
        data: '',
        width: 0,
        height: 0,
        format: '',
        vector: false,
        revision: '',
        downscaled: false
    } satisfies ImageData,

    DeletedImageInfo: {
        originalPath: '',
        name: '',
        thumbnail: '',
        startedAt: 0,
        deletedAt: 0,
        size: 0,
        revision: ''
    } satisfies DeletedImageInfo,

    DuplicateScan: {
        groups: [
            {
                id: 0,
                images: [
                    {
                        path: '',
                        name: '',
                        size: 0,
                        modified: 0,
                        width: 0,
                        height: 0,
                        isBest: false,
                        rank: 0,
                        revision: '',
                        epoch: '',
                        sidecars: { fullName: '', baseName: '' }
                    }
                ],
                matchType: 'exact',
                similarity: 0
            }
        ],
        unreadFolders: 0
    } satisfies DuplicateScan,

    ScanRequest: {
        directory: '',
        includeSubfolders: false,
        hashMethod: 'exact',
        similarityThreshold: 0,
        minFileSize: 0
    } satisfies ScanRequest,

    ScanProgress: {
        phase: 'hashing',
        current: 0,
        total: 0
    } satisfies ScanProgress,

    FileDates: {
        created: 0,
        modified: 0
    } satisfies FileDates,

    FrameInfo: {
        frameCount: 0,
        kind: 'animation'
    } satisfies FrameInfo,

    ConvertSource: {
        frameCount: 0,
        kind: 'animation',
        hasAlpha: false
    } satisfies ConvertSource,

    Converted: {
        keptEveryFrame: false
    } satisfies Converted,

    FramePreview: {
        dataUrl: '',
        transparent: false
    } satisfies FramePreview,

    StorageInfo: {
        portable: false,
        root: '',
        marker: ''
    } satisfies StorageInfo,

    PaperSize: { widthMm: 0, heightMm: 0 } satisfies PaperSize,

    ImageMetadata: {
        title: '',
        description: '',
        creators: [''],
        keywords: [''],
        copyright: '',
        headline: '',
        instructions: '',
        city: '',
        state: '',
        country: '',
        credit: '',
        source: ''
    } satisfies ImageMetadata,

    MetadataPatch: {
        title: '',
        description: null,
        creators: null,
        keywords: { add: [''], remove: [''] },
        copyright: null,
        headline: null,
        instructions: null,
        city: null,
        state: null,
        country: null,
        credit: null,
        source: null
    } satisfies MetadataPatch,

    FileFailure: {
        path: '',
        error: { code: '', params: { name: '' }, detail: '' }
    } satisfies FileFailure,

    BatchEditOutcome: {
        written: [''],
        failures: [{ path: '', error: { code: '', params: { name: '' }, detail: '' } }],
        cancelled: false
    } satisfies BatchEditOutcome,

    TrashOutcome: {
        item: {
            originalPath: '',
            name: '',
            thumbnail: '',
            startedAt: 0,
            deletedAt: 0,
            size: 0,
            revision: ''
        },
        sidecarFailures: [{ path: '', error: { code: '', params: { name: '' }, detail: '' } }]
    } satisfies TrashOutcome,

    Restored: {
        revision: '',
        sidecarFailures: [{ path: '', error: { code: '', params: { name: '' }, detail: '' } }]
    } satisfies Restored,

    Renamed: { path: '', revision: '' } satisfies Renamed,

    Moved: {
        revision: '',
        sidecarFailures: [{ path: '', error: { code: '', params: { name: '' }, detail: '' } }]
    } satisfies Moved,

    Copied: { path: '', revision: '' } satisfies Copied,

    DeleteDuplicatesOutcome: {
        failed: [''],
        outdated: [''],
        withheld: [''],
        sidecarFailures: [{ path: '', error: { code: '', params: { name: '' }, detail: '' } }]
    } satisfies DeleteDuplicatesOutcome,

    DateChangeSet: { mode: 'set', value: '' } satisfies DateChange,
    DateChangeShift: { mode: 'shift', seconds: 0 } satisfies DateChange,
    DateChangeFromModified: { mode: 'fromModified' } satisfies DateChange,

    DatePreview: { before: '', after: '' } satisfies DatePreview
};

describe('the DTO shape matches what Rust serializes', () => {
    const rust = readRustShapes();

    it('the snapshot describes the same structures as the samples', () => {
        expect(Object.keys(samples).sort()).toEqual(Object.keys(rust).sort());
    });

    for (const [name, sample] of Object.entries(samples)) {
        it(name, () => {
            const expected = shape(rust[name]);
            const actual = shape(sample);

            expect([...actual.keys()].sort()).toEqual([...expected.keys()].sort());
            for (const [path, kind] of expected) {
                expect(actual.get(path), `${name}.${path}`).toBe(kind);
            }
        });
    }
});
