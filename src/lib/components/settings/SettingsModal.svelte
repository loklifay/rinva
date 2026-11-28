<script lang="ts">
    import { t } from '#lib/i18n/index.js';
    import { settingsStore } from '#lib/stores/settings.svelte.js';
    import { CloseButton, Icon, IconButton, Modal, SearchBar } from '#lib/components/ui/index.js';
    import {
        SETTINGS_SECTIONS,
        SETTINGS_TABS,
        type SettingsSection as SearchSection,
        type SettingsTab
    } from './sections';
    import { overlayStore } from '#lib/stores/overlay.svelte.js';
    import { APP_VERSION } from '#lib/version.js';
    import type { IconName } from '#lib/icons.js';
    import type { RevealOrigin } from '#lib/services/themeReveal.js';
    import type { SettingsSection, Theme } from '#lib/types/index.js';
    import {
        AppearanceTab,
        BehaviorTab,
        DisplayTab,
        ToolbarTab,
        ToolsTab,
        HotkeysTab,
        BackgroundRemovalTab,
        DesignerTab
    } from './tabs';
    import './settings-modal.css';
    import { stableColumns } from './stableColumns';
    import { tick } from 'svelte';
    import { Tween } from 'svelte/motion';
    import { cubicOut } from 'svelte/easing';
    import { motionDuration } from '#lib/motion.js';
    import { save as saveDialog, open as openDialog } from '@tauri-apps/plugin-dialog';
    import { confirm } from '#lib/stores/confirm.svelte.js';
    import { exportSettings, importSettings } from '#lib/services/tauri/settingsService.js';
    import { toast } from '#lib/stores/toast.svelte.js';

    interface Props {
        open?: boolean;
    }

    let { open = $bindable(false) }: Props = $props();

    const uid = $props.id();

    let activeTab = $state<SettingsTab>('appearance');
    let searchQuery = $state('');
    let contentEl = $state<HTMLDivElement>();

    const TAB_META: Record<SettingsTab, { label: string; icon: IconName }> = {
        appearance: { label: 'settings.appearance', icon: 'sun' },
        behavior: { label: 'settings.behavior', icon: 'settings' },
        display: { label: 'settings.display', icon: 'monitor' },
        toolbar: { label: 'settings.toolbarTab', icon: 'toolbar' },
        tools: { label: 'settings.tools', icon: 'wrench' },
        bgRemoval: { label: 'settings.bgRemoval', icon: 'removeBackground' },
        designer: { label: 'settings.designerTab', icon: 'designer' },
        hotkeys: { label: 'settings.hotkeys', icon: 'keyboard' }
    };

    /** Tabs preceded by a gap in the column. */
    const GROUP_STARTS = new Set<SettingsTab>(['tools', 'hotkeys']);

    let matches = $derived.by(() => {
        const query = searchQuery.trim().toLowerCase();
        if (!query) return [];
        return SETTINGS_SECTIONS.flatMap(
            (section): (SearchSection & { title: string; row: string | null })[] => {
                const title = $t(section.key);
                if (title.toLowerCase().includes(query)) return [{ ...section, title, row: null }];
                const row = section.keywords
                    ?.map((key) => $t(key))
                    .find((label) => label.toLowerCase().includes(query));
                return row ? [{ ...section, title, row }] : [];
            }
        );
    });

    /** Looked up by heading text, the same text the search matched. */
    async function goToSection(tab: SettingsTab, title: string) {
        activeTab = tab;
        searchQuery = '';
        await tick();

        const section = [...(contentEl?.querySelectorAll('.settings-section') ?? [])].find(
            (node) => node.querySelector('h3')?.textContent?.trim() === title
        );
        if (!section) return;

        section.scrollIntoView({ block: 'center', behavior: 'smooth' });
        // Waits for the animation end event, not a timer: reduced motion changes the duration.
        section.classList.add('found');
        section.addEventListener('animationend', () => section.classList.remove('found'), {
            once: true
        });
    }

    let navCollapsed = $derived(settingsStore.state.appearance.settingsNavCollapsed);
    const settingsScale = Tween.of(() => settingsStore.state.appearance.settingsScale / 100, {
        duration: () => motionDuration(280),
        easing: cubicOut
    });

    function toggleNav() {
        settingsStore.updateAppearance({ settingsNavCollapsed: !navCollapsed });
    }

    function handleThemeChange(theme: Theme, origin: RevealOrigin) {
        settingsStore.setTheme(theme, origin);
    }

    async function handleExport() {
        try {
            const path = await saveDialog({
                defaultPath: 'rinva-settings.json',
                filters: [{ name: 'JSON', extensions: ['json'] }]
            });
            if (path) {
                await exportSettings(path);
                toast.success($t('settings.exportSuccess'));
            }
        } catch (e) {
            console.error('Failed to export settings:', e);
            toast.error($t('toast.settingsSaveFailed'));
        }
    }

    async function handleImport() {
        try {
            const path = await openDialog({
                multiple: false,
                filters: [{ name: 'JSON', extensions: ['json'] }]
            });
            if (path) {
                const confirmed = await confirm({
                    title: $t('dialogs.importSettingsTitle'),
                    message: $t('dialogs.importSettingsMessage'),
                    confirmLabel: $t('dialogs.confirmImport'),
                    icon: 'upload'
                });
                if (!confirmed) return;
                await importSettings(path as string);
                await settingsStore.applyImported();
                toast.success($t('settings.importSuccess'));
            }
        } catch (e) {
            console.error('Failed to import settings:', e);
            toast.error($t('toast.settingsSaveFailed'));
        }
    }

    let navButtons = $state<Partial<Record<SettingsTab, HTMLButtonElement>>>({});

    function handleTabKeyDown(e: KeyboardEvent) {
        const idx = SETTINGS_TABS.indexOf(activeTab);
        let next = -1;
        if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
            next = idx < SETTINGS_TABS.length - 1 ? idx + 1 : 0;
        } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            next = idx > 0 ? idx - 1 : SETTINGS_TABS.length - 1;
        } else if (e.key === 'Home') {
            next = 0;
        } else if (e.key === 'End') {
            next = SETTINGS_TABS.length - 1;
        }
        if (next < 0) return;
        e.preventDefault();
        activeTab = SETTINGS_TABS[next];
        navButtons[activeTab]?.focus();
    }

    let indicator = $state<{ x: number; y: number; width: number; height: number } | null>(null);
    let indicatorPlaced = $state(false);

    $effect(() => {
        const button = navButtons[activeTab];
        void navCollapsed;
        if (!button) return;
        const measure = () => {
            indicator = {
                x: button.offsetLeft,
                y: button.offsetTop,
                width: button.offsetWidth,
                height: button.offsetHeight
            };
        };
        measure();
        requestAnimationFrame(() => (indicatorPlaced = true));
        const observer = new ResizeObserver(measure);
        observer.observe(button);
        if (button.parentElement) observer.observe(button.parentElement);
        return () => observer.disconnect();
    });

    async function handleReset() {
        const confirmed = await confirm({
            title: $t('dialogs.resetSettingsTitle'),
            message: $t('dialogs.resetSettingsMessage'),
            confirmLabel: $t('dialogs.confirmReset'),
            icon: 'reset'
        });
        if (confirmed) settingsStore.reset();
    }

    /** `AppSettings` sections each tab edits; they do not always match the tab. */
    const TAB_SECTIONS: Record<SettingsTab, readonly SettingsSection[]> = {
        appearance: ['appearance'],
        behavior: ['window', 'behavior', 'trash', 'duplicates', 'convert'],
        display: ['gallery', 'miniMap', 'slideshow'],
        toolbar: ['toolbar'],
        tools: ['magnifier', 'colorPicker', 'crop'],
        bgRemoval: ['backgroundRemoval'],
        designer: ['designer'],
        hotkeys: ['shortcuts']
    };

    async function handleResetTab() {
        const confirmed = await confirm({
            title: $t('dialogs.resetSectionTitle'),
            message: $t('dialogs.resetSectionMessage', {
                values: { section: $t(TAB_META[activeTab].label) }
            }),
            confirmLabel: $t('dialogs.confirmReset'),
            icon: 'reset'
        });
        if (confirmed) settingsStore.resetSections(TAB_SECTIONS[activeTab]);
    }

    let searching = $derived(searchQuery.trim() !== '');
</script>

<Modal bind:open label={$t('settings.title')} zoom={settingsScale.current}>
    <div class="settings-container" class:nav-collapsed={navCollapsed}>
        <div class="settings-layout">
            <nav class="settings-nav">
                <div class="nav-head">
                    <h2 class="nav-title">{$t('settings.title')}</h2>
                    <IconButton
                        class="nav-toggle"
                        size="sm"
                        onclick={toggleNav}
                        title={navCollapsed ? $t('settings.expandNav') : $t('settings.collapseNav')}
                    >
                        <Icon name="chevronRight" size={16} class={navCollapsed ? '' : 'flipped'} />
                    </IconButton>
                </div>

                <div class="nav-tabs" role="tablist" aria-orientation="vertical">
                    {#if indicator}
                        <span
                            class="nav-indicator"
                            class:placed={indicatorPlaced}
                            aria-hidden="true"
                            style:transform="translate({indicator.x}px, {indicator.y}px)"
                            style:width="{indicator.width}px"
                            style:height="{indicator.height}px"
                        ></span>
                    {/if}
                    {#each SETTINGS_TABS as tab (tab)}
                        {#if GROUP_STARTS.has(tab)}
                            <span class="nav-gap" aria-hidden="true"></span>
                        {/if}
                        <button
                            bind:this={navButtons[tab]}
                            class="nav-item"
                            class:active={activeTab === tab && !searching}
                            onclick={() => {
                                activeTab = tab;
                                searchQuery = '';
                            }}
                            onkeydown={handleTabKeyDown}
                            title={navCollapsed ? $t(TAB_META[tab].label) : undefined}
                            role="tab"
                            aria-selected={activeTab === tab}
                            id="{uid}-tab-{tab}"
                            aria-controls="{uid}-panel"
                            tabindex={activeTab === tab ? 0 : -1}
                        >
                            <Icon name={TAB_META[tab].icon} size={18} strokeWidth={1.75} />
                            <span class="nav-label">{$t(TAB_META[tab].label)}</span>
                        </button>
                    {/each}
                </div>

                <div class="nav-foot">
                    <div class="nav-actions">
                        <IconButton
                            size="sm"
                            title={$t('settings.exportSettings')}
                            onclick={handleExport}
                        >
                            <Icon name="upload" size={16} />
                        </IconButton>
                        <IconButton
                            size="sm"
                            title={$t('settings.importSettings')}
                            onclick={handleImport}
                        >
                            <Icon name="download" size={16} />
                        </IconButton>
                        <IconButton
                            size="sm"
                            danger
                            title={$t('settings.reset')}
                            onclick={handleReset}
                        >
                            <Icon name="reset" size={16} />
                        </IconButton>
                    </div>
                    <button
                        type="button"
                        class="app-version"
                        onclick={() => overlayStore.set('about', true)}
                    >
                        {$t('settings.version', { values: { version: APP_VERSION } })}
                    </button>
                </div>
            </nav>

            <div class="settings-main">
                <header class="settings-header">
                    {#if searching}
                        <h2 class="page-title">{$t('settings.searchPlaceholder')}</h2>
                    {:else}
                        {#key activeTab}
                            <h2 class="page-title">{$t(TAB_META[activeTab].label)}</h2>
                        {/key}
                        <IconButton
                            size="sm"
                            title={$t('settings.resetSection')}
                            onclick={handleResetTab}
                        >
                            <Icon name="reset" size={16} />
                        </IconButton>
                    {/if}
                    <div class="settings-search">
                        <SearchBar
                            value={searchQuery}
                            onInput={(value) => (searchQuery = value)}
                            onClose={() => (searchQuery = '')}
                            placeholder={$t('settings.searchPlaceholder')}
                        />
                    </div>
                    <CloseButton size={32} onclick={() => (open = false)} />
                </header>

                <!-- One panel serves all tabs, so the active tab button names it. -->
                <div
                    bind:this={contentEl}
                    class="settings-content"
                    role="tabpanel"
                    id="{uid}-panel"
                    aria-labelledby="{uid}-tab-{activeTab}"
                >
                    {#if searching}
                        {#if matches.length === 0}
                            <p class="settings-search-empty">{$t('settings.searchNothing')}</p>
                        {:else}
                            <ul class="settings-search-results">
                                {#each matches as match (match.tab + match.key)}
                                    <li>
                                        <button
                                            type="button"
                                            class="settings-search-hit"
                                            onclick={() => goToSection(match.tab, match.title)}
                                        >
                                            <Icon name={TAB_META[match.tab].icon} size={16} />
                                            <span class="hit-title">
                                                {match.row ?? match.title}
                                                {#if match.row}
                                                    <span class="hit-group">{match.title}</span>
                                                {/if}
                                            </span>
                                            <span class="hit-tab">
                                                {$t(TAB_META[match.tab].label)}
                                            </span>
                                        </button>
                                    </li>
                                {/each}
                            </ul>
                        {/if}
                    {:else}
                        {#key activeTab}
                            <div class="settings-page" use:stableColumns>
                                {#if activeTab === 'appearance'}
                                    <AppearanceTab
                                        onThemeChange={handleThemeChange}
                                        onLanguageChange={(lang) => settingsStore.setLanguage(lang)}
                                    />
                                {:else if activeTab === 'behavior'}
                                    <BehaviorTab />
                                {:else if activeTab === 'display'}
                                    <DisplayTab />
                                {:else if activeTab === 'toolbar'}
                                    <ToolbarTab />
                                {:else if activeTab === 'tools'}
                                    <ToolsTab onNavigateToHotkeys={() => (activeTab = 'hotkeys')} />
                                {:else if activeTab === 'bgRemoval'}
                                    <BackgroundRemovalTab />
                                {:else if activeTab === 'designer'}
                                    <DesignerTab />
                                {:else}
                                    <HotkeysTab />
                                {/if}
                            </div>
                        {/key}
                    {/if}
                </div>
            </div>
        </div>
    </div>
</Modal>

<style>
    .settings-container {
        /* The only place where theme steps are assigned to settings elements. */
        --settings-bg: var(--pane-bg);
        --settings-card: var(--pane-card);
        --settings-card-hover: var(--pane-card-hover);
        --settings-well: var(--pane-well);
        --settings-well-hover: var(--pane-well-hover);
        --settings-text: var(--text-primary);
        --settings-text-muted: var(--text-secondary);
        --settings-text-dim: var(--text-muted);
        --settings-accent: var(--accent);

        --toggle-group-bg: var(--settings-bg);
        --toggle-group-radius: var(--radius-lg);
        --toggle-indicator-radius: var(--radius-md);
        --toggle-bg-active: var(--settings-well-hover);
        --toggle-bg-hover: transparent;
        --toggle-fg: var(--settings-text-muted);
        --toggle-fg-active: var(--settings-text);

        --select-border: transparent;
        --select-border-hover: transparent;
        --select-bg: var(--settings-well);
        --select-bg-hover: var(--settings-well-hover);
        --select-list-bg: var(--settings-card-hover);
        --select-bg-active: var(--settings-well-hover);
        --select-radius: var(--radius-lg);

        --slider-track: var(--settings-well);
        --slider-label-width: 55%;
        --slider-label-fg: var(--settings-text);
        --slider-value-fg: var(--settings-text);

        --switch-track: var(--settings-well-hover);
        --switch-fg: var(--settings-text);
        --switch-fg-muted: var(--settings-text-dim);

        --btn-secondary-bg: var(--settings-well);
        --btn-secondary-bg-hover: var(--settings-well-hover);

        --icon-btn-fg: var(--settings-text-muted);
        --icon-btn-fg-hover: var(--settings-text);
        --icon-btn-bg-hover: var(--settings-well);
        --icon-btn-fg-active: var(--settings-text);
        --icon-btn-bg-active: transparent;
        --icon-btn-radius: var(--radius-lg);

        --search-bar-bg: var(--settings-well);
        --search-bar-underline: none;
        --search-bar-radius: var(--radius-pill);

        container: settings / inline-size;
        display: flex;
        flex-direction: column;
        /* Screen-based measures are divided by the window `zoom` to keep it on screen. */
        width: clamp(340px, calc(94vw * var(--modal-unzoom, 1)), 1600px);
        height: min(calc(90vh * var(--modal-unzoom, 1)), 1000px);
        min-height: min(calc(400px * var(--modal-unzoom, 1)), calc(100vh * var(--modal-unzoom, 1)));
        background: var(--settings-bg);
        color: var(--settings-text);
        border-radius: var(--radius-2xl);
        overflow: hidden;
    }

    /* The grid sits below the query container, which an element cannot query for its own size. */
    .settings-layout {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        flex: 1;
        min-height: 0;
    }

    .settings-nav {
        display: flex;
        flex-direction: column;
        gap: var(--space-md);
        width: 236px;
        padding: var(--space-lg) var(--space-md);
        transition: width var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1);
        overflow: hidden;
    }

    .nav-collapsed .settings-nav {
        width: 64px;
        padding-inline: var(--space-sm);
    }

    .nav-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--space-sm);
        min-height: 32px;
        padding-left: var(--space-sm);
    }

    .nav-title {
        margin: 0;
        font-size: var(--font-2xl);
        font-weight: var(--weight-bold);
        letter-spacing: -0.01em;
        white-space: nowrap;
    }

    .nav-collapsed .nav-head {
        justify-content: center;
        padding-left: 0;
    }

    .nav-collapsed .nav-title {
        display: none;
    }

    .settings-nav :global(.nav-toggle svg) {
        transition: transform var(--duration-slower);
    }

    .settings-nav :global(.nav-toggle svg.flipped) {
        transform: rotate(180deg);
    }

    .nav-tabs {
        position: relative;
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        scrollbar-width: none;
    }

    .nav-indicator {
        position: absolute;
        top: 0;
        left: 0;
        border-radius: var(--radius-lg);
        background: var(--settings-card);
        pointer-events: none;
    }

    .nav-indicator::before {
        content: '';
        position: absolute;
        top: 25%;
        bottom: 25%;
        left: 0;
        width: 3px;
        border-radius: var(--radius-pill);
        background: var(--settings-accent);
    }

    .nav-indicator.placed {
        transition:
            transform var(--duration-slower) cubic-bezier(0.34, 1.25, 0.64, 1),
            width var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1),
            height var(--duration-slower);
    }

    .nav-gap {
        flex: 0 0 var(--space-md);
    }

    .nav-item {
        position: relative;
        display: flex;
        align-items: center;
        gap: var(--space-md);
        padding: var(--space-sm) var(--space-md);
        border: none;
        border-radius: var(--radius-lg);
        background: transparent;
        color: var(--settings-text-muted);
        font-size: var(--font-lg);
        font-weight: var(--weight-medium);
        text-align: left;
        white-space: nowrap;
        cursor: pointer;
        transition:
            color var(--duration-base),
            background-color var(--duration-base);
    }

    .nav-item:hover {
        color: var(--settings-text);
        background: rgba(var(--accent-rgb), 0.04);
    }

    .nav-item.active {
        color: var(--settings-text);
    }

    .nav-item.active :global(svg) {
        color: var(--settings-accent);
    }

    .nav-item :global(svg) {
        flex-shrink: 0;
        transition:
            color var(--duration-base),
            transform var(--duration-slow);
    }

    .nav-item:active :global(svg) {
        transform: scale(0.9);
    }

    .nav-collapsed .nav-item {
        justify-content: center;
        padding: var(--space-sm);
    }

    .nav-collapsed .nav-label {
        display: none;
    }

    .nav-foot {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        padding-left: var(--space-2xs);
    }

    .nav-actions {
        display: flex;
        gap: var(--space-3xs);
    }

    .nav-collapsed .nav-actions {
        flex-direction: column;
        align-items: center;
    }

    .nav-collapsed .nav-foot {
        padding-left: 0;
    }

    .nav-collapsed .app-version {
        display: none;
    }

    .app-version {
        align-self: flex-start;
        padding: 0 var(--space-xs);
        border: none;
        background: none;
        font: inherit;
        font-size: var(--font-sm);
        color: var(--settings-text-dim);
        cursor: pointer;
    }

    .app-version:hover {
        color: var(--settings-text);
    }

    .settings-main {
        display: flex;
        flex-direction: column;
        min-width: 0;
        min-height: 0;
    }

    .settings-header {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        padding: var(--space-lg) var(--space-lg) var(--space-md) var(--space-sm);
    }

    .page-title {
        margin: 0;
        font-size: var(--font-2xl);
        font-weight: var(--weight-semibold);
        letter-spacing: -0.01em;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        animation: page-title-in var(--duration-slower) cubic-bezier(0.16, 1, 0.3, 1);
    }

    @keyframes page-title-in {
        from {
            opacity: 0;
            transform: translateX(-6px);
        }
    }

    .settings-search {
        flex: 0 1 280px;
        min-width: 140px;
        margin-left: auto;
    }

    .settings-content {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        padding: 0 var(--space-lg) var(--space-lg) var(--space-sm);
        font-size: var(--font-lg);
        scrollbar-width: thin;
        scrollbar-color: var(--settings-well-hover) transparent;
    }

    .settings-search-empty {
        padding: var(--space-xl) 0;
        color: var(--settings-text-muted);
        text-align: center;
    }

    .settings-search-results {
        display: flex;
        flex-direction: column;
        gap: var(--space-3xs);
        max-width: 720px;
        margin: 0;
        padding: 0;
        list-style: none;
    }

    .settings-search-results li {
        animation: search-hit-in var(--duration-slow) cubic-bezier(0.16, 1, 0.3, 1) both;
    }

    @keyframes search-hit-in {
        from {
            opacity: 0;
            transform: translateY(4px);
        }
    }

    .settings-search-hit {
        display: flex;
        align-items: center;
        gap: var(--space-md);
        width: 100%;
        padding: var(--space-md) var(--space-lg);
        border: none;
        border-radius: var(--radius-lg);
        background: var(--settings-card);
        color: var(--settings-text);
        font-size: var(--font-lg);
        text-align: left;
        cursor: pointer;
        transition: background-color var(--duration-base);
    }

    .settings-search-hit:hover {
        background: var(--settings-card-hover);
    }

    .settings-search-hit :global(svg) {
        color: var(--settings-accent);
        flex-shrink: 0;
    }

    .hit-title {
        display: flex;
        flex: 1;
        flex-direction: column;
    }

    .hit-group {
        font-size: var(--font-sm);
        color: var(--settings-text-dim);
    }

    .hit-tab {
        color: var(--settings-text-dim);
        font-size: var(--font-sm);
        white-space: nowrap;
    }

    .settings-content :global(.settings-section.found) {
        animation: settings-found 1.6s ease-out;
    }

    @keyframes settings-found {
        0%,
        50% {
            box-shadow: inset 0 0 0 2px rgba(var(--accent-rgb), 0.5);
            background: color-mix(in srgb, var(--settings-accent) 10%, var(--settings-card));
        }
    }

    @container settings (max-width: 720px) {
        .settings-layout {
            grid-template-columns: minmax(0, 1fr);
            grid-template-rows: auto minmax(0, 1fr);
        }

        .settings-nav,
        .nav-collapsed .settings-nav {
            flex-direction: row;
            align-items: center;
            width: auto;
            padding: var(--space-sm) var(--space-md) 0;
        }

        .nav-head,
        .nav-foot {
            display: none;
        }

        .nav-tabs {
            flex-direction: row;
            overflow-x: auto;
            overflow-y: hidden;
        }

        .nav-gap {
            flex-basis: var(--space-xs);
        }

        .nav-item {
            padding: var(--space-sm);
        }

        .nav-label {
            display: none;
        }

        .nav-indicator::before {
            top: auto;
            bottom: 0;
            left: 25%;
            right: 25%;
            width: auto;
            height: 3px;
        }

        .settings-header {
            flex-wrap: wrap;
            padding-left: var(--space-md);
        }

        .settings-search {
            flex-basis: 100%;
            order: 3;
        }

        .settings-content {
            padding-left: var(--space-md);
            padding-right: var(--space-md);
        }
    }
</style>
