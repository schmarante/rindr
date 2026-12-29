// The import queue (engine/import-queue.js) without a viewer: order, replacing, declining, failures
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createImportQueue } from '../../src/scripts/engine/import-queue.js';

const step = name => ({ name, type: 'step' });
const tick = () => new Promise(resolve => setTimeout(resolve, 1));

/** @param {{ declined?: string[], broken?: string[], scene?: boolean }} o names the user declines / that cannot be read */
function rig({ declined = [], broken = [], scene = false } = {}) {
    const r = { log: [], model: null, root: null, extras: [], loaded: 0, errors: 0, aborted: 0, running: 0 };
    const work = async () => { assert.equal(++r.running, 1, 'one load at a time'); await tick(); r.running--; };
    const read = async name => {
        await work();
        if (!broken.includes(name)) return true;
        r.errors++;
        return false;
    };
    r.queue = createImportQueue({
        getModel: () => r.model, setModel: m => { r.model = m; }, getRoot: () => r.root, openingScene: () => scene,
        async guarded(source, run) {
            await tick();
            if (declined.includes(source.name)) return false;
            await run(false);
            return true;
        },
        async loadModel(reload) { r.log.push(`${reload ? 'reload' : 'open'} ${r.model.name}`); if (await read(r.model.name)) r.root = { of: r.model.name }; },
        async retessellateParts() { r.log.push('parts'); await work(); },
        async loadExtra(source, options) { r.log.push(`add ${source.name}`); if (await read(source.name)) r.extras.push(source.name, ...(options.tag ? [options.tag] : [])); },
        turn: run => run(), abortImport: () => { r.aborted++; }, onStart() {}, onIdle() {}, beforeEnd: async () => {}, errors: () => r.errors, onLoaded: () => { r.loaded++; },
    });
    return r;
}

test('a main model and its additions, told once', async () => {
    const r = rig();
    r.queue.open(step('a'));
    r.queue.add(step('b'), { tag: 'placed' });
    assert.equal(r.queue.loading, true);
    await r.queue.add(step('c'));
    assert.deepEqual(r.log, ['open a', 'add b', 'add c']);
    assert.deepEqual(r.extras, ['b', 'placed', 'c']);
    assert.equal(r.loaded, 1);
    assert.equal(r.queue.loading, false);
});

test('requests during a load: once afterwards, the more comprehensive one', async () => {
    const r = rig();
    await r.queue.open(step('a'));
    r.queue.request('parts');
    r.queue.request('parts');
    r.queue.request('reload');
    await r.queue.request('parts');
    assert.deepEqual(r.log, ['open a', 'parts', 'reload a']);
});

test('re-tessellation only for CAD models', async () => {
    const r = rig();
    await r.queue.open({ name: 'mesh', type: 'mesh' });
    await r.queue.request('reload');
    assert.deepEqual(r.log, ['open mesh']);
});

test('replaced while loading: the running load is aborted, its additions are dropped', async () => {
    const r = rig();
    r.queue.open(step('a'));
    r.queue.add(step('with a'));
    const { signal } = r.queue;
    r.queue.open(step('b'));
    await r.queue.add(step('with b'));
    assert.ok(signal.aborted && r.aborted === 1);
    assert.equal(r.model.name, 'b');
    assert.deepEqual(r.extras, ['with b']);
    assert.equal(r.queue.opened, 2);
});

test('declined: what is shown stays, its additions are dropped, nothing is told', async () => {
    const r = rig({ declined: ['large'] });
    await r.queue.open(step('a'));
    let told = 0;
    r.queue.open(step('large'), { onDeclined: () => { told++; } });
    await r.queue.add(step('with large'));
    assert.equal(r.model.name, 'a');
    assert.deepEqual([told, r.extras.length, r.loaded, r.queue.declines], [1, 0, 1, 1]);
});

test('declined with nothing shown: the next file is the main model – not for a scene', async () => {
    for (const scene of [false, true]) {
        const r = rig({ declined: ['large'], scene });
        r.queue.open(step('large'));
        r.queue.add(step('b'));
        await r.queue.add(step('c'));
        assert.deepEqual(r.log, scene ? [] : ['open b', 'add c']);
    }
});

test('not readable: the model shown keeps its source, no "loaded"', async () => {
    const r = rig({ broken: ['bad'] });
    await r.queue.open(step('a'));
    await r.queue.open(step('bad'));
    assert.equal(r.model.name, 'a');
    assert.equal(r.loaded, 1);
});

test('a load that throws does not block the queue', async () => {
    const failing = createImportQueue({ getModel: () => null, setModel() {}, getRoot: () => null, openingScene: () => false, guarded: async () => { throw new Error('broken'); }, turn: run => run(),
        abortImport() {}, onStart() {}, onIdle() {}, beforeEnd: async () => {}, errors: () => 0, onLoaded() {} });
    await assert.rejects(failing.open(step('x')), /broken/);
    assert.equal(failing.loading, false);
});

test('stopped (the player ends): aborted, nothing more starts', async () => {
    const r = rig();
    r.queue.open(step('a'));
    const { done, signal } = r.queue;
    r.queue.add(step('b'));
    r.queue.stop();
    await done;
    await r.queue.open(step('c'));
    assert.ok(signal.aborted);
    assert.deepEqual(r.log.filter(l => l !== 'open a'), []);
});
