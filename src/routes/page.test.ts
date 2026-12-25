import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'svelte/compiler';

function topLevelNodes(): string[] {
    const path = resolve(process.cwd(), 'src/routes/+page.svelte');
    const { fragment } = parse(readFileSync(path, 'utf-8'), { modern: true });
    return fragment.nodes.flatMap((node) => {
        if (node.type === 'Component') return [node.name];
        if (node.type !== 'RegularElement') return [];
        const names = node.attributes.flatMap((attribute) =>
            attribute.type === 'Attribute' &&
            attribute.name === 'class' &&
            Array.isArray(attribute.value)
                ? attribute.value.map((part) => (part.type === 'Text' ? part.data : ''))
                : []
        );
        return [names.join('')];
    });
}

describe('window buttons', () => {
    it('come after everything that may declare a drag strip', () => {
        const nodes = topLevelNodes();

        expect(nodes).toContain('rinva-app');
        expect(nodes).toContain('ModalManager');
        expect(nodes.at(-1)).toBe('window-controls');
    });
});
