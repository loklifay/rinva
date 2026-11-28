<script lang="ts">
    import { ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';
    import CurveEditor from './adjustments/CurveEditor.svelte';
    import { identityCurve, type CurvePoint } from './adjustments/types';
    import MenuSelect from './MenuSelect.svelte';
    import {
        DYNAMICS_SENSORS,
        DYNAMICS_TARGETS,
        linkOf,
        withLink,
        type DynamicsLink,
        type DynamicsSensor,
        type DynamicsTarget
    } from './brushDynamics';

    interface Props {
        links: DynamicsLink[];
        onchange: (links: DynamicsLink[]) => void;
    }

    let { links, onchange }: Props = $props();

    let target = $state<DynamicsTarget>('size');
    let picked = $state<DynamicsSensor | null>(null);

    const targetOptions = $derived(
        DYNAMICS_TARGETS.map((value) => ({
            value,
            label: links.some((link) => link.target === value && link.enabled)
                ? $t('designer.options.dynamicsTargetActive', {
                      values: { name: $t(`designer.options.dynamicsTarget.${value}`) }
                  })
                : $t(`designer.options.dynamicsTarget.${value}`)
        }))
    );

    const enabled = $derived(
        DYNAMICS_SENSORS.filter((sensor) => linkOf(links, sensor, target).enabled)
    );

    const shown = $derived(picked && enabled.includes(picked) ? picked : (enabled[0] ?? null));

    const sensorOptions = $derived(
        enabled.map((value) => ({
            value,
            label: $t(`designer.options.dynamicsSensor.${value}`)
        }))
    );

    function toggle(sensor: DynamicsSensor): void {
        const link = linkOf(links, sensor, target);
        onchange(withLink(links, { ...link, enabled: !link.enabled }));
        if (!link.enabled) picked = sensor;
    }

    function setCurve(curve: CurvePoint[]): void {
        if (!shown) return;
        onchange(withLink(links, { ...linkOf(links, shown, target), curve }));
    }
</script>

<div class="dynamics">
    <div class="dynamics-row">
        <span class="dynamics-caption">{$t('designer.options.dynamics')}</span>
        <MenuSelect
            label={$t('designer.options.dynamicsTargetLabel')}
            value={target}
            options={targetOptions}
            onchange={(value) => (target = value)}
        />
    </div>
    <div class="dynamics-sensors" role="group" aria-label={$t('designer.options.dynamicsSensors')}>
        {#each DYNAMICS_SENSORS as sensor (sensor)}
            <ToggleOption
                active={linkOf(links, sensor, target).enabled}
                onclick={() => toggle(sensor)}
                title={$t(`designer.options.dynamicsSensorHint.${sensor}`)}
            >
                {$t(`designer.options.dynamicsSensor.${sensor}`)}
            </ToggleOption>
        {/each}
    </div>
    {#if shown}
        <div class="dynamics-row">
            {#if enabled.length > 1}
                <MenuSelect
                    label={$t('designer.options.dynamicsCurve')}
                    value={shown}
                    options={sensorOptions}
                    showLabel
                    onchange={(value) => (picked = value)}
                />
            {:else}
                <span class="dynamics-caption">
                    {$t('designer.options.dynamicsCurveOf', {
                        values: { name: $t(`designer.options.dynamicsSensor.${shown}`) }
                    })}
                </span>
            {/if}
            <ToggleOption
                onclick={() => setCurve(identityCurve())}
                title={$t('designer.options.dynamicsCurveResetHint')}
            >
                {$t('designer.options.dynamicsCurveReset')}
            </ToggleOption>
        </div>
        <CurveEditor points={linkOf(links, shown, target).curve} onchange={setCurve} />
    {/if}
</div>

<style>
    .dynamics {
        display: flex;
        flex-direction: column;
        gap: var(--space-2xs);
    }

    .dynamics-row {
        display: flex;
        align-items: center;
        gap: var(--space-2xs);
    }

    .dynamics-caption {
        flex: 1;
        color: var(--on-dark-secondary);
        font-size: var(--font-sm);
    }

    .dynamics-sensors {
        display: flex;
        flex-wrap: wrap;
        gap: var(--space-2xs);
    }
</style>
