import { describe, it, expect } from 'vitest';
import { HexDraft } from './hexDraft.svelte';

function field(short: boolean) {
    let value = '#112233';
    const sent: string[] = [];
    const hex = new HexDraft(
        () => value,
        (color) => {
            sent.push(color);
            value = color;
        },
        { short }
    );
    return { hex, sent };
}

describe('colour entry with a draft', () => {
    it('an incomplete entry stays in the field and is not emitted', () => {
        const { hex, sent } = field(true);

        hex.input('#ff0');
        hex.input('#ff00');

        expect(hex.shown).toBe('#ff00');
        expect(sent).toEqual(['#ffff00']);
    });

    it('leaving the field restores the entry of the current colour', () => {
        const { hex } = field(false);

        hex.input('#abc');
        hex.blur();

        expect(hex.shown).toBe('#112233');
    });

    it('the policy decides whether a short entry is a colour', () => {
        const short = field(true);
        const full = field(false);

        short.hex.input('#abc');
        full.hex.input('#abc');
        full.hex.input('AABBCC');

        expect(short.sent).toEqual(['#aabbcc']);
        expect(full.sent).toEqual(['#aabbcc']);
    });
});
