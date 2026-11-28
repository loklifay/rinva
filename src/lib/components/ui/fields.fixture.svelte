<script lang="ts">
    import HexColorField from './HexColorField.svelte';
    import NumberField from './NumberField.svelte';
    import Slider from './Slider.svelte';
    import StepperArrows from './StepperArrows.svelte';
    import Switch from './Switch.svelte';

    interface Props {
        checked?: boolean;
        number?: string;
        slider?: number;
        sliderLive?: boolean;
        color?: string;
        disabled?: boolean;
        onSwitch?: (checked: boolean) => void;
        onNumber?: (value: string) => void;
        onSlider?: (value: number) => void;
        onColor?: (value: string) => void;
        onStep?: (delta: 1 | -1) => void;
    }

    let {
        checked = $bindable(false),
        number = $bindable('50'),
        slider = $bindable(30),
        sliderLive = true,
        color = $bindable('#336699'),
        disabled = false,
        onSwitch,
        onNumber,
        onSlider,
        onColor,
        onStep
    }: Props = $props();
</script>

<Switch
    {checked}
    label="Show ratings"
    description="Stars on the tile and in the strip above the name"
    {disabled}
    onchange={(next) => {
        checked = next;
        onSwitch?.(next);
    }}
/>

<NumberField
    label="Column width"
    value={number}
    min={50}
    max={400}
    {disabled}
    onchange={(next) => {
        number = next;
        onNumber?.(next);
    }}
/>

<Slider
    value={slider}
    min={0}
    max={100}
    step={10}
    label="Opacity"
    ticks={[0, 50, 100]}
    format={(value) => `${value}%`}
    resetValue={50}
    title="Double-click to reset to 50%"
    live={sliderLive}
    onchange={(next) => {
        slider = next;
        onSlider?.(next);
    }}
/>

<HexColorField
    value={color}
    label="Label colour"
    onchange={(next) => {
        color = next;
        onColor?.(next);
    }}
/>

<StepperArrows increaseLabel="More" decreaseLabel="Less" onstep={(delta) => onStep?.(delta)} />
