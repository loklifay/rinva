import { describe, it, expect } from 'vitest';
import { GpuDevice } from './gpuDevice';

/**
 * Context that only records calls: constants are their own names and `createFramebuffer`
 * returns a new object. Copying needs no shaders, so the device is created without its constructor.
 */
function recordingDevice(failOn?: string) {
    const calls: unknown[][] = [];
    const gl = new Proxy({} as Record<string, unknown>, {
        get(_target, key) {
            const name = String(key);
            if (/^[A-Z_0-9]+$/.test(name)) return name;
            return (...args: unknown[]) => {
                calls.push([name, ...args]);
                if (name === failOn) throw new Error(`${name} failed`);
                return name === 'createFramebuffer' ? { framebuffer: calls.length } : undefined;
            };
        }
    });
    const device = Object.create(GpuDevice.prototype) as GpuDevice;
    Object.assign(device, { gl });
    return { device, calls, names: () => calls.map(([name]) => name) };
}

const FROM = { from: true } as unknown as WebGLTexture;
const TO = { to: true } as unknown as WebGLTexture;
const WHOLE = { x: 0, y: 0, width: 8, height: 8 };

describe('copying textures through a temporary framebuffer', () => {
    it('unbinds and deletes the framebuffer after copying', () => {
        const { device, calls, names } = recordingDevice();

        device.copyTexture(FROM, WHOLE, TO, WHOLE, { x: 2, y: 3, width: 4, height: 1 });

        expect(names()).toEqual([
            'createFramebuffer',
            'bindFramebuffer',
            'framebufferTexture2D',
            'bindTexture',
            'copyTexSubImage2D',
            'bindFramebuffer',
            'deleteFramebuffer'
        ]);
        expect(calls.at(-2)).toEqual(['bindFramebuffer', 'FRAMEBUFFER', null]);
        expect(calls.at(-1)).toEqual(['deleteFramebuffer', { framebuffer: 1 }]);
    });

    it('releases the framebuffer even after an exception inside the copy', () => {
        const { device, names } = recordingDevice('copyTexSubImage2D');

        expect(() => device.copyTexture(FROM, WHOLE, TO, WHOLE, WHOLE)).toThrow(
            'copyTexSubImage2D failed'
        );
        expect(names().slice(-2)).toEqual(['bindFramebuffer', 'deleteFramebuffer']);
    });

    it('an empty rectangle creates nothing', () => {
        const { device, calls } = recordingDevice();

        device.copyTexture(FROM, WHOLE, TO, WHOLE, { x: 0, y: 0, width: 0, height: 4 });

        expect(calls).toEqual([]);
    });
});
