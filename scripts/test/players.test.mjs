// Embedded players (dist/player/) on a page of their own: ended (dispose) and made again without anything of them staying
// on the page, moved, several next to each other. Needs `npm run build` and Chrome or Chromium; TEST_GPU=1: on the
// graphics card, with the tests that path trace.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { findBrowser, isBuilt, launch, serve } from './browser.mjs';
import { playersPage } from './players-page.mjs';

const missing = !isBuilt() ? 'dist/ is missing – npm run build' : !findBrowser() ? 'no Chrome or Chromium found – set CHROME' : null;
if (missing && process.env.CI) throw new Error(missing);
const options = { skip: missing ?? false, timeout: 120000 };
const pathTraced = { ...options, skip: options.skip || (process.env.TEST_GPU ? false : 'path tracing needs a graphics card – TEST_GPU=1') };
const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

let server, browser;
const pages = {};
before(async () => {
    if (missing) return;
    server = await serve({}, pages);
    pages['/players.html'] = playersPage(`${server.base}player/${version}/rindr-player.js`);
    browser = await launch();
});
after(async () => { await browser?.close(); server?.close(); });

async function open(t) {
    const page = await browser.page(`${server.origin}/players.html`);
    t.after(() => page.close());
    await page.until(() => !!customElements.get('rindr-player'));
    await page.run(base => {
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        window.kit = {
            wait,
            // a player in the raster view with the sample model (fast in software too); whole: the scene with its lights and
            // baked materials, every part of the interface
            async add({ whole = false, ...attributes } = {}) {
                const el = document.createElement('rindr-player');
                for (const [k, v] of Object.entries({ ...(whole ? { scene: `${base}samplescene/samplescene.json`, features: 'all' } : { src: `${base}samplescene/samplescene.usda` }), ...attributes })) el.setAttribute(k, v);
                document.body.append(el);
                if (attributes.activate) return el;
                await el.ready;
                await el.getParts();
                await el.setMode('default');
                return el;
            },
            /** different colours in a picture of it (1: nothing drawn) */
            async colours(el) {
                const picture = await createImageBitmap(await el.render({ hq: false, width: 160, height: 100 }));
                const c = new OffscreenCanvas(picture.width, picture.height).getContext('2d');
                c.drawImage(picture, 0, 0);
                return new Set(new Uint32Array(c.getImageData(0, 0, picture.width, picture.height).data.buffer)).size;
            },
            code: promise => promise.then(() => 'done', err => err.code ?? err.message),
        };
    }, server.base);
    return page;
}

test('a player ended for good while its material previews are still being made leaves nothing behind', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        // waiting for running work has a limit (15 s): the page's clock jumps past it
        const now = performance.now.bind(performance);
        let ahead = 0;
        performance.now = () => now() + ahead;
        const round = async cut => {
            const el = await kit.add({ features: 'all' });
            for (let i = 0; i < 300 && held().megabytes < 200; i++) await kit.wait(50);   // the large studio light: previews made anew
            const running = held(), ending = el.dispose();
            await kit.wait(20);
            if (cut) ahead += 20_000;
            await ending;
            el.remove();
            // what is still being compiled ends by itself
            let ended = held();
            for (let i = 0; i < (cut ? 40 : 2); i++) { await kit.wait(250); if (held().megabytes > ended.megabytes) ended = held(); }
            return { running, ended };
        };
        return [await round(false), await round(true)];
    });
    assert.ok(r.every(x => x.running.megabytes > 200), JSON.stringify(r));
    assert.ok(r[1].ended.megabytes < r[0].ended.megabytes + 5, JSON.stringify(r));
    assert.deepEqual(page.errors, []);
});

test('players ended and made again leave nothing behind', options, async t => {
    const page = await open(t);
    const rounds = [];
    for (let i = 0; i < 3; i++) {
        rounds.push(await page.run(async whole => {
            const el = await kit.add({ whole, features: 'all' });
            (window.refs ??= []).push(new WeakRef(await el.ready));
            await kit.wait(1000);
            const running = held();
            await el.dispose();
            el.remove();
            await kit.wait(300);
            return { running, ended: held() };
        }, !!process.env.TEST_GPU));   // (in software the whole scene takes most of a minute)
    }
    const [first] = rounds, last = rounds.at(-1);
    assert.equal(last.running.listeners, first.running.listeners, JSON.stringify(rounds));
    for (const { running, ended } of rounds) {
        assert.ok(running.listeners > ended.listeners && running.timers > 0);
        assert.equal(ended.timers, 0);
        assert.equal(ended.listeners, first.ended.listeners, (await page.run(() => heldDetails().listeners)).join('\n'));
        assert.equal(ended.workers, first.ended.workers);
    }
    // (what the page keeps for the next player is there after the first one)
    // (a player ended before its large studio light arrived – slow computers – never held much: the most of all rounds)
    const most = Math.max(...rounds.map(r => r.running.megabytes));
    assert.ok(last.ended.megabytes < first.ended.megabytes + 5 && last.ended.megabytes < most / 2, JSON.stringify(rounds));
    for (let i = 0; i < 3; i++) await page.send('HeapProfiler.collectGarbage');
    const alive = await page.run(() => refs.filter(r => r.deref()).length);
    assert.ok(alive <= 1, `${alive} of ${rounds.length} ended players are still in memory`);   // (three.js keeps the lights drawn last)
    assert.deepEqual(page.errors, []);
});

test('an element taken out and put back goes on', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const el = await kit.add(), api = await el.ready;
        const box = document.body.appendChild(document.createElement('div'));
        box.append(el);
        const moved = await kit.colours(el);
        el.remove();
        await kit.wait(300);
        document.body.append(el);
        return { moved, back: await kit.colours(el), same: await el.ready === api, parts: (await el.getParts()).length };
    });
    assert.ok(r.moved > 50 && r.back > 50 && r.same && r.parts > 20, JSON.stringify(r));
});

test('the first player ended: the others go on, a new one starts', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const first = await kit.add(), second = await kit.add();
        const before = await kit.colours(second);
        await first.dispose();
        const after = await kit.colours(second);
        const third = await kit.add();
        const result = { before, after, third: await kit.colours(third), second: await kit.colours(second), empty: first.shadowRoot.childElementCount };
        await second.dispose();
        return { ...result, left: await kit.colours(third) };
    });
    for (const key of ['before', 'after', 'third', 'second', 'left']) assert.ok(r[key] > 50, JSON.stringify(r));
    assert.equal(r.empty, 0);
    assert.deepEqual(page.errors, []);
});

test('ended before its start, while loading, twice – afterwards every method rejects', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const waiting = await kit.add({ activate: 'click' });
        const ready = kit.code(waiting.ready);
        await waiting.dispose();
        const loading = document.createElement('rindr-player');
        loading.setAttribute('src', waiting.getAttribute('src'));
        document.body.append(loading);
        await loading.ready;
        await Promise.all([loading.dispose(), loading.dispose()]);
        document.body.append(loading);
        const next = await kit.add();
        return { ready: await ready, start: await kit.code(waiting.start()), load: await kit.code(loading.load('x.glb')), parts: await kit.code(loading.getParts()), next: await kit.colours(next) };
    });
    assert.deepEqual({ ...r, next: r.next > 50 }, { ready: 'disposed', start: 'disposed', load: 'disposed', parts: 'disposed', next: true });
    assert.deepEqual(page.errors, []);
});

test('a player in a frame ended: the frame is gone, calls reject', options, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const before = held().listeners, el = await kit.add({ frame: '', activate: 'auto' });
        await el.ready;
        const parts = (await el.getParts()).length, frames = el.shadowRoot.querySelectorAll('iframe').length;
        await el.dispose();
        return { parts: parts > 20, frames, left: el.shadowRoot.childElementCount, listeners: held().listeners - before, code: await kit.code(el.getParts()) };
    });
    assert.deepEqual(r, { parts: true, frames: 1, left: 0, listeners: 0, code: 'disposed' });
});

test('the player path tracing ended: the waiting one takes over', pathTraced, async t => {
    const page = await open(t);
    const r = await page.run(async () => {
        const first = await kit.add(), second = await kit.add();
        const view = async el => (await el.ready).pathTracing;
        await first.setMode('hq');
        for (let i = 0; i < 300 && !((await view(first)).getStatus().samples > 0); i++) await kit.wait(100);
        await second.setMode('hq');
        await kit.wait(200);
        const queued = !(await view(second)).owner;
        await first.dispose();
        for (let i = 0; i < 300 && !((await view(second)).getStatus().samples > 0); i++) await kit.wait(100);
        const samples = (await view(second)).getStatus().samples;
        await second.dispose();
        const third = await kit.add();
        await third.setMode('hq');
        for (let i = 0; i < 300 && !((await view(third)).getStatus().samples > 0); i++) await kit.wait(100);
        return { queued, samples, third: (await view(third)).getStatus().samples };
    });
    assert.ok(r.queued && r.samples > 0 && r.third > 0, JSON.stringify(r));
    assert.deepEqual(page.errors, []);
});
