// Smoothed UVs of subdivided meshes (subdivide.js, `smoothUvs`): the scale of a texture stays even across an edge between
// a large and a small face, seams and corners stay where they are, the default stays linear.
import test from 'node:test';
import assert from 'node:assert/strict';
import { catmullClark } from '../../src/scripts/subdivide.js';

// a flat strip in x with uneven columns, UV = position / 10; `cut`: a UV seam at that column
function strip(xs, cut = -1) {
    const P = [], uvs = [], faces = [], n = xs.length;
    for (let y = 0; y < 5; y++) for (const x of xs) { P.push(x, y * 10, 0); uvs.push(x / 10, y); }
    const second = uvs.length / 2;
    if (cut >= 0) for (let y = 0; y < 5; y++) uvs.push(xs[cut] / 10 + 5, y);
    const uv = (x, y, right) => (right && x === cut ? second + y : y * n + x);
    for (let y = 0; y < 4; y++) for (let x = 0; x < n - 1; x++) {
        const right = x >= cut;
        faces.push({ v: [y * n + x, y * n + x + 1, (y + 1) * n + x + 1, (y + 1) * n + x], uv: [uv(x, y, right), uv(x + 1, y, false), uv(x + 1, y + 1, false), uv(x, y + 1, right)] });
    }
    return { P, faces, uvs };
}
const XS = [0, 37, 74, 74.5, 80, 86, 92];
/** Largest error of UV against position in the middle of the strip (0 = even scale). */
function error(r) {
    let worst = 0;
    for (const f of r.faces) f.v.forEach((v, k) => { const x = r.P[v * 3], y = r.P[v * 3 + 1]; if (x > 20 && x < 88 && y > 12 && y < 28) worst = Math.max(worst, Math.abs(r.uvs[f.uv[k] * 2] - x / 10)); });
    return worst;
}

test('smoothed UVs keep an even scale, linear ones do not', () => {
    assert.ok(error(catmullClark(strip(XS), 3)) > 0.3);
    assert.ok(error(catmullClark(strip(XS), 3, { smoothUvs: 'corners' })) < 1e-9);
});

test('the shape is the same with smoothed UVs', () => {
    const a = catmullClark(strip(XS, 3), 2), b = catmullClark(strip(XS, 3), 2, { smoothUvs: 'corners' });
    assert.deepEqual(a.P, b.P);
    assert.deepEqual(a.faces.map(f => f.v), b.faces.map(f => f.v));
});

test('corners and seams stay', () => {
    const mesh = strip(XS, 3), r = catmullClark(mesh, 2, { smoothUvs: 'corners' });
    for (const t of [0, XS.length - 1]) assert.deepEqual(r.uvs.slice(t * 2, t * 2 + 2), mesh.uvs.slice(t * 2, t * 2 + 2));
    const us = r.faces.flatMap(f => f.uv.map(t => r.uvs[t * 2]));
    assert.ok(us.some(u => Math.abs(u - 7.45) < 1e-9) && us.some(u => Math.abs(u - 12.45) < 1e-9), 'both sides of the seam keep their column');
    const all = catmullClark(mesh, 2, { smoothUvs: 'seams' });
    for (let y = 0; y < 5; y++) { const t = y * XS.length + 3; assert.deepEqual(all.uvs.slice(t * 2, t * 2 + 2), mesh.uvs.slice(t * 2, t * 2 + 2)); }
});
