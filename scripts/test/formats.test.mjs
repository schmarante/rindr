// Loading, step by step, in the built app: CAD, drawings, splats, IFC, files dropped into the window, packages, GLB – with
// small files made here (sample-files.mjs). Needs `npm run build` and Chrome or Chromium, as app.test.mjs.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { findBrowser, isBuilt, launch, serve } from './browser.mjs';
import { bipPlates, boxMtl, boxObj, dxfDrawing, ifcWall, splatBall, stepCylinders } from './sample-files.mjs';

const missing = !isBuilt() ? 'dist/ is missing – npm run build' : !findBrowser() ? 'no Chrome or Chromium found – set CHROME' : null;
if (missing && process.env.CI) throw new Error(missing);
const options = { skip: missing ?? false, timeout: 90000 };
const pathTraced = { ...options, skip: options.skip || (process.env.TEST_GPU ? false : 'path tracing needs a graphics card – TEST_GPU=1') };

let server, browser;
before(async () => { if (!missing) { server = await serve(); browser = await launch(); } });
after(async () => { await browser?.close(); server?.close(); });

const FILES = {
    'pins.step': stepCylinders([{ name: 'Pin', radius: 10, height: 40, x: 0 }, { name: 'Disc', radius: 40, height: 10, x: 100 }]),
    'plate.dxf': dxfDrawing(), 'ball.ply': splatBall(), 'wall.ifc': ifcWall(), 'box.obj': boxObj(), 'box.mtl': boxMtl,
    'plates.bip': bipPlates(), 'linked.bip': bipPlates('C:/work/plates.fbx'),
};

// an empty page; kit.drop(names) drops files of the list into the window, kit.look() is what is shown
async function open(t) {
    const page = await browser.page(`${server.origin}${server.base}?debug`);
    t.after(() => page.close());
    await page.until(() => !!globalThis.__viewer?.host && !!document.querySelector('rindr-player'));
    await page.run(files => {
        const v = __viewer, wait = ms => new Promise(done => setTimeout(done, ms));
        const blob = name => new File([Uint8Array.from(atob(files[name]), c => c.charCodeAt(0))], name);
        window.kit = {
            wait,
            async drop(...names) {
                const data = new DataTransfer();
                for (const f of names) data.items.add(typeof f === 'string' ? blob(f) : f);
                const target = document.querySelector('rindr-player');
                for (const type of ['dragenter', 'dragover', 'drop']) window.dispatchEvent(new DragEvent(type, { dataTransfer: data, bubbles: true, cancelable: true, clientX: target.clientWidth / 2, clientY: target.clientHeight / 2 }));
                await kit.settled();
            },
            async settled() { for (let quiet = 0; quiet < 5;) { await wait(60); quiet = v.isLoading() ? 0 : quiet + 1; } await v.whenLoaded(); },
            // until the camera rests (in software a flight takes far longer than its time)
            async rest() { const at = () => v.camera.position.toArray().map(x => x.toFixed(2)).join(); for (let last = '', same = 0; same < 4;) { await wait(250); await new Promise(requestAnimationFrame); const now = at(); same = now === last ? same + 1 : 0; last = now; } },
            meshes() { const out = []; for (const root of [v.getRootGroup(), ...v.extraModels.map(x => x.root)]) root?.traverse(o => { if (o.isMesh) out.push(o); }); return out; },
            triangles: () => kit.meshes().map(m => (m.geometry.index?.count ?? m.geometry.getAttribute('position').count) / 3),
            size() { const box = new v.THREE.Box3(); kit.meshes().forEach(m => box.expandByObject(m)); return box.getSize(new v.THREE.Vector3()).toArray().map(x => Math.round(x)).sort((a, b) => a - b); },
            parts: async () => (await v.host.getParts()).map(p => p.path),
        };
    }, Object.fromEntries(Object.entries(FILES).map(([name, data]) => [name, Buffer.from(data).toString('base64')])));
    return page;
}

test('STEP: parts and size; finer as a whole and one part alone keep materials and places', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const v = __viewer;
        await kit.drop('pins.step');
        const parts = await kit.parts(), size = kit.size(), before = kit.triangles();
        const steel = (await v.host.getLibrary())[0].library;
        await v.host.setMaterial('**/Disc', steel);
        const material = async () => (await v.host.getParts('**/Disc')).at(-1).materials;
        const assigned = await material();
        v.settings.meshQuality = 'fine';
        await v.runLoad('reload'); await kit.settled();
        const finer = kit.triangles(), kept = await material(), where = kit.size();
        // the first part with a coarser level of its own
        const node = v.getPlan().nodes.findIndex(n => n.name === 'Pin');
        v.settings.partQuality = { [node]: 'coarse' };
        await v.runLoad('parts'); await kit.settled();
        return { parts, size, before, finer, single: kit.triangles(), assigned, kept, where, node };
    });
    assert.ok(r.parts.some(p => p.endsWith('Pin')) && r.parts.some(p => p.endsWith('Disc')), JSON.stringify(r));
    assert.deepEqual(r.size, [40, 80, 150]);
    assert.deepEqual(r.where, r.size);
    assert.ok(r.finer.every((n, i) => n > r.before[i]), JSON.stringify(r));
    assert.deepEqual(r.kept, r.assigned);
    assert.ok(r.single[0] < r.finer[0] && r.single[1] === r.finer[1], JSON.stringify(r));
    assert.deepEqual(page.errors, []);
});

test('a second model next to the first, removed again; the next main model replaces both', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const v = __viewer, out = [];
        const note = async () => out.push([v.getModel()?.name, v.extraModels.map(x => x.name), (await kit.parts()).length]);
        await kit.drop('pins.step');
        await note();
        const file = new File([await (await fetch(`${location.pathname}test-files/samplescene.usda`)).blob()], 'second.usda');
        await v.addModel({ name: 'second.usda', type: 'mesh', main: file, files: [] });
        await kit.settled();
        await note();
        v.removeExtraModels();
        await note();
        v.openModel({ name: 'third.usda', type: 'mesh', main: file, files: [] });
        await kit.settled();
        await note();
        return out;
    });
    assert.equal(r[0][0], 'pins.step');
    assert.equal(r[1][1].length, 1);
    assert.ok(r[1][2] > r[0][2] + 20, JSON.stringify(r));
    assert.deepEqual(r[2], r[0]);
    assert.equal(r[3][0], 'third.usda');
    assert.deepEqual(page.errors, []);
});

test('drawing: layers as nodes, the one switched off is hidden', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        await kit.drop('plate.dxf');
        const parts = await __viewer.host.getParts();
        await kit.rest();   // (the flight to the top view)
        return { parts: parts.map(p => [p.name, p.visible]), up: __viewer.camera.position.clone().sub(__viewer.controls.target).normalize().y };
    });
    const layer = name => r.parts.find(([n]) => n === name);
    assert.ok(layer('OUTLINE')?.[1] && layer('HOLES')?.[1] && layer('HIDDEN')?.[1] === false, JSON.stringify(r));
    assert.ok(r.up > 0.99, `seen from the top: ${r.up}`);
    assert.deepEqual(page.errors, []);
});

test('splats: alone, with a model, replaced – the tone curve comes and goes', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const v = __viewer, curve = () => v.tone.toneMapping, start = curve();
        await kit.drop('ball.ply');
        const alone = curve(), count = v.getSplats()?.count ?? v.getSplats()?.data?.count ?? null;
        const file = new File([await (await fetch(`${location.pathname}test-files/samplescene.usda`)).blob()], 'model.usda');
        await v.addModel({ name: 'model.usda', type: 'mesh', main: file, files: [] });
        await kit.settled();
        const mixed = curve();
        v.removeExtraModels();
        v.openModel({ name: 'model.usda', type: 'mesh', main: file, files: [] });
        await kit.settled();
        return { start, alone, count, mixed, end: curve(), left: !!v.getSplats() };
    });
    assert.deepEqual([r.alone, r.count], [0, 2000]);
    assert.ok(r.start !== 0 && r.mixed === r.start && r.end === r.start && !r.left, JSON.stringify(r));
});

test('IFC with an issue: the viewpoint taken from the camera brings it back there', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const v = __viewer;
        await kit.drop('wall.ifc');
        const size = kit.size(), parts = await kit.parts();
        await v.loadBcf();
        await kit.rest();
        const at = v.camera.position.toArray(), viewpoint = await v.captureBcfViewpoint(() => 'test');
        v.camera.position.multiplyScalar(2); v.controls.update();
        const away = v.camera.position.toArray();
        v.applyBcfViewpoint(viewpoint, { viewpoints: [viewpoint] });
        await kit.rest();
        return { size, parts, at, away, back: v.camera.position.toArray(), type: viewpoint.camera?.type };
    });
    assert.deepEqual(r.size, [200, 1000, 2000]);
    assert.ok(r.parts.some(p => p.includes('Wall A')), JSON.stringify(r.parts));
    const off = Math.hypot(...r.at.map((x, i) => x - r.back[i])), far = Math.hypot(...r.at.map((x, i) => x - r.away[i]));
    assert.ok(off < far / 100, `off by ${off} mm of ${far}`);
    assert.deepEqual(page.errors, []);
});

test('a missing texture is named; dropped later it is linked', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const v = __viewer;
        await kit.drop('box.obj', 'box.mtl');
        const missing = [...v.getModel().missingTextures];
        const canvas = new OffscreenCanvas(8, 8); canvas.getContext('2d').fillRect(0, 0, 4, 8);
        await kit.drop(new File([await canvas.convertToBlob()], 'paint.png'));
        for (let i = 0; i < 50 && !kit.meshes()[0].material.map; i++) await kit.wait(100);
        return { missing, linked: !!kit.meshes()[0].material.map, size: kit.size() };
    });
    assert.ok(r.missing.length === 1 && r.missing[0].endsWith('paint.png'), JSON.stringify(r));
    assert.ok(r.linked);
    assert.deepEqual(page.errors, []);
});

test('.bip: parts, size and colour; the .fbx it names is asked for and belongs to it', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const v = __viewer;
        await kit.drop('plates.bip');
        const whole = { parts: await kit.parts(), size: kit.size(), colours: kit.meshes().map(m => m.material.color.getHexString()), triangles: kit.triangles() };
        const views = await v.host.getViews();
        v.removeExtraModels();
        await kit.drop('linked.bip');
        return { whole, views, models: v.extraModels.length, asked: document.querySelector('rindr-player').shadowRoot.textContent.includes('plates.fbx') };
    });
    assert.ok(['Left', 'Right'].every(n => r.whole.parts.some(p => p.includes(n))), JSON.stringify(r));
    assert.deepEqual(r.whole.size, [0, 1000, 6000]);
    assert.deepEqual(r.whole.colours, ['ff0000', 'ff0000']);
    assert.ok(r.views.includes('Front'), JSON.stringify(r));
    assert.ok(r.asked && r.models === 0, JSON.stringify(r));
    assert.deepEqual(page.errors, []);
});

test('package and GLB: written, opened again, the same', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const v = __viewer;
        await kit.drop('pins.step');
        await v.host.setMaterial('**/Disc', (await v.host.getLibrary())[0].library);
        const look = async () => (await v.host.getParts()).map(p => [p.path, p.materials.length]), before = await look(), size = kit.size();
        const pack = await v.host.getPackage(), { file } = await v.host.exportGlb();
        v.openModel({ name: file.name, type: 'mesh', main: file, files: [] });
        await kit.settled();
        const glb = { size: kit.size(), meshes: kit.meshes().length };
        await v.host.load({ package: pack });
        return { before, after: await look(), size, again: kit.size(), glb, name: v.getModel().name };
    });
    assert.deepEqual(r.after, r.before);
    assert.deepEqual(r.again, r.size);
    assert.deepEqual(r.glb.size, r.size);
    assert.ok(r.glb.meshes >= 2 && r.name === 'pins.step', JSON.stringify(r));
    assert.deepEqual(page.errors, []);
});

test('own library: built from the scene, opened as a package', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const v = __viewer;
        await v.host.load(`${location.origin}${location.pathname}test-files/samplescene.usda`);
        const names = (await v.host.getMaterials()).map(m => m.name), before = (await v.host.getLibrary()).length;
        const bytes = await v.buildSceneLibrary('Test library');
        await v.openLibraryFiles([{ path: 'test.rindr-lib.zip', file: new File([bytes], 'test.rindr-lib.zip') }]);
        return { names, own: (await v.host.getLibrary()).slice(before).map(m => m.name) };
    });
    assert.ok(r.own.length > 0 && r.own.every(name => r.names.includes(name)), JSON.stringify(r));
    assert.deepEqual(page.errors, []);
});

test('views: a saved one, a direction, an object – the camera arrives', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const v = __viewer, d = () => v.camera.position.clone().sub(v.controls.target).normalize().toArray();
        await kit.drop('pins.step');
        await v.host.setView({ position: [500, 0, 0], target: [0, 0, 0] });
        await kit.rest();
        const side = v.camera.position.toArray();
        v.flyToDirection(new v.THREE.Vector3(0, 0, 1));
        await kit.rest();
        const front = d();
        await v.host.frame('**/Pin');
        await kit.rest();
        return { side, front, distance: v.camera.position.distanceTo(v.controls.target) };
    });
    assert.ok(Math.abs(r.side[0] - 500) < 1, JSON.stringify(r));
    assert.ok(r.front[2] > 0.99, JSON.stringify(r));
    assert.ok(r.distance > 20 && r.distance < 2000, JSON.stringify(r));
    assert.deepEqual(page.errors, []);
});

test('pictures: transparent, larger than the view, light passes', pathTraced, async t => {
    const page = await open(t);
    await page.send('Page.bringToFront');
    const r = await page.run(async () => {
        const v = __viewer, view = v.canvas.width;
        await kit.drop('pins.step');
        const pixels = async blob => { const image = await createImageBitmap(blob), c = new OffscreenCanvas(image.width, image.height), g = c.getContext('2d'); g.drawImage(image, 0, 0); return { size: [image.width, image.height], corner: g.getImageData(1, 1, 1, 1).data[3], middle: g.getImageData(image.width >> 1, image.height >> 1, 1, 1).data[3] }; };
        const plain = await pixels(await v.host.render({ width: 800, height: 600, samples: 4 }));
        const cut = await pixels(await v.host.render({ width: 800, height: 600, samples: 4, transparent: true }));
        const passes = await v.renderLightPasses({ width: 320, height: 240 }, 4, false, 'exr');
        const file = passes?.file ?? passes;
        await v.host.setMode('default');   // (the canvas keeps the picture's size until the view changes)
        await kit.wait(500);
        return { plain, cut, passes: file?.size ?? Object.keys(passes ?? {}), view, after: v.canvas.width };
    });
    assert.deepEqual([r.plain.size, r.plain.corner], [[800, 600], 255]);
    assert.deepEqual([r.cut.size, r.cut.corner], [[800, 600], 0]);
    assert.ok(r.passes > 10000, JSON.stringify(r));
    assert.equal(r.after, r.view);
    assert.deepEqual(page.errors, []);
});
