import { defaultFilter, FILTER_LIMITS, type Filter, type FilterKind } from './types';

type FilterOf<K extends FilterKind> = Extract<Filter, { kind: K }>;

/** Numeric field of filter `K` edited by a slider; the noise seed is not a parameter. */
export type FilterSliderField<K extends FilterKind> = K extends FilterKind
    ? Exclude<
          {
              [P in keyof FilterOf<K>]: FilterOf<K>[P] extends number ? P : never;
          }[keyof FilterOf<K>],
          'seed'
      >
    : never;

interface SliderSpec {
    /** Translation key of the label. */
    label: string;
    min: number;
    max: number;
    step: number;
    unit: string;
}

export interface FilterSlider<K extends FilterKind> extends SliderSpec {
    field: FilterSliderField<K>;
}

/** Slider with the field's value in the filter and in a fresh filter of the same kind. */
export interface BoundSlider extends SliderSpec {
    field: string;
    value: number;
    reset: number;
}

/** Sharpening strength for Smart Sharpen and Unsharp Mask. */
const SHARPEN_AMOUNT: SliderSpec = {
    label: 'designer.filters.amount',
    ...FILTER_LIMITS.amount,
    step: 1,
    unit: '%'
};

/** Radius in tenths of a pixel, for High Pass and Unsharp Mask. */
const FINE_RADIUS: SliderSpec = {
    label: 'designer.filters.radius',
    ...FILTER_LIMITS.radius,
    min: 0.1,
    step: 0.1,
    unit: ' px'
};

const ANGLE: SliderSpec = {
    label: 'designer.filters.angle',
    ...FILTER_LIMITS.angle,
    step: 1,
    unit: '°'
};

/** Shadows or Highlights group: the same three sliders over the group's own fields. */
function toneGroup(group: 'shadows' | 'highlights'): FilterSlider<'shadowsHighlights'>[] {
    return [
        {
            field: `${group}Amount`,
            label: 'designer.filters.amount',
            ...FILTER_LIMITS.percent,
            step: 1,
            unit: '%'
        },
        {
            field: `${group}Tone`,
            label: 'designer.filters.tone',
            ...FILTER_LIMITS.percent,
            step: 1,
            unit: '%'
        },
        {
            field: `${group}Radius`,
            label: 'designer.filters.radius',
            ...FILTER_LIMITS.radius,
            step: 1,
            unit: ' px'
        }
    ];
}

export const FILTER_SLIDERS = {
    shadowsHighlights: {
        shadows: toneGroup('shadows'),
        highlights: toneGroup('highlights')
    },
    smartSharpen: {
        main: [
            { field: 'amount', ...SHARPEN_AMOUNT },
            {
                field: 'radius',
                label: 'designer.filters.radius',
                ...FILTER_LIMITS.sharpenRadius,
                min: 0.1,
                step: 0.1,
                unit: ' px'
            },
            {
                field: 'noise',
                label: 'designer.filters.reduceNoise',
                ...FILTER_LIMITS.percent,
                step: 1,
                unit: '%'
            }
        ],
        motion: [{ field: 'angle', ...ANGLE }]
    },
    surfaceBlur: {
        main: [
            {
                field: 'radius',
                label: 'designer.filters.radius',
                ...FILTER_LIMITS.surfaceRadius,
                min: 1,
                step: 1,
                unit: ' px'
            },
            {
                field: 'threshold',
                label: 'designer.filters.threshold',
                ...FILTER_LIMITS.surfaceThreshold,
                step: 1,
                unit: ''
            }
        ]
    },
    highPass: {
        main: [{ field: 'radius', ...FINE_RADIUS }]
    },
    gaussianBlur: {
        main: [
            {
                field: 'radius',
                label: 'designer.filters.radius',
                ...FILTER_LIMITS.radius,
                step: 0.1,
                unit: ' px'
            }
        ]
    },
    unsharpMask: {
        main: [
            { field: 'amount', ...SHARPEN_AMOUNT },
            { field: 'radius', ...FINE_RADIUS },
            {
                field: 'threshold',
                label: 'designer.filters.threshold',
                ...FILTER_LIMITS.threshold,
                step: 1,
                unit: ''
            }
        ]
    },
    motionBlur: {
        main: [
            { field: 'angle', ...ANGLE },
            {
                field: 'distance',
                label: 'designer.filters.distance',
                ...FILTER_LIMITS.distance,
                min: 1,
                step: 1,
                unit: ' px'
            }
        ]
    },
    median: {
        main: [
            {
                field: 'radius',
                label: 'designer.filters.radius',
                ...FILTER_LIMITS.medianRadius,
                step: 1,
                unit: ' px'
            }
        ]
    },
    addNoise: {
        main: [
            {
                field: 'amount',
                label: 'designer.filters.amount',
                ...FILTER_LIMITS.noise,
                step: 1,
                unit: '%'
            }
        ]
    },
    pixelate: {
        main: [
            {
                field: 'cellSize',
                label: 'designer.filters.cellSize',
                ...FILTER_LIMITS.cellSize,
                step: 1,
                unit: ' px'
            }
        ]
    }
} satisfies {
    [K in Exclude<FilterKind, 'cameraRaw'>]: Record<string, FilterSlider<K>[]>;
};

/**
 * Group sliders with the filter's values and the defaults restored by a double click. The kind
 * is inferred from the filter, so a group of another filter does not compile.
 */
export function bindSliders<K extends FilterKind>(
    filter: FilterOf<K>,
    sliders: readonly FilterSlider<K>[]
): BoundSlider[] {
    const defaults = defaultFilter(filter.kind) as FilterOf<K>;
    return sliders.map((slider) => ({
        ...slider,
        field: slider.field as string,
        value: filter[slider.field] as number,
        reset: defaults[slider.field] as number
    }));
}
