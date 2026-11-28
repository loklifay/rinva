import { describe, it, expect, vi } from 'vitest';
import { createListeners, type Unlisten } from './listeners';

function registration() {
    let resolve: (stop: Unlisten) => void = () => {};
    let reject: (error: unknown) => void = () => {};
    const promise = new Promise<Unlisten>((done, fail) => {
        resolve = done;
        reject = fail;
    });
    return { promise, resolve, reject };
}

describe('component subscriptions', () => {
    it('an unsubscribe that arrives after destruction is called immediately', async () => {
        const listeners = createListeners();
        const late = registration();
        const stop = vi.fn();

        const added = listeners.add(() => late.promise);
        listeners.dispose();
        late.resolve(stop);
        await added;

        expect(stop).toHaveBeenCalledTimes(1);
    });

    it('destruction unsubscribes the registered listeners once', async () => {
        const listeners = createListeners();
        const stop = vi.fn();
        await listeners.add(() => Promise.resolve(stop));

        listeners.dispose();
        listeners.dispose();

        expect(stop).toHaveBeenCalledTimes(1);
    });

    it('a failure of one registration, rejected or thrown immediately, does not block the others', async () => {
        const listeners = createListeners();
        const failing = registration();
        const onError = vi.fn();
        const stop = vi.fn();

        const failed = listeners.add(() => failing.promise, onError);
        failing.reject(new Error('no window'));
        await failed;
        await listeners.add(() => {
            throw new Error('no internals');
        }, onError);
        await listeners.add(() => Promise.resolve(stop));
        listeners.dispose();

        expect(onError).toHaveBeenCalledTimes(2);
        expect(stop).toHaveBeenCalledTimes(1);
    });
});
