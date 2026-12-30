// Glass and metal of the raster view in the built app (src/scripts/glass-refraction.js, screen-reflections.js): a solid
// glass ball turns the picture behind it around, chrome shows the floor below it; no pass without either. Needs `npm run build` and Chrome or Chromium, as app.test.mjs.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { findBrowser, isBuilt, launch, serve } from './browser.mjs';
import { boxObj, lensMtl, lensObj } from './sample-files.mjs';

const missing = !isBuilt() ? 'dist/ is missing – npm run build' : !findBrowser() ? 'no Chrome or Chromium found – set CHROME' : null;
if (missing && process.env.CI) throw new Error(missing);

let server, browser;
before(async () => { if (!missing) { server = await serve(); browser = await launch(); } });
after(async () => { await browser?.close(); server?.close(); });

test('glass: a ball works as a lens, also when switched on after its shader was built; nothing drawn without glass', { skip: missing ?? false, timeout: 90000 }, async t => {
    const page = await browser.page(`${server.origin}${server.base}?debug`);
    t.after(() => page.close());
    await page.until(() => !!globalThis.__viewer?.host && !!document.querySelector('rindr-player'));
    const r = await page.run(async (obj, mtl) => {
        const v = __viewer, glass = v.glassRefraction, wait = ms => new Promise(done => setTimeout(done, ms));
        glass.enabled = false;
        v.openModel({ name: 'lens.obj', type: 'mesh', main: new File([obj], 'lens.obj'), files: [{ path: 'lens.mtl', file: new File([mtl], 'lens.mtl') }] });
        await wait(100);
        await v.whenLoaded();
        await v.host.setMode('default');
        const root = v.getRootGroup();
        v.camera.position.set(0, 0, 350).add(root.position);
        v.controls.target.copy(root.position);
        v.controls.update();
        // red minus blue, left and right of the ball's centre
        const canvas = document.createElement('canvas'), c = canvas.getContext('2d', { willReadFrequently: true });
        const look = async () => {
            for (let i = 0; i < 2; i++) await v.exportFrame();
            const frame = await v.exportFrame(), centre = root.position.clone().project(v.camera), side = root.position.clone().add({ x: 20, y: 0, z: 0 }).project(v.camera);
            canvas.width = frame.width; canvas.height = frame.height;
            c.drawImage(frame, 0, 0);
            const x = (centre.x * 0.5 + 0.5) * frame.width, y = (0.5 - centre.y * 0.5) * frame.height, dx = (side.x - centre.x) * 0.5 * frame.width;
            return [-dx, dx].map(d => { const p = c.getImageData(Math.round(x + d), Math.round(y), 1, 1).data; return p[0] - p[2]; });
        };
        // (the finer studio light arrives after the start and builds every shader anew – that would hide a shader built wrongly before)
        const start = v.scene.environment?.image.width;
        for (let i = 0; i < 100 && v.scene.environment?.image.width === start; i++) await wait(50);
        glass.enabled = true;
        await look();
        const opaque = glass.passes;
        glass.enabled = false;
        await v.host.setMaterial('**/ball', 'glass-clear');
        await wait(500);
        const simple = await look();
        glass.enabled = true;
        const lens = await look();
        return { opaque, simple, lens, passes: glass.passes };
    }, lensObj(), lensMtl);
    assert.equal(r.opaque, 0);
    assert.ok(r.simple[0] > 40 && r.simple[1] < -40, JSON.stringify(r));
    assert.ok(r.lens[0] < -40 && r.lens[1] > 40, JSON.stringify(r));
    assert.ok(r.passes > 0);
    assert.deepEqual(page.errors, []);
});

test('metal: chrome reflects the floor below it, each side its own; nothing copied without metal', { skip: missing ?? false, timeout: 90000 }, async t => {
    const page = await browser.page(`${server.origin}${server.base}?debug`);
    t.after(() => page.close());
    await page.until(() => !!globalThis.__viewer?.host && !!document.querySelector('rindr-player'));
    const r = await page.run(async (obj, mtl) => {
        const v = __viewer, metal = v.reflections, wait = ms => new Promise(done => setTimeout(done, ms));
        v.openModel({ name: 'floor.obj', type: 'mesh', main: new File([obj], 'floor.obj'), files: [{ path: 'lens.mtl', file: new File([mtl], 'lens.mtl') }] });
        await wait(100);
        await v.whenLoaded();
        await v.host.setMode('default');
        const ball = new v.THREE.Vector3().setFromMatrixPosition(v.getRootGroup().matrixWorld);
        v.camera.position.set(0, 120, 330).add(ball);
        v.controls.target.copy(ball);
        v.controls.update();
        const canvas = document.createElement('canvas'), c = canvas.getContext('2d', { willReadFrequently: true });
        // red minus blue, low on the ball's front, left and right
        const look = async () => {
            for (let i = 0; i < 3; i++) await v.exportFrame();
            const frame = await v.exportFrame();
            canvas.width = frame.width; canvas.height = frame.height;
            c.drawImage(frame, 0, 0);
            return [-15, 15].map(x => {
                const p = new v.THREE.Vector3(x, -25, Math.sqrt(50 ** 2 - 25 ** 2 - 15 ** 2)).add(ball).project(v.camera);
                const q = c.getImageData(Math.round((p.x * 0.5 + 0.5) * frame.width), Math.round((0.5 - p.y * 0.5) * frame.height), 1, 1).data;
                return q[0] - q[2];
            });
        };
        await wait(1500);   // (parts fading in are drawn without it)
        await look();
        const without = metal.passes;
        await v.host.setMaterial('**/ball', 'metal-chrome');
        metal.enabled = false;
        const plain = await look();
        metal.enabled = true;
        const reflected = await look();
        return { without, plain, reflected, passes: metal.passes };
    }, lensObj(true), lensMtl);
    assert.equal(r.without, 0);
    assert.ok(r.plain.every(x => Math.abs(x) < 20), JSON.stringify(r));
    assert.ok(r.reflected[0] > 40 && r.reflected[1] < -40, JSON.stringify(r));
    assert.ok(r.passes > 0);
    assert.deepEqual(page.errors, []);
});

test('metal: a floor outside the picture is reflected too; its picture is not drawn anew for a moving camera', { skip: missing ?? false, timeout: 90000 }, async t => {
    const page = await browser.page(`${server.origin}${server.base}?debug`);
    t.after(() => page.close());
    await page.until(() => !!globalThis.__viewer?.host && !!document.querySelector('rindr-player'));
    const r = await page.run(async (obj, mtl) => {
        const v = __viewer, probe = v.reflections.probe, wait = ms => new Promise(done => setTimeout(done, ms)), start = v.scene.environment?.image.width;
        v.openModel({ name: 'floor.obj', type: 'mesh', main: new File([obj], 'floor.obj'), files: [{ path: 'lens.mtl', file: new File([mtl], 'lens.mtl') }] });
        await wait(100);
        await v.whenLoaded();
        await v.host.setMode('default');
        const ball = new v.THREE.Vector3().setFromMatrixPosition(v.getRootGroup().matrixWorld);
        // close to the ball, looking up at its lower half: nothing of the floor in the picture
        v.camera.position.set(0, -30, 90).add(ball);
        v.controls.target.set(0, 10, 0).add(ball);
        v.controls.update();
        const canvas = document.createElement('canvas'), c = canvas.getContext('2d', { willReadFrequently: true });
        const look = async () => {
            const frame = await v.exportFrame();
            canvas.width = frame.width; canvas.height = frame.height;
            c.drawImage(frame, 0, 0);
            return [-22, 22].map(x => { const at = ball.clone().add({ x, y: -20, z: 40.2 }).project(v.camera), p = c.getImageData(Math.round((at.x * 0.5 + 0.5) * frame.width), Math.round((0.5 - at.y * 0.5) * frame.height), 1, 1).data; return p[0] - p[2]; });
        };
        for (let i = 0; i < 3; i++) await look();
        const before = probe.runs;
        await v.host.setMaterial('**/ball', 'metal-chrome');
        for (let i = 0; i < 100 && !probe.runs; i++) { await v.exportFrame(); await wait(50); }
        // (the finer studio light arrives once after the start: new light, so a new picture – not to be counted below)
        for (let i = 0; i < 100 && v.scene.environment?.image.width === start; i++) await wait(50);
        for (let i = 0; i < 3; i++) await look();
        for (let i = 0; i < 100 && probe.dirty; i++) { await v.exportFrame(); await wait(50); }
        const seen = await look(), runs = probe.runs;
        for (let i = 0; i < 5; i++) { v.camera.position.x += 0.2; v.controls.update(); await v.exportFrame(); }
        return { before, seen, more: probe.runs - runs };
    }, lensObj(true), lensMtl);
    assert.equal(r.before, 0);
    assert.ok(r.seen[0] > 30 && r.seen[1] < -30, JSON.stringify(r));
    assert.equal(r.more, 0);
    assert.deepEqual(page.errors, []);
});

test('glass on the ground: its light arrives bundled, computed once until something changes; nothing without glass', { skip: missing ?? false, timeout: 90000 }, async t => {
    const page = await browser.page(`${server.origin}${server.base}?debug`);
    t.after(() => page.close());
    await page.until(() => !!globalThis.__viewer?.host && !!document.querySelector('rindr-player'));
    const r = await page.run(async (obj, mtl) => {
        const v = __viewer, spots = v.groundCaustics, wait = ms => new Promise(done => setTimeout(done, ms));
        v.openModel({ name: 'lens.obj', type: 'mesh', main: new File([obj], 'lens.obj'), files: [{ path: 'lens.mtl', file: new File([mtl], 'lens.mtl') }] });
        await wait(100);
        await v.whenLoaded();
        await v.host.setMode('default');
        Object.assign(v.environment, { on: true, background: true, ground: true });
        v.environment.apply();
        for (let i = 0; i < 5; i++) await v.exportFrame();
        const before = spots.runs;
        await v.host.setMaterial('**/ball', 'glass-clear');
        for (let i = 0; i < 100 && !spots.runs; i++) { await v.exportFrame(); await wait(50); }
        await wait(500);
        await v.exportFrame();
        const map = spots.kernel.map, size = map.image.width, data = await v.renderer.backend.copyTextureToBuffer(map, 0, 0, size, size, 0);
        let min = 9, max = 0;
        for (let i = 0; i < data.length; i += 4) { const x = v.THREE.DataUtils.fromHalfFloat(data[i]); min = Math.min(min, x); max = Math.max(max, x); }
        const corner = v.THREE.DataUtils.fromHalfFloat(data[0]), runs = spots.runs;
        for (let i = 0; i < 5; i++) { v.camera.position.x += 1; v.controls.update(); await v.exportFrame(); }
        const still = spots.runs - runs;
        await v.host.setMaterial('**/ball', 'metal-chrome');
        await wait(300);
        await v.exportFrame();
        return { before, min, max, corner, still, visible: spots.visible };
    }, lensObj().split('o red')[0], lensMtl);   // (the ball alone, it touches the ground)
    assert.equal(r.before, 0);
    // (1 = the ground with nothing in the way)
    assert.ok(Math.abs(r.corner - 1) < 0.01 && r.min < 0.85 && r.min >= 0 && r.max > 1.2, JSON.stringify(r));
    assert.equal(r.still, 0);
    assert.equal(r.visible, false);
    assert.deepEqual(page.errors, []);
});

test('edge wear: glossier along the edges, the faces unchanged', { skip: missing ?? false, timeout: 90000 }, async t => {
    const page = await browser.page(`${server.origin}${server.base}?debug`);
    t.after(() => page.close());
    await page.until(() => !!globalThis.__viewer?.host && !!document.querySelector('rindr-player'));
    const r = await page.run(async obj => {
        const v = __viewer, wait = ms => new Promise(done => setTimeout(done, ms));
        v.openModel({ name: 'box.obj', type: 'mesh', main: new File([obj], 'box.obj'), files: [] });
        await wait(100);
        await v.whenLoaded();
        await v.host.setMode('default');
        const id = await v.host.setMaterial('**/box', 'metal-chrome');
        const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
        const picture = async wear => {
            await v.host.updateMaterial(id, { roughness: 0.6, edgeRadius: 12, edgeStrength: 0, edgeWear: wear });
            for (let i = 0; i < 20; i++) { await wait(50); await v.exportFrame(); }
            const frame = await v.exportFrame();
            c.canvas.width = frame.width; c.canvas.height = frame.height;
            c.drawImage(frame, 0, 0);
            return c.getImageData(0, 0, frame.width, frame.height);
        };
        const box = new v.THREE.Box3().setFromObject(v.getRootGroup()), mid = box.getCenter(new v.THREE.Vector3());
        v.camera.position.set(0, 0, 260).add(mid);
        v.controls.target.copy(mid);
        v.controls.update();
        const plain = await picture(0), worn = await picture(1);
        const difference = (x, y) => {
            const at = mid.clone().add({ x, y, z: 50 }).project(v.camera), px = Math.round((at.x * 0.5 + 0.5) * plain.width), py = Math.round((0.5 - at.y * 0.5) * plain.height);
            let sum = 0;
            for (let dy = -2; dy <= 2; dy++) for (let k = 0; k < 3; k++) { const i = ((py + dy) * plain.width + px) * 4 + k; sum += Math.abs(plain.data[i] - worn.data[i]); }
            return sum / 15;
        };
        return { faces: [difference(0, 0), difference(20, 15), difference(-20, -15)], edges: [difference(48, 0), difference(-48, 0), difference(0, 48), difference(0, -48)] };
    }, boxObj(0.1));
    assert.ok(Math.max(...r.faces) < 1, JSON.stringify(r));
    assert.ok(Math.max(...r.edges) > 3, JSON.stringify(r));
    assert.deepEqual(page.errors, []);
});

test('without WebGPU: glass and metal are shown with the environment only, without errors', { skip: missing ?? false, timeout: 90000 }, async t => {
    const page = await browser.page(`${server.origin}${server.base}?debug`, "Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined })");
    t.after(() => page.close());
    await page.until(() => !!globalThis.__viewer?.host && !!document.querySelector('rindr-player'));
    const r = await page.run(async (obj, mtl) => {
        const v = __viewer, wait = ms => new Promise(done => setTimeout(done, ms));
        v.openModel({ name: 'floor.obj', type: 'mesh', main: new File([obj], 'floor.obj'), files: [{ path: 'lens.mtl', file: new File([mtl], 'lens.mtl') }] });
        await wait(100);
        await v.whenLoaded();
        await v.host.setMode('default');
        const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true }), centre = [];
        for (const material of ['glass-clear', 'metal-chrome']) {
            await v.host.setMaterial('**/ball', material);
            await wait(500);
            for (let i = 0; i < 3; i++) await v.exportFrame();
            const frame = await v.exportFrame(), at = v.getRootGroup().position.clone().project(v.camera);
            c.canvas.width = frame.width; c.canvas.height = frame.height;
            c.drawImage(frame, 0, 0);
            centre.push([...c.getImageData(Math.round((at.x * 0.5 + 0.5) * frame.width), Math.round((0.5 - at.y * 0.5) * frame.height), 1, 1).data]);
        }
        return { webgpu: !!v.renderer.backend.isWebGPUBackend, on: [v.glassRefraction.enabled, v.reflections.enabled, v.groundCaustics.enabled], passes: v.glassRefraction.passes + v.reflections.passes + v.reflections.probe.runs + v.groundCaustics.runs, centre };
    }, lensObj(true), lensMtl);
    assert.equal(r.webgpu, false);
    assert.deepEqual(r.on, [false, false, false]);
    assert.equal(r.passes, 0);
    // (a shader that did not build leaves the ball black or missing)
    assert.ok(r.centre.every(p => p[0] + p[1] + p[2] > 60), JSON.stringify(r));
    assert.deepEqual(page.errors, []);
});
