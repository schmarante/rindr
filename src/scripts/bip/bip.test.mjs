// Run with node --test src/scripts/bip/bip.test.mjs. The local sample pair is optional.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { Box3, SphereGeometry } from 'three/webgpu';
import { isBipFile, parseBip, loadBip } from './bip-import.js';
import { readWhole } from './bip-read.js';
import { hiddenNodes } from './bip-bodies.js';
import { simplifierReady, simplifyPart } from './bip-simplify.js';

const header = '//---vendor:dal:012---\n';
const triangle = header + `
#define shader 1 lux_metal_coated {
 "metalness" 1,
 "color" 1 0 0,
 "roughness" 0.25,
}
#define material "Red" {
 id 13
 surface 1
}
#define object "Piece" {
 id 7
 geometry "triangles" {
  "vertices" [ 0 0 0, 1 0 0, 0 1 0, 1 1 0 ],
  "triangles" [ 0 1 2,
                1 3 2 ],
  "normals" [ 0 0 1 ],
  "triangles_norm" [ 0 0 0 0 0 0 ],
  "uv_tex" [ 0 0, 1 0, 0 1, 1 1, 0.5 0 ],
  "triangles_uv" [ 0 1 2 4 3 2 ],
 }
}
group "Pair" {
 object "One" {
  instance 7
  material 13
 }
 object "Two" {
  instance 7
  material 13
  transform 1 0 0 0 0 1 0 0 0 0 1 0 5 0 0 1
 }
 transform 1 0 0 0 0 1 0 0 0 0 1 0 0 2 0 1
}
`;

test('independent UV indices, instancing, shared materials and nested transforms', async () => {
    const { object } = await loadBip({ main: new Blob([triangle]) });
    const [one, two] = object.getObjectsByProperty('isMesh', true);
    assert.equal(one.geometry, two.geometry);
    assert.equal(one.material, two.material);
    assert.equal(one.material.color.getHexString(), 'ff0000');
    assert.equal(one.material.roughness, 0.25);
    assert.equal(one.material.metalness, 1);
    assert.equal(one.geometry.attributes.position.count, 5);
    assert.equal(one.geometry.attributes.uv.getX(3), 0.5);
    assert.deepEqual(two.matrixWorld.elements.slice(12, 15), [5, 2, 0]);
});

test('missing header, unknown version, truncated list and unmatched braces', () => {
    assert.equal(isBipFile(Buffer.from('not a scene')), false);
    assert.throws(() => parseBip(Buffer.from('abc')), /valid/);
    assert.throws(() => parseBip(Buffer.from(header.replace('012', '020'))), /version/);
    assert.throws(() => parseBip(Buffer.from(header + 'group "x" {\n')), /Truncated/);
    assert.throws(() => parseBip(Buffer.from(header + '"triangles" [ \x01\x02\x03J\x70\0\0\0')), /Truncated/);
});

test('a file read in parts is the same as read at once', async () => {
    const blob = new Blob([triangle]);
    for (const part of [7, 100, blob.size, blob.size + 1]) assert.deepEqual(new Uint8Array(await readWhole(blob, part)), new Uint8Array(await blob.arrayBuffer()));
});

test('bad geometry cannot reach the renderer', async () => {
    await assert.rejects(loadBip({ main: new Blob([triangle.replace('0 1 2,', '0 1 72,')]) }), /geometry/);
    const signal = AbortSignal.abort();
    await assert.rejects(loadBip({ main: new Blob([triangle]) }, { signal }), { name: 'AbortError' });
});

test('NURBS geometry through the parser: plain array (no encoding)', async () => {
    const nurbs = header + `
#define material "Mat" { id 1 surface 0 }
#define object "Patch" {
 id 10
 geometry "nurbs" {
  "uorder" 2
  "vorder" 2
  "umin" 0
  "umax" 1
  "vmin" 0
  "vmax" 1
  "uknot" [ 0 0 1 1 ]
  "vknot" [ 0 0 1 1 ]
  "Pw" [ 0 0 0 1 10 0 0 1 0 10 0 1 10 10 0 1 ]
 }
}
group "Root" {
 object "A" {
  instance 10
  material 1
 }
}
`;
    const scene = parseBip(Buffer.from(nurbs));
    const mesh = scene.meshes[0];
    assert.ok(mesh.nurbs);
    assert.ok(mesh.parts.length > 0);
    assert.ok(mesh.triangles > 0);
    const { object } = await loadBip({ main: new Blob([nurbs]) });
    const meshes = object.getObjectsByProperty('isMesh', true);
    assert.equal(meshes.length, 1);
    assert.ok(meshes[0].geometry.attributes.position.array.every(Number.isFinite));
    // Bounding box should span [0,10] in x and y
    const box = new Box3().setFromObject(object);
    assert.ok(box.max.x > 9 && box.max.y > 9);
    assert.ok(Math.abs(box.min.z) < 0.01);
});

const volumeOf = ({ positions: p, index }) => {
    let v = 0;
    for (let i = 0; i < index.length; i += 3) {
        const [a, b, c] = [0, 1, 2].map(k => p.subarray(index[i + k] * 3, index[i + k] * 3 + 3));
        v += (a[0] * (b[1] * c[2] - b[2] * c[1]) + a[1] * (b[2] * c[0] - b[0] * c[2]) + a[2] * (b[0] * c[1] - b[1] * c[0])) / 6;
    }
    return v;
};

test('NURBS body: its surfaces face outwards, whatever way round each is written', () => {
    const faces = [];
    for (let axis = 0; axis < 3; axis++) for (const side of [0, 10]) for (const turned of [(axis + side) % 2]) {
        const at = (u, v) => { const p = [0, 0, 0]; p[axis] = side; p[(axis + 1) % 3] = (turned ? v : u) * 10; p[(axis + 2) % 3] = (turned ? u : v) * 10; return [...p, 1].join(' '); };
        faces.push(` geometry "nurbs" {
  "uorder" 2
  "vorder" 2
  "umin" 0
  "umax" 1
  "vmin" 0
  "vmax" 1
  "uknot" [ 0 0 1 1 ]
  "vknot" [ 0 0 1 1 ]
  "Pw" [ ${at(0, 0)} ${at(1, 0)} ${at(0, 1)} ${at(1, 1)} ]
 }`);
    }
    const { meshes: [{ parts }] } = parseBip(Buffer.from(`${header}#define object "Cube" {\n id 1\n${faces.join('\n')}\n}\ngroup "G" {\n object "A" {\n  instance 1\n }\n}\n`));
    assert.ok(Math.abs(parts.reduce((n, p) => n + volumeOf(p), 0) - 1000) < 1e-3);
});

test('what the file hides: switched-off parts with everything below, model sets that are off', () => {
    const OFF = 0x4000, set = (flags = 0) => ({ set: true, parent: -1, fields: { flags } }), part = (parent, flags = 0) => ({ parent, fields: { instance: 1, flags } });
    const named = nodes => nodes.map((n, i) => ({ name: String(i), ...n }));
    const group = { parent: 0, fields: { flags: OFF } };
    assert.deepEqual(hiddenNodes({ nodes: named([set(), part(0), group, part(2), set(OFF), part(4)]) }), { hidden: [false, false, true, true, true, true], sets: 2, shown: ['0'] });
    // two sets on at once
    assert.deepEqual(hiddenNodes({ nodes: named([set(), part(0), set(), part(2)]) }).hidden, [false, false, false, false]);
    // all off: the first that holds something to show; a file with every part hidden is shown
    assert.deepEqual(hiddenNodes({ nodes: named([set(OFF), part(0, OFF), set(OFF), part(2), set(OFF), part(4)]) }).shown, ['2']);
    assert.deepEqual(hiddenNodes({ nodes: named([part(-1, OFF), part(-1, OFF)]) }).hidden, [false, false]);
});

test('simplified meshes keep their shape, with shared vertices and with three of its own per triangle', async () => {
    await simplifierReady();
    const ball = new SphereGeometry(10, 200, 100), soup = ball.toNonIndexed();
    const shared = { positions: ball.attributes.position.array, normals: ball.attributes.normal.array, uvs: ball.attributes.uv.array, index: new Uint32Array(ball.index.array) };
    const own = { positions: soup.attributes.position.array, normals: soup.attributes.normal.array, uvs: null, index: Uint32Array.from({ length: soup.attributes.position.count }, (_, i) => i) };
    for (const part of [shared, own]) {
        const before = volumeOf(part), less = simplifyPart(part, 0.25);
        assert.ok(less.index.length < part.index.length * 0.3, `${part.index.length / 3} → ${less.index.length / 3}`);
        assert.ok(Math.abs(volumeOf(less) / before - 1) < 0.01);
        assert.ok(less.index.every(v => v < less.positions.length / 3) && less.normals.length === less.positions.length);
        for (let i = 0; i < less.normals.length; i += 3) assert.ok(less.normals[i] * less.positions[i] + less.normals[i + 1] * less.positions[i + 1] + less.normals[i + 2] * less.positions[i + 2] > 9);
        assert.equal(simplifyPart(part, 1), part);
    }
});

const file = ext => new URL('../../../tests/test4.' + ext, import.meta.url);
const missing = ext => !existsSync(file(ext));
test('sample metadata and standalone geometry decoding', { skip: missing('bip') }, async () => {
    const data = readFileSync(file('bip'));
    const scene = parseBip(data);
    assert.equal(scene.nodes.length, 55);
    assert.equal(scene.meshes.length, 17);
    assert.equal(scene.materials.length, 30);
    assert.equal(scene.cameras.length, 2);
    assert.equal(scene.shaders.length, 50);
    assert.equal(scene.unitMm, 10);
    assert.equal(scene.meshes.reduce((sum, m) => sum + m.triangles, 0), 14589);
    assert.deepEqual(scene.shaders.find(s => s.id === 43).fields.shaders, [35, 38, 41, 42]);
    assert.ok(scene.meshes.every(m => m.parts.length > 0));
    // parts of few points, sizes as in the .fbx of the same scene (several constants give plausible numbers)
    const size = name => {
        const p = scene.meshes.find(m => m.name === name).parts[0].positions, box = new Box3().setFromArray(p);
        return box.max.sub(box.min).toArray().sort((a, b) => a - b).map(x => +x.toFixed(2));
    };
    assert.deepEqual(size('Pyramid001'), [3.97, 7.07, 9.43]);
    assert.deepEqual(size('Pyramid002'), [3.97, 7.07, 9.43]);
    assert.deepEqual(size('Cylinder001'), [25.28, 38.22, 38.81]);
    const { object } = await loadBip({ main: new Blob([data]) });
    const meshes = object.getObjectsByProperty('isMesh', true);
    assert.equal(meshes.length, 17);
    for (const mesh of meshes) {
        assert.ok(mesh.geometry.attributes.position.array.every(Number.isFinite));
        assert.ok(mesh.geometry.index.array.every(i => i < mesh.geometry.attributes.position.count));
    }
});

test('sample assembly, scene materials and progress', { skip: missing('bip') }, async () => {
    const buffer = await new Blob([readFileSync(file('bip'))]).arrayBuffer();
    const progress = [];
    const { object, scale, warnings } = await loadBip({ name: 'test4.bip' }, { buffer, onProgress: p => progress.push(p) });
    assert.ok(buffer.byteLength > 0);
    assert.equal(progress.at(-1), 1);
    assert.ok(progress.every((p, i) => p >= (progress[i - 1] ?? 0) && p <= 1));
    const meshes = object.getObjectsByProperty('isMesh', true);
    assert.equal(meshes.length, 17);
    assert.equal(object.getObjectsByProperty('isCamera', true).length, 2);
    assert.equal(meshes.reduce((n, m) => n + m.geometry.index.count / 3, 0), 14589);
    assert.equal(scale, 10);
    assert.ok(Math.abs(new Box3().setFromObject(object).min.y) < 0.001);
    assert.equal(meshes.find(m => m.name === 'Torus001').material.color.getHexString(), 'ff0000');
    assert.match(meshes.find(m => m.name === 'Cone001').material.name, /90°/);
    assert.equal(meshes.find(m => m.name === 'Sphere002').material.color.getHexString(), '931900');
    for (const mesh of meshes) {
        const { attributes, index } = mesh.geometry;
        assert.ok(attributes.position.array.every(Number.isFinite));
        assert.ok(index.array.every(i => i < attributes.position.count));
    }
});
