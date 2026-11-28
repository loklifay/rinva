import { describe, it, expect } from 'vitest';
import { GpuMemory, GpuMemoryError } from './gpuMemory';

/** Accounting whose entries record themselves in `evicted` when evicted. */
function tracked(limit: number) {
    const memory = new GpuMemory<string>(limit);
    const evicted: string[] = [];
    const evict = (key: string) => () => evicted.push(key);
    return { memory, evicted, evict };
}

describe('video memory accounting', () => {
    it('counts the bytes of created and released entries', () => {
        const { memory } = tracked(100);
        memory.allocate('a', 40);
        memory.allocate('b', 30);
        expect(memory.used).toBe(70);
        memory.free('a');
        expect(memory.used).toBe(30);
        memory.free('a');
        expect(memory.used).toBe(30);
    });

    it('evicts a long-unused layer texture before a recent one', () => {
        const { memory, evicted, evict } = tracked(100);
        memory.beginFrame();
        memory.allocate('below', 40);
        memory.use('below', evict('below'));
        memory.beginFrame();
        memory.allocate('above', 40);
        memory.use('above', evict('above'));
        memory.beginFrame();
        memory.use('above', evict('above'));
        memory.allocate('new', 40);
        expect(evicted).toEqual(['below']);
        expect(memory.has('below')).toBe(false);
        expect(memory.used).toBe(80);
    });

    it('does not evict what the current frame needs, or what is in use', () => {
        const { memory, evicted, evict } = tracked(100);
        memory.beginFrame();
        memory.allocate('checkpoint', 40);
        memory.allocate('layer', 40);
        memory.use('layer', evict('layer'));
        expect(() => memory.allocate('surface', 40)).toThrow(GpuMemoryError);
        expect(evicted).toEqual([]);
        expect(memory.used).toBe(80);
    });

    it('evicts a free pool surface even in the frame where it was released', () => {
        const { memory, evicted, evict } = tracked(100);
        memory.beginFrame();
        memory.allocate('surface', 60);
        memory.idle('surface', evict('surface'));
        memory.allocate('float', 60);
        expect(evicted).toEqual(['surface']);
        expect(memory.used).toBe(60);
    });

    it('a surface taken from the pool is in use again', () => {
        const { memory, evicted, evict } = tracked(100);
        memory.allocate('surface', 60);
        memory.idle('surface', evict('surface'));
        memory.hold('surface');
        expect(() => memory.allocate('float', 60)).toThrow(GpuMemoryError);
        expect(evicted).toEqual([]);
    });

    it('evicts nothing when there is no room even after eviction', () => {
        const { memory, evicted, evict } = tracked(100);
        memory.beginFrame();
        memory.allocate('old', 30);
        memory.use('old', evict('old'));
        memory.beginFrame();
        memory.allocate('busy', 50);
        expect(() => memory.allocate('huge', 60)).toThrow(GpuMemoryError);
        expect(evicted).toEqual([]);
        expect(memory.has('old')).toBe(true);
        expect(memory.used).toBe(80);
    });
});
