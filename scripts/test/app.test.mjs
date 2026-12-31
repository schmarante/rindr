// The built app with the sample scene in a headless browser (browser.mjs): opening, saving and loading, materials, undo,
// importing (declined, replaced, not readable). Needs `npm run build` and Chrome or Chromium. TEST_GPU=1: on the graphics
// card, with the tests that path trace.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { findBrowser, isBuilt, launch, serve } from './browser.mjs';

// (the deployment must not skip them)
const missing = !isBuilt() ? 'dist/ is missing – npm run build' : !findBrowser() ? 'no Chrome or Chromium found – set CHROME' : null;
if (missing && process.env.CI) throw new Error(missing);
const options = { skip: missing ?? false, timeout: 120000 };
const pathTraced = { ...options, skip: options.skip || (process.env.TEST_GPU ? false : 'path tracing needs a graphics card – TEST_GPU=1') };

let server, browser;
before(async () => { if (!missing) { server = await serve(); browser = await launch(); } });
after(async () => { await browser?.close(); server?.close(); });

const PART = 'samplescene/MAIN/MAIN_MATERIAL';   // the part of the sample scene that is not locked
const ready = () => !!globalThis.__viewer?.getRootGroup?.() && !__viewer.isLoading();

// a page with the sample scene loaded, or empty; helpers in window.kit
async function open(t, { empty = false } = {}) {
    const page = await browser.page(`${server.origin}${server.base}?debug${empty ? '' : '&samplescene'}`);
    t.after(() => page.close());
    if (empty) await page.until(() => !!globalThis.__viewer?.host && !!document.querySelector('rindr-player'));
    else await page.until(ready);
    await page.run(async base => {
        if (__viewer.getRootGroup()) await __viewer.host.getParts();   // (waits until the scene is complete)
        __viewer.setViewMode('default');   // the scene opens in HQ: path tracing in software would slow everything down
        const model = await (await fetch(`${base}test-files/samplescene.usda`)).blob();
        const kit = window.kit = {
            loads: [],
            // the sample model under another name; large: pretends to be too large for this device
            file(name, large = false) {
                const file = new File([model], name);
                if (large) Object.defineProperty(file, 'size', { value: 1e12 });
                return file;
            },
            source: (name, large) => ({ name, type: 'mesh', main: kit.file(name, large), files: [] }),
            dialog() {
                const find = root => { for (const e of root.querySelectorAll('*')) { if (e.matches('[data-dialog]')) return e; const inner = e.shadowRoot && find(e.shadowRoot); if (inner) return inner; } return null; };
                return find(document);
            },
            answer(yes) { kit.dialog().querySelectorAll('button')[yes ? 0 : 1].click(); },   // load anyway | cancel
            models: async () => (await __viewer.host.getScene()).models?.map(m => m.file.name) ?? [],
        };
        document.addEventListener('rindr-load', e => kit.loads.push(e.detail.models));
    }, server.base);
    return page;
}
const asked = page => page.until(() => !!kit.dialog());
const idle = page => page.until(() => !__viewer.isLoading());

test('the sample scene opens without errors', options, async t => {
    const page = await open(t);
    const scene = await page.run(async () => ({ models: await kit.models(), parts: (await __viewer.host.getParts()).map(p => p.path), materials: (await __viewer.host.getMaterials()).length,
        missing: __viewer.host.missing?.() ?? [] }));
    assert.deepEqual(scene.models, ['samplescene.shapes']);
    assert.ok(scene.parts.includes('samplescene/Floor'));
    assert.ok(scene.parts.length > 20 && scene.materials >= 5, JSON.stringify(scene));
    assert.deepEqual(page.errors, []);
});

test('saved and opened again the scene is the same', options, async t => {
    const page = await open(t);
    const [id, before, after] = await page.run(async part => {
        const { host } = __viewer;
        const { materials } = (await host.getParts(part))[0];
        const { id } = (await host.getMaterials()).find(m => !materials.includes(m.id));
        await host.setMaterial(part, id);
        await host.setVisible('samplescene/MAIN', false);
        const describe = async () => { const s = await host.getScene(); return { models: s.models, materials: s.materials, environment: s.environment, lights: s.lights, tessellation: s.tessellation, parts: await host.getParts() }; };
        const before = await describe();
        const saved = await host.getPackage();
        // (everything different in between)
        await host.setVisible('samplescene/MAIN', true);
        await host.load({ package: saved });
        return [id, before, await describe()];
    }, PART);
    assert.deepEqual(before.parts.find(p => p.path === PART).materials, [id]);
    assert.equal(before.parts.find(p => p.path === 'samplescene/MAIN').visible, false);
    assert.deepEqual(after, before);
    assert.deepEqual(page.errors, []);
});

test('a material assigned to a part, undone and done again', options, async t => {
    const page = await open(t);
    const r = await page.run(async part => {
        const { host } = __viewer;
        const now = async (path = part) => (await host.getParts(path))[0].materials.join();
        const first = await now(), floor = await now('samplescene/Floor');
        const { id } = (await host.getMaterials()).find(m => ![first, floor].includes(m.id));
        await host.setMaterial([part, 'samplescene/Floor'], id);
        const assigned = await now();
        __viewer.history.undo();
        const undone = await now();
        __viewer.history.redo();
        return { id, first, assigned, undone, redone: await now(), locked: await now('samplescene/Floor') === floor };
    }, PART);
    assert.equal(r.assigned, r.id);
    assert.equal(r.locked, true, 'the floor is locked and keeps its material');
    assert.equal(r.undone, r.first);
    assert.equal(r.redone, r.assigned);
});

test('a large model declined: what is shown stays, its additions are dropped', options, async t => {
    const page = await open(t);
    await page.run(() => { __viewer.openModel(kit.source('large.usda', true)); __viewer.addModel(kit.source('addition.usda')); });
    await asked(page);
    assert.equal(await page.run(() => __viewer.getModel().name), 'samplescene.shapes');
    await page.run(() => kit.answer(false));
    await idle(page);
    const r = await page.run(async () => ({ models: await kit.models(), loads: kit.loads, extras: __viewer.extraModels.length, shown: !!__viewer.getRootGroup() }));
    assert.deepEqual(r, { models: ['samplescene.shapes'], loads: [], extras: 0, shown: true });
});

test('a large model accepted: it replaces the one shown', options, async t => {
    const page = await open(t);
    await page.run(() => { __viewer.openModel(kit.source('large.usda', true)); });
    await asked(page);
    await page.run(() => kit.answer(true));
    await page.until(() => kit.loads.length === 1);
    assert.deepEqual(await page.run(() => kit.models()), ['large.usda']);
});

test('a scene declined: load() tells, the scene before stays and the file is not kept', options, async t => {
    const page = await open(t);
    const load = large => page.run(async large => {
        const scene = JSON.parse(JSON.stringify(await __viewer.host.getScene()).replaceAll('samplescene.shapes', 'other.usda'));
        for (const m of scene.models) { delete m.file.shapes; m.file.size = null; }   // (a model file instead of the described geometry)
        window.result = null;
        // (as a drop does – the file keeps its pretended size)
        __viewer.host.load({ scene, files: { 'other.usda': kit.file('other.usda', large) } }).then(() => { window.result = 'loaded'; }, err => { window.result = err.code; });
    }, large);
    await load(true);
    await asked(page);
    await page.run(() => kit.answer(false));
    assert.equal(await page.until(() => window.result), 'load-cancelled');
    assert.deepEqual(await page.run(() => kit.models()), ['samplescene.shapes']);
    assert.deepEqual(await page.run(() => kit.loads), []);
    await load(false);
    assert.equal(await page.until(() => window.result), 'loaded');
    assert.deepEqual(await page.run(() => kit.models()), ['other.usda']);
});

test('a scene by its address: load() resolves once it is shown, a missing one is an error', options, async t => {
    const page = await open(t, { empty: true });
    const r = await page.run(async base => {
        const { host } = __viewer, load = url => host.load({ scene: url }).then(shown => shown, err => err.code);
        const missing = await load(`${base}samplescene/nothing.json`);
        return { missing, shown: await load(`${base}samplescene/samplescene.json`), models: await kit.models(), loads: kit.loads.length };
    }, server.base);
    assert.equal(r.missing, 'load-failed');
    assert.deepEqual(r.shown.models, ['samplescene.shapes']);
    assert.ok(r.shown.parts > 20);
    assert.deepEqual([r.models, r.loads], [['samplescene.shapes'], 1]);
});

test('the sample scene saved opens by itself – also one from when its model was a file', options, async t => {
    const page = await open(t);
    const saved = await page.run(async () => JSON.stringify(await __viewer.host.getScene()));
    const { models, model } = JSON.parse(saved);
    assert.ok(models[0].file.shapes?.nodes.length && !model.shapes, 'the geometry is in the scene, once');
    const empty = await open(t, { empty: true });
    const r = await empty.run(async saved => {
        const { host } = __viewer;
        const state = async () => { let meshes = 0; __viewer.getRootGroup().traverse(o => { if (o.isMesh) meshes++; }); return { models: await kit.models(), meshes, parts: (await host.getParts()).map(p => [p.path, p.materials.length]) }; };
        const former = JSON.parse(saved);
        former.model = former.models[0].file = { name: 'samplescene.usda', type: 'mesh', size: 2378004 };
        await host.load({ scene: former });
        const first = await state();
        await host.load({ scene: JSON.parse(saved) });
        return { first, second: await state() };
    }, saved);
    assert.deepEqual(r.first, r.second);
    assert.deepEqual(r.first.models, ['samplescene.shapes']);
    assert.ok(r.first.meshes >= 12 && r.first.parts.some(([path]) => path === 'samplescene/MAIN/MAIN_MATERIAL'), JSON.stringify(r.first));
});

test('nothing shown yet: the next file becomes the main model', options, async t => {
    const page = await open(t, { empty: true });
    await page.run(() => { __viewer.openModel(kit.source('large.usda', true)); __viewer.addModel(kit.source('second.usda')); __viewer.addModel(kit.source('third.usda')); });
    await asked(page);
    await page.run(() => kit.answer(false));
    await page.until(() => kit.loads.length > 0 && !__viewer.isLoading());
    assert.deepEqual(await page.run(() => kit.models()), ['second.usda', 'third.usda']);
});

test('a model replaced while loading takes its additions along', options, async t => {
    const page = await open(t);
    await page.run(() => {
        __viewer.openModel(kit.source('first.usda'));
        __viewer.addModel(kit.source('addition of the first.usda'));
        __viewer.openModel(kit.source('second.usda'));
        __viewer.addModel(kit.source('addition of the second.usda'));
    });
    await page.until(() => kit.loads.length > 0 && !__viewer.isLoading());
    assert.deepEqual(await page.run(() => kit.models()), ['second.usda', 'addition of the second.usda']);
});

test('a file that cannot be read: the model shown keeps its source', options, async t => {
    const page = await open(t);
    const code = await page.run(() => __viewer.host.load(`${location.origin}/nothing.obj`).then(() => 'loaded', err => err.code));
    assert.equal(code, 'load-failed');
    assert.deepEqual(await page.run(() => kit.models()), ['samplescene.shapes']);
});

test('a failed render ends with its error, the next one works', pathTraced, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const { pathTracing } = __viewer, { renderRegion } = pathTracing;
        const render = () => __viewer.renderLightPasses({ width: 160, height: 120 }, 1, false, 'exr').then(file => file.size ?? file.byteLength, err => err.message);
        const mode = __viewer.getViewMode();
        pathTracing.renderRegion = async () => { throw new Error('simulated'); };
        const failed = await render();
        const back = __viewer.getViewMode() === mode && __viewer.controls.enabled && !__viewer.getDistDisplay()?.active;
        pathTracing.renderRegion = renderRegion;
        return { failed, back, next: await render() };
    });
    assert.equal(r.failed, 'simulated');
    assert.equal(r.back, true);
    assert.ok(r.next > 1000, String(r.next));
});

test('buckets begun while the view\'s kernel still compiles are not empty', pathTraced, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const { pathTracing } = __viewer;
        // another material than the scene's: a kernel this browser has not compiled yet
        await __viewer.host.setMaterial('samplescene/MAIN/MAIN_MATERIAL', 'glass-clear');
        __viewer.setViewMode('hq');
        const compiling = () => pathTracing.getStatus().jobs?.some(j => j.key === 'kernel');
        for (let i = 0; i < 6000 && !compiling(); i++) await new Promise(resolve => setTimeout(resolve, 5));
        const met = !!compiling(), { injectImage } = pathTracing;
        let light = 0;
        pathTracing.injectImage = (data, ...rest) => { for (let i = 0; i < data.length; i += 4) light += data[i]; return injectImage.call(pathTracing, data, ...rest); };
        await __viewer.renderDistributedImage({ width: 256, height: 192 }, 2);
        delete pathTracing.injectImage;
        return { met, light };
    });
    assert.ok(r.met, 'the kernel was not compiling');
    assert.ok(r.light > 100, `light in the picture: ${r.light}`);
    assert.deepEqual(page.errors, []);
});

test('a second page as render client renders the whole picture', pathTraced, async t => {
    const client = await browser.page(`${server.origin}${server.base}?debug&render-client=second`);
    t.after(() => client.close());
    const page = await open(t);
    await page.send('Page.bringToFront');   // (a covered page gets no frames – the client works without them)
    await page.until(() => [...__viewer.getRenderMaster().clients.values()].some(c => c.name === 'second' && !c.lost));
    const r = await page.run(async () => {
        const master = __viewer.getRenderMaster();
        master.setRenderLocal(false);
        const picture = await __viewer.renderDistributedImage({ width: 256, height: 192 }, 2);
        const { job } = master, clients = [...job.perClient].map(([id, n]) => [master.clients.get(id)?.name, n]);
        const size = picture.size ?? picture.byteLength ?? (picture.width * picture.height);
        return { clients, total: job.total, done: job.done, errors: job.error?.message ?? null, size };
    });
    assert.deepEqual(r.clients, [['second', r.total]]);
    assert.ok(r.total > 1 && r.done === r.total && !r.errors && r.size > 1000, JSON.stringify(r));
    assert.deepEqual([...page.errors, ...client.errors], []);
});

test('the denoiser\'s network is fetched once and then comes from the browser', pathTraced, async t => {
    const render = async () => {
        const page = await open(t);
        const r = await page.run(async () => {
            const { pathTracing: pt } = __viewer;
            pt.setDenoise(true);
            const picture = await __viewer.exportImage(false, null, null, { width: 192, height: 128 }, 2);
            const kept = async () => (await (await caches.open('rindr-files')).keys()).map(k => k.url.split('/').pop());
            for (let i = 0; i < 50 && !(await kept()).length; i++) await new Promise(ok => setTimeout(ok, 100));
            return { picture: !!picture, failed: !!pt.denoiser._failed, network: !!pt.denoiser._unets.aux, kept: await kept(), fetched: performance.getEntriesByType('resource').filter(e => e.name.includes('.tza')).length };
        });
        assert.deepEqual(page.errors, []);
        await page.close();
        return r;
    };
    await browser.page(`${server.origin}${server.base}`).then(async page => { await page.until(() => !!globalThis.caches); await page.run(() => caches.delete('rindr-files')); await page.close(); });
    const first = await render(), second = await render();
    assert.ok(first.picture && first.network && !first.failed && second.picture && second.network && !second.failed, JSON.stringify([first, second]));
    assert.match(first.kept.join(), /^rt_hdr_alb_nrm\.[\w-]{8,}\.tza$/);
    assert.deepEqual([first.fetched, second.fetched, second.kept], [1, 0, first.kept]);
});

test('a denoiser that fails leaves the picture, and a scene change while saving only costs the helper passes', pathTraced, async t => {
    const page = await open(t);
    const result = await page.run(async () => {
        const pt = __viewer.pathTracing, size = { width: 192, height: 128 };
        pt.setDenoise(true);
        // the scene changes once the file is being written: at the second helper band
        const helperPasses = pt.helperPasses.bind(pt);
        let bands = 0;
        pt.helperPasses = async (...args) => {
            const helpers = await helperPasses(...args);
            return { ...helpers, band: (...band) => { if (++bands === 2) pt.reset(); return helpers.band(...band); } };
        };
        const changed = await __viewer.renderLightPasses(size, 2, false, 'exr');
        pt.helperPasses = helperPasses;
        const complete = await __viewer.renderLightPasses(size, 2, false, 'exr');
        const pass = pt._denoisePass;
        pt._denoisePass = async () => { throw new Error('test: no network'); };
        const noisy = await __viewer.renderLightPasses(size, 2, false, 'exr');
        const failedPasses = pt.denoiser._failed;
        const picture = await __viewer.exportImage(false, null, null, size, 2);
        const status = pt.getStatus();
        pt._denoisePass = pass;
        return { bands, changed: changed.size, complete: complete.size, noisy: noisy.size, failedPasses, picture: !!picture, phase: status.phase, error: pt.error, denoise: status.denoise };
    });
    assert.ok(result.bands >= 2 && result.changed > 1000 && result.changed < result.complete, JSON.stringify(result));
    assert.ok(result.noisy > 1000 && result.failedPasses && result.picture && result.phase === 'done' && !result.error && result.denoise === false, JSON.stringify(result));
    assert.deepEqual(page.errors, []);
});

test('windowed OIDN and split pass buckets produce a layered picture and release the helper bands', pathTraced, async t => {
    const page = await open(t);
    const result = await page.run(async () => {
        const pt = __viewer.pathTracing;
        pt.setDenoise(true);
        pt._denoisePlan = () => ({ stream: true, edge: 128 });
        const edge = pt.localBucketEdge.bind(pt);
        // Keep the requested bucket size, force smaller tiles only on the rendering side.
        const render = pt.renderRegion.bind(pt);
        let parts = 0, windows = 0;
        const part = pt._renderRegion.bind(pt);
        pt._renderRegion = (...args) => { parts++; return part(...args); };
        pt.renderRegion = async (...args) => {
            pt.localBucketEdge = () => 128;
            try { return await render(...args); } finally { pt.localBucketEdge = edge; }
        };
        const pass = pt._denoisePass.bind(pt);
        pt._denoisePass = async (...args) => {
            const out = await pass(...args);
            if (out.texture) windows++;
            return out;
        };
        const file = await __viewer.renderLightPasses({ width: 387, height: 259 }, 2, false, 'psd');
        const mix = pt.lightMix;
        const image = await mix.read('sum');
        return { parts, windows, size: file.size, lit: image.some((v, i) => i % 4 !== 3 && v > 0),
            released: pt._helpers._size.x === 0, live: pt.diagnostics().memory.live };
    });
    assert.ok(result.windows && result.parts > 1 && result.size > 1000 && result.lit && result.released && result.live > 0, JSON.stringify(result));
    assert.deepEqual(page.errors, []);
});
