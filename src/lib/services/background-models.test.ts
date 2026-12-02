import { describe, it, expect } from 'vitest';
import {
    localModelOptions,
    pickLocalModel,
    sameRemovalParams,
    type RemovalParams
} from './background-models';

const U2NET = { id: 'u2net', name: 'U²-Net' };

describe('models for local background removal', () => {
    it('a custom model file is available even without downloaded models', () => {
        expect(localModelOptions([], 'D:\\models\\own.onnx', 'Custom model')).toEqual([
            { value: 'custom', label: 'Custom model' }
        ]);
    });

    it('a custom file goes after downloaded ones and is absent without a path', () => {
        expect(localModelOptions([U2NET], 'D:\\models\\own.onnx', 'Custom')).toEqual([
            { value: 'u2net', label: 'U²-Net' },
            { value: 'custom', label: 'Custom' }
        ]);
        expect(localModelOptions([U2NET], null, 'Custom')).toEqual([
            { value: 'u2net', label: 'U²-Net' }
        ]);
    });

    it('a file outside the catalog is not offered as a model', () => {
        expect(
            localModelOptions([{ id: 'my-net', name: 'my-net' }, U2NET], null, 'Custom')
        ).toEqual([{ value: 'u2net', label: 'U²-Net' }]);
    });

    it('an unavailable saved model is replaced by the first available one', () => {
        const options = localModelOptions([U2NET], 'D:\\models\\own.onnx', 'Custom');

        expect(pickLocalModel(options, 'custom')).toBe('custom');
        expect(pickLocalModel(options, 'rmbg-1.4')).toBe('u2net');
        expect(pickLocalModel([], 'rmbg-1.4')).toBeNull();
    });
});

describe('background removal preview', () => {
    const params: RemovalParams = {
        path: 'C:\\photos\\a.jpg',
        provider: 'local',
        modelType: 'u2net',
        device: 'auto'
    };

    it('can be saved while the parameters are unchanged', () => {
        expect(sameRemovalParams(params, { ...params })).toBe(true);
    });

    it('becomes stale when the model, provider, device or file changes', () => {
        expect(sameRemovalParams(params, { ...params, modelType: 'isnet' })).toBe(false);
        expect(sameRemovalParams(params, { ...params, provider: 'remove-bg' })).toBe(false);
        expect(sameRemovalParams(params, { ...params, device: 'cpu' })).toBe(false);
        expect(sameRemovalParams(params, { ...params, path: 'C:\\photos\\b.jpg' })).toBe(false);
    });
});
