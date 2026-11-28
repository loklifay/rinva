import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SETTINGS_SECTIONS, SETTINGS_TABS, type SettingsTab } from './sections';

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
