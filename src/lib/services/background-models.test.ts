import { describe, it, expect } from 'vitest';
import {
    findLocalModel,
    localModelOptions,
    pickLocalModel,
    sameRemovalParams,
    type RemovalParams
} from './background-models';

const U2NET = { id: 'u2net', name: 'U²-Net' };
const OWN = 'D:\\models\\own.onnx';
const MY_NET = { id: 'my-net', name: 'my-net', localPath: 'C:\\models\\my-net.onnx' };

describe('models for local background removal', () => {
    it('a custom model file is available even without downloaded models', () => {
        expect(localModelOptions([], OWN, 'Custom model')).toEqual([
            {
                value: OWN,
                label: 'Custom model',
                choice: { localModel: 'custom', customModelPath: OWN }
            }
        ]);
    });

    it('a custom file goes after downloaded ones and is absent without a path', () => {
        expect(localModelOptions([U2NET], OWN, 'Custom').map(({ value }) => value)).toEqual([
            'u2net',
            OWN
        ]);
        expect(localModelOptions([U2NET], null, 'Custom').map(({ value }) => value)).toEqual([
            'u2net'
        ]);
    });

    it('choosing a catalog model keeps the custom file', () => {
        expect(localModelOptions([U2NET], OWN, 'Custom')[0].choice).toEqual({
            localModel: 'u2net',
            customModelPath: OWN
        });
    });

    it('another model file of the folder is chosen as a custom model', () => {
        const options = localModelOptions([U2NET, MY_NET], null, 'Custom');

        expect(options[1]).toEqual({
            value: MY_NET.localPath,
            label: 'my-net',
            choice: { localModel: 'custom', customModelPath: MY_NET.localPath }
        });
    });

    it('the chosen custom file in the folder is listed once under its file name', () => {
        const options = localModelOptions([MY_NET], 'c:\\MODELS\\my-net.onnx', 'Custom');

        expect(options.map(({ label }) => label)).toEqual(['my-net']);
        expect(
            findLocalModel(options, {
                localModel: 'custom',
                customModelPath: 'c:\\MODELS\\my-net.onnx'
            })
        ).toBe(options[0]);
    });

    it('a downloaded id outside the catalog without a file is not offered', () => {
        expect(localModelOptions([{ id: 'my-net', name: 'my-net' }], null, 'Custom')).toEqual([]);
    });

    it('an unavailable saved model is replaced by the first available one', () => {
        const options = localModelOptions([U2NET], OWN, 'Custom');

        expect(pickLocalModel(options, { localModel: 'custom', customModelPath: OWN })?.value).toBe(
            OWN
        );
        expect(
            pickLocalModel(options, { localModel: 'rmbg-1.4', customModelPath: null })?.value
        ).toBe('u2net');
        expect(pickLocalModel([], { localModel: 'rmbg-1.4', customModelPath: null })).toBeNull();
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
