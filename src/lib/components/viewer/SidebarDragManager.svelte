<script lang="ts">
    import { DETAILS_PANEL_WIDTH, settingsStore } from '#lib/stores/settings.svelte.js';
    import type { PanelPosition } from '#lib/stores/panels.svelte.js';
    import { Sidebar } from '#lib/components/sidebar/index.js';
    import DraggablePanel from '#lib/components/ui/DraggablePanel.svelte';
    import type { DetailsPanelPosition } from '#lib/types/index.js';
    import { t } from 'svelte-i18n';

    interface Props {
        showSidebar: boolean;
        isMaximized: boolean;
        onClose: () => void;
        renameRequest?: string | null;
        onRenameTaken?: () => void;
    }

    let {
        showSidebar,
        isMaximized,
        onClose,
        renameRequest = null,
        onRenameTaken
    }: Props = $props();

    const sidebarPosition = $derived(settingsStore.state.appearance.detailsPanelPosition);
    const panelOpacity = $derived(settingsStore.state.appearance.imageInfoOpacity / 100);

    function handlePositionChange(newPos: PanelPosition) {
        settingsStore.updateAppearance({ detailsPanelPosition: newPos as DetailsPanelPosition });
    }
</script>

{#if showSidebar}
    <DraggablePanel
        panelId="sidebar"
        title={$t('details.title')}
        position={sidebarPosition}
        backgroundOpacity={panelOpacity}
        visible={showSidebar}
        {isMaximized}
        width={settingsStore.state.appearance.detailsPanelWidth}
        minWidth={DETAILS_PANEL_WIDTH.min}
        maxWidth={DETAILS_PANEL_WIDTH.max}
        onWidthChange={(width) => settingsStore.setDetailsPanelWidth(width)}
        {onClose}
        onPositionChange={handlePositionChange}
    >
        <Sidebar visible={true} {renameRequest} {onRenameTaken} />
    </DraggablePanel>
{/if}
