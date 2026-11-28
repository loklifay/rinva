<script lang="ts">
    import { ToggleGroup, ToggleOption } from '#lib/components/ui/index.js';
    import { t } from '#lib/i18n/index.js';

    type Position = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

    interface Props {
        value: Position;
        label: string;
        positions?: Position[];
        onchange: (value: Position) => void;
    }

    let {
        value,
        label,
        positions = ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
        onchange
    }: Props = $props();

    const positionIcons: Record<Position, { x: number; y: number }> = {
        'top-left': { x: 2, y: 2 },
        'top-right': { x: 9, y: 2 },
        'bottom-left': { x: 2, y: 9 },
        'bottom-right': { x: 9, y: 9 }
    };
</script>

<ToggleGroup {value} {onchange} {label}>
    {#each positions as pos (pos)}
        <ToggleOption
            value={pos}
            icon
            title={$t(
                `settings.position${pos
                    .split('-')
                    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
                    .join('')}`
            )}
        >
            <svg
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
            >
                <rect x="1" y="1" width="14" height="14" rx="2" />
                <rect
                    x={positionIcons[pos].x}
                    y={positionIcons[pos].y}
                    width="5"
                    height="5"
                    fill="currentColor"
                    opacity="0.5"
                />
            </svg>
        </ToggleOption>
    {/each}
</ToggleGroup>
