<script lang="ts">
    import { asset } from '$app/paths';
    import { t } from '#lib/i18n/index.js';
    import { Button, Icon, Modal } from '#lib/components/ui/index.js';
    import { APP_VERSION } from '#lib/version.js';
    import { openUrl } from '#lib/services/tauri/index.js';
    import { overlayStore } from '#lib/stores/overlay.svelte.js';
    import LicensesModal from './LicensesModal.svelte';

    interface Props {
        open?: boolean;
    }

    let { open = $bindable(false) }: Props = $props();

    let showLicenses = $state(false);

    const REPOSITORY = 'https://github.com/loklifay/rinva';
</script>

<Modal bind:open title={$t('about.title')} icon="info" compact>
    <div class="about">
        <div class="about-header">
            <img class="about-logo" src={asset('logo-128.webp')} alt="" width="64" height="64" />

            <div>
                <h2 class="about-name">Rinva</h2>
                <div class="about-release">
                    <p class="about-version">
                        {$t('settings.version', { values: { version: APP_VERSION } })}
                    </p>
                    <Button
                        size="sm"
                        variant="ghost"
                        onclick={() => {
                            overlayStore.set('update', true);
                        }}
                    >
                        <Icon name="download" size={16} />
                        {$t('update.checkNow')}
                    </Button>
                </div>
            </div>
        </div>

        <dl class="about-facts">
            <div>
                <dt>{$t('about.license')}</dt>
                <dd>EUPL-1.2</dd>
            </div>

            <div>
                <dt>{$t('about.thirdParty')}</dt>
                <dd>
                    <Button size="sm" onclick={() => (showLicenses = true)}>
                        {$t('about.openLicenses')}
                    </Button>
                </dd>
            </div>
        </dl>

        <div class="about-actions">
            <Button variant="ghost" onclick={() => openUrl(REPOSITORY)}>
                <Icon name="externalLink" size={16} />
                {$t('about.repository')}
            </Button>
            <Button
                variant="ghost"
                onclick={() => {
                    open = false;
                    overlayStore.set('cheatSheet', true);
                }}
            >
                <Icon name="keyboard" size={16} />
                {$t('cheatSheet.title')}
            </Button>
        </div>
    </div>
</Modal>

<LicensesModal bind:open={showLicenses} />

<style>
    .about {
        display: flex;
        flex-direction: column;
        gap: var(--space-sm);
        max-width: 460px;
    }

    .about-header {
        display: flex;
        align-items: center;
        gap: var(--space-md);
    }

    /* A 128 px file at 64 CSS px stays sharp on 2x displays. */
    .about-logo {
        flex-shrink: 0;
        width: 64px;
        height: 64px;
    }

    .about-name {
        margin: 0;
        font-size: var(--font-2xl);
        font-weight: var(--weight-bold);
    }

    .about-release {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
        flex-wrap: wrap;
    }

    .about-version {
        margin: 0;
        color: var(--text-secondary);
    }

    .about-facts {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
        margin: var(--space-sm) 0 0;
    }

    .about-facts div {
        display: flex;
        align-items: center;
        gap: var(--space-sm);
    }

    dt {
        min-width: 160px;
        color: var(--text-secondary);
    }

    dd {
        margin: 0;
    }

    .about-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-sm);
        margin-top: var(--space-md);
    }
</style>
