import { describe, it, expect } from 'vitest';
import { emptyMetadata, type ImageMetadata } from '#lib/services/tauri/index.js';
import { buildPatch, changedFields, summarize, TEXT_FIELDS, type TextField } from './batchMetadata';

function file(fields: Partial<ImageMetadata>): ImageMetadata {
    return { ...emptyMetadata(), ...fields };
}

function textOf(summary: ReturnType<typeof summarize>): Record<TextField, string> {
    return Object.fromEntries(
        TEXT_FIELDS.map((field) => [field, summary.text[field].value])
    ) as Record<TextField, string>;
}

describe('batch caption edit', () => {
    it('a field is shared only if all files have the same value', () => {
        const summary = summarize([
            file({ city: 'Sochi', title: 'First' }),
            file({ city: 'Sochi', title: 'Second' })
        ]);

        expect(summary.text.city).toEqual({ value: 'Sochi', mixed: false });
        expect(summary.text.title).toEqual({ value: '', mixed: true });
    });

    it('a list splits into values present in all files and in some files', () => {
        const summary = summarize([
            file({ keywords: ['sea', 'sunset'] }),
            file({ keywords: ['mountains', 'sea'] })
        ]);

        expect(summary.lists.keywords).toEqual({ all: ['sea'], partial: ['sunset', 'mountains'] });
    });

    it('a repeat within one file does not make the value shared', () => {
        const summary = summarize([file({ keywords: ['sea', 'sea'] }), file({ keywords: [] })]);

        expect(summary.lists.keywords).toEqual({ all: [], partial: ['sea'] });
    });

    it('with no edits there is nothing to write', () => {
        const summary = summarize([file({ title: 'A' }), file({ title: 'B', city: 'Sochi' })]);

        expect(buildPatch(summary, textOf(summary), summary.lists)).toEqual({});
    });

    it('only touched fields are edited; an empty mixed field is left alone', () => {
        const summary = summarize([
            file({ title: 'A', city: 'Sochi' }),
            file({ title: 'B', city: 'Sochi' })
        ]);
        const text = { ...textOf(summary), city: '', country: ' Russia ' };

        expect(buildPatch(summary, text, summary.lists)).toEqual({
            city: '',
            country: 'Russia'
        });

        expect(buildPatch(summary, { ...textOf(summary), title: 'Shared' }, summary.lists)).toEqual(
            {
                title: 'Shared'
            }
        );
    });

    it('removed and newly shared values go into the list patch, "in some" stays', () => {
        const summary = summarize([
            file({ keywords: ['sea', 'sunset', 'vacation'] }),
            file({ keywords: ['sea', 'mountains'] })
        ]);
        const lists = {
            creators: summary.lists.creators,
            keywords: { all: ['sea', 'sunset', '2026'], partial: ['mountains'] }
        };

        expect(buildPatch(summary, textOf(summary), lists)).toEqual({
            keywords: { add: ['sea', 'sunset', '2026'], remove: ['vacation'] }
        });
    });
});

describe('single file caption edit', () => {
    it('only edited fields go into the patch', () => {
        const read = file({ title: 'Sunset', city: 'Sochi', keywords: ['sea'] });

        expect(changedFields(read, { ...read })).toEqual({});
        expect(changedFields(read, { ...read, city: '' })).toEqual({ city: '' });
    });

    it('an edited list replaces the read values in the form order', () => {
        const read = file({ creators: ['Ivanova', 'Petrov'] });

        expect(changedFields(read, { ...read, creators: ['Petrov', 'Ivanova'] })).toEqual({
            creators: { add: ['Petrov', 'Ivanova'], remove: ['Ivanova', 'Petrov'] }
        });
    });
});
