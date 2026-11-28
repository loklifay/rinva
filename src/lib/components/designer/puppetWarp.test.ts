import { describe, it, expect } from 'vitest';
import { PuppetMesh, occupiedCells } from './puppetWarp';
import { restNode } from './meshWarp';

/** A 100 × 20 strip of 10-pixel cells. */
function bar(): PuppetMesh {
    return new PuppetMesh(10, 2, 100, 20, new Uint8Array(20).fill(1));
}

function edgeLengths(mesh: PuppetMesh): number[] {
    const { columns, rows, nodes } = mesh.grid;
    const stride = columns + 1;
    const lengths: number[] = [];
    for (let row = 0; row <= rows; row++) {
        for (let column = 0; column < columns; column++) {
            const from = row * stride + column;
            lengths.push(
                Math.hypot(
                    nodes[(from + 1) * 2] - nodes[from * 2],
                    nodes[(from + 1) * 2 + 1] - nodes[from * 2 + 1]
                )
            );
        }
    }
    return lengths;
}

function drag(mesh: PuppetMesh, pin: number, x: number, y: number): void {
    mesh.pins[pin].target = { x, y };
    mesh.solve(200);
}

describe('puppet mesh', () => {
    it('a single pin moves the whole shape without distorting it', () => {
        const mesh = bar();
        const pin = mesh.addPin({ x: 50, y: 10 });
        if (pin === null) throw new Error('the pin was not placed');

        drag(mesh, pin, 80, 40);

        for (let node = 0; node < mesh.grid.nodes.length / 2; node++) {
            const rest = restNode(mesh.grid, node);
            expect(mesh.grid.nodes[node * 2] - rest.x).toBeCloseTo(30, 2);
            expect(mesh.grid.nodes[node * 2 + 1] - rest.y).toBeCloseTo(30, 2);
        }
    });

    it('rotating by the far end bends the strip rigidly and both pins stay in place', () => {
        const mesh = bar();
        const fixed = mesh.addPin({ x: 5, y: 10 });
        const free = mesh.addPin({ x: 95, y: 10 });
        if (fixed === null || free === null) throw new Error('the pin was not placed');

        drag(mesh, free, 5, 100);

        const held = mesh.pinPosition(mesh.pins[fixed]);
        const pulled = mesh.pinPosition(mesh.pins[free]);
        expect(held.x).toBeCloseTo(5, 1);
        expect(held.y).toBeCloseTo(10, 1);
        expect(pulled.x).toBeCloseTo(5, 1);
        expect(pulled.y).toBeCloseTo(100, 1);
        for (const length of edgeLengths(mesh)) {
            expect(length).toBeGreaterThan(9);
            expect(length).toBeLessThan(11);
        }
    });

    it('a piece without pins separated by empty space stays in place', () => {
        const occupied = new Uint8Array(10 * 2);
        for (const column of [0, 1, 2, 7, 8, 9]) {
            occupied[column] = 1;
            occupied[10 + column] = 1;
        }
        const mesh = new PuppetMesh(10, 2, 100, 20, occupied);
        const pin = mesh.addPin({ x: 15, y: 10 });
        if (pin === null) throw new Error('the pin was not placed');

        drag(mesh, pin, 15, 60);

        const farNode = 2 * 11 + 9;
        const rest = restNode(mesh.grid, farNode);
        expect(mesh.grid.nodes[farNode * 2]).toBeCloseTo(rest.x, 9);
        expect(mesh.grid.nodes[farNode * 2 + 1]).toBeCloseTo(rest.y, 9);
        expect(mesh.addPin({ x: 50, y: 10 })).toBeNull();
    });

    it('removing the last pin returns the shape to rest', () => {
        const mesh = bar();
        const pin = mesh.addPin({ x: 50, y: 10 });
        if (pin === null) throw new Error('the pin was not placed');
        drag(mesh, pin, 70, 10);

        mesh.removePin(pin);

        expect(mesh.grid.nodes[0]).toBe(0);
        expect(mesh.grid.nodes[1]).toBe(0);
    });

    it('a cell is occupied if it has at least one opaque pixel under it', () => {
        const data = new Uint8ClampedArray(8 * 4 * 4);
        data[(3 * 8 + 6) * 4 + 3] = 1;

        expect(Array.from(occupiedCells({ data, width: 8, height: 4 }, 4, 2))).toEqual([
            0, 0, 0, 0, 0, 0, 0, 1
        ]);
    });
});
