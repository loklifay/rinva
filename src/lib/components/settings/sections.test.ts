import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SETTINGS_SECTIONS, SETTINGS_TABS, TAB_FIELDS, type SettingsTab } from './sections';

const TAB_FILES: Record<SettingsTab, string> = {
    appearance: 'AppearanceTab.svelte',
    behavior: 'BehaviorTab.svelte',
    display: 'DisplayTab.svelte',
    toolbar: 'ToolbarTab.svelte',
    tools: 'ToolsTab.svelte',
    bgRemoval: 'BackgroundRemovalTab.svelte',
    designer: 'DesignerTab.svelte',
    hotkeys: 'HotkeysTab.svelte'
};

/** Group headings from tab markup (`<SettingsSection title={$t('…')}`), in order. */
function headingsOf(tab: SettingsTab): string[] {
    const path = resolve(process.cwd(), 'src/lib/components/settings/tabs', TAB_FILES[tab]);
    const source = readFileSync(path, 'utf-8');
    const keys = [...source.matchAll(/<SettingsSection\s+title=\{\$t\('([^']+)'\)/g)].map(
        (match) => match[1]
    );
    // A key repeats when a group is rendered conditionally for different providers.
    return [...new Set(keys)];
}

describe('settings group index', () => {
    it('matches the headings in the tab markup', () => {
        const indexed = new Map<SettingsTab, string[]>();
        for (const tab of SETTINGS_TABS) {
            indexed.set(
                tab,
                SETTINGS_SECTIONS.filter((section) => section.tab === tab).map((s) => s.key)
            );
        }

        for (const tab of SETTINGS_TABS) {
            expect({ tab, keys: indexed.get(tab) }).toEqual({ tab, keys: headingsOf(tab) });
        }
    });

    // A row label missing from the dictionary would surface as the raw key in search.
    it('searches by row labels that exist in both the dictionary and the tab', () => {
        const dictionary = JSON.parse(
            readFileSync(resolve(process.cwd(), 'src/lib/i18n/en.json'), 'utf-8')
        );
        const missing = SETTINGS_SECTIONS.flatMap((section) => {
            const path = resolve(
                process.cwd(),
                'src/lib/components/settings/tabs',
                TAB_FILES[section.tab]
            );
            const source = readFileSync(path, 'utf-8');
            return (section.keywords ?? []).filter((key) => {
                const value = key.split('.').reduce((node, part) => node?.[part], dictionary);
                return typeof value !== 'string' || !source.includes(`'${key}'`);
            });
        });
        expect(missing).toEqual([]);
    });
});

describe('fields a tab resets', () => {
    const SECTIONS = ['appearance', 'window', 'behavior', 'gallery', 'backgroundRemoval'] as const;

    function resetBy(tab: SettingsTab): string[] {
        return Object.entries(TAB_FIELDS[tab]).flatMap(([section, fields]) =>
            fields.map((field) => `${section}.${field}`)
        );
    }

    it('belong to one tab each', () => {
        const all = SETTINGS_TABS.flatMap(resetBy);

        expect(all.filter((field, index) => all.indexOf(field) !== index)).toEqual([]);
    });

    it('include every setting the tab markup reads', () => {
        for (const tab of SETTINGS_TABS) {
            const source = readFileSync(
                resolve(process.cwd(), 'src/lib/components/settings/tabs', TAB_FILES[tab]),
                'utf-8'
            );
            const sections = `(${SECTIONS.join('|')}|designer|magnifier|colorPicker|miniMap)`;
            const stored = new RegExp(`settingsStore\\.state\\.${sections}\\.(\\w+)`, 'g');
            const local = /\bdesigner\.(\w+)/g;
            const read = [
                ...[...source.matchAll(stored)].map(([, section, field]) => `${section}.${field}`),
                ...(tab === 'designer'
                    ? [...source.matchAll(local)].map(([, field]) => `designer.${field}`)
                    : [])
            ];
            const reset = resetBy(tab);

            expect({ tab, missing: read.filter((field) => !reset.includes(field)) }).toEqual({
                tab,
                missing: []
            });
        }
    });
});
