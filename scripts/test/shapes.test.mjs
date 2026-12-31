// Base geometry of the sample scene (shapes/shape-mesh.js): closed surfaces, normals to the outside, true to the
// description at every tolerance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildShape } from '../../src/scripts/shapes/shape-mesh.js';

const scene = JSON.parse(readFileSync(new URL('../../public/samplescene/samplescene.json', import.meta.url)));
const shapes = new Map();
(function walk(nodes) { for (const n of nodes) { if (n.shape) shapes.set(n.name, n.shape); walk(n.nodes || []); } })(scene.models[0].file.shapes.nodes);

/** Edges not shared by exactly two triangles (corners at the same place are one), volume in mm³, worst angle normal – face. */
function measure({ P, N, I }) {
    const ids = new Map(), edges = new Map();
    const id = i => { const key = P.slice(i * 3, i * 3 + 3).map(x => Math.round(x * 2000)).join(); if (!ids.has(key)) ids.set(key, ids.size); return ids.get(key); };
    let volume = 0, backwards = 0;
    for (let t = 0; t < I.length; t += 3) {
        const v = [0, 1, 2].map(k => id(I[t + k])), [a, b, c] = [0, 1, 2].map(k => P.slice(I[t + k] * 3, I[t + k] * 3 + 3));
        const u = b.map((x, k) => x - a[k]), w = c.map((x, k) => x - a[k]), n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
        volume += (a[0] * n[0] + a[1] * n[1] + a[2] * n[2]) / 6;
        if (Math.hypot(...n) > 1e-5 && [0, 1, 2].some(k => n[0] * N[I[t + k] * 3] + n[1] * N[I[t + k] * 3 + 1] + n[2] * N[I[t + k] * 3 + 2] < 0)) backwards++;
        if (new Set(v).size === 3) for (let k = 0; k < 3; k++) { const e = [v[k], v[(k + 1) % 3]].sort((x, y) => x - y).join(); edges.set(e, (edges.get(e) || 0) + 1); }
    }
    return { open: [...edges.values()].filter(n => n !== 2).length, volume, backwards };
}

test('every part is closed with its normals outside, at several tolerances', () => {
    assert.equal(shapes.size, 12);
    for (const tolerance of [0.1, 0.02]) for (const [name, shape] of shapes) {
        const mesh = buildShape(shape, tolerance), r = measure(mesh);
        assert.ok(mesh.P.every(Number.isFinite) && mesh.N.every(Number.isFinite) && mesh.U.every(Number.isFinite), `${name}: numbers`);
        assert.equal(mesh.U.length / 2, mesh.P.length / 3, name);
        assert.equal(r.backwards, 0, `${name} at ${tolerance}: normals`);
        if (shape.arc) continue;   // the inner ball is one sphere in two parts, open where they meet
        assert.equal(r.open, 0, `${name} at ${tolerance}: open edges`);
        assert.equal(r.volume > 0, !shape.inside, `${name}: outside`);
    }
});

test('the two parts of the inner ball meet in the same points', () => {
    const a = buildShape(shapes.get('Inner_Ball_TEXTURE'), 0.02), b = buildShape(shapes.get('Inner_Ball_TEXTURE_2'), 0.02);
    const offset = a.P.length / 3;
    assert.equal(measure({ P: [...a.P, ...b.P], N: [...a.N, ...b.N], I: [...a.I, ...b.I.map(i => i + offset)] }).open, 0);
});

test('spheres and tolerance: the volume approaches the true one', () => {
    const shape = { type: 'spheres', list: [[1, 2, 3, 10]] }, truth = 4 / 3 * Math.PI * 1000;
    const error = tolerance => 1 - measure(buildShape(shape, tolerance)).volume / truth;
    assert.ok(error(0.1) > error(0.01) && error(0.01) < 0.004 && error(0.01) > 0);
});

// air in glass: a ray in the glass has to meet the bubble from behind, and no bubble may stick out of the ball
test('the air bubbles face inwards and lie below the surface of the ball', () => {
    const bubbles = [shapes.get('Inner_bubbles'), shapes.get('additional_bubbles_01')], ball = buildShape(shapes.get('MAIN_OBJECT'), 0.1);
    assert.ok(bubbles.every(b => b.inside));
    let closest = Infinity;
    for (const [x, y, z, r] of bubbles.flatMap(b => b.list)) for (let i = 0; i < ball.P.length; i += 3) {
        const [dx, dy, dz] = [ball.P[i] - x, ball.P[i + 1] - y, ball.P[i + 2] - z];
        if (dx * ball.N[i] + dy * ball.N[i + 1] + dz * ball.N[i + 2] > 0 && Math.abs(dx) < 8 && Math.abs(dy) < 8 && Math.abs(dz) < 8 && Math.hypot(ball.P[i] + 253.55, ball.P[i + 1] - 40.849, ball.P[i + 2] - 266.33) > 90) closest = Math.min(closest, Math.hypot(dx, dy, dz) - r);
    }
    assert.ok(closest > 0.05, `closest ${closest.toFixed(3)} mm`);
});

test('an unknown shape is an error', () => assert.throws(() => buildShape({ type: 'constructor' }, 0.1), /Unknown shape/));
