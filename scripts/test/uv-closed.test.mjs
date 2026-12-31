// "Real scale" mapping: UVs that run around an object are fitted to whole tiles, others keep their exact scale.
import test from 'node:test';
import assert from 'node:assert/strict';
import { uvCloses, closedScale } from '../../src/scripts/uv-mapping.js';

/** open tube of n sides, its first and last column at the same place: u 0 … turn */
function tube(turn, n = 12) {
    const positions = [], uvs = [];
    for (let i = 0; i <= n; i++) for (const y of [0, 1, 2]) {
        const a = (i % n) / n * Math.PI * 2;
        positions.push(Math.cos(a), y, Math.sin(a));
        uvs.push(i / n * turn, y / 2);
    }
    return { positions: new Float32Array(positions), uvs: new Float32Array(uvs) };
}

test('UVs that run around are found', () => {
    assert.equal(uvCloses(tube(1)), true);
    assert.equal(uvCloses(tube(2)), true);
    const { positions, uvs } = tube(1);
    assert.equal(uvCloses({ positions, uvs: uvs.map((_, i) => uvs[i ^ 1]) }), true, 'along v');
});

test('other UV seams are not', () => {
    assert.equal(uvCloses(tube(0.8)), false, 'islands of an atlas');
    const { positions } = tube(1);
    assert.equal(uvCloses({ positions, uvs: new Float32Array(positions.length / 3 * 2) }), false, 'no seam at all');
});

test('whole tiles around, large tiles keep their size', () => {
    const around = (scale, tile) => closedScale(scale, tile) * 100 / tile;
    for (const [tile, tiles] of [[300, 1], [600, 1], [200, 2], [51, 7]]) assert.ok(Math.abs(around(3.42, tile) - tiles) < 1e-9, `${tile} mm`);
    assert.equal(closedScale(3.42, 1000), 3.42);
});
