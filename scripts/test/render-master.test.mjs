// Distributed rendering without a browser: the master with simulated clients, and with the real render client
// (src/scripts/distributed/, notes/distributed.md "Errors").
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { RenderClient } from '../../src/scripts/distributed/client.js';
import { RenderMaster } from '../../src/scripts/distributed/master.js';

const JOB = { fullW: 256, fullH: 256, samples: 1, bucketSize: 64 };   // 16 buckets
const FILE = { path: 'model.stp', file: { size: 1, lastModified: 1 } };
const settle = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, what) {
    for (const end = Date.now() + 3000; !condition(); await settle(1)) if (Date.now() > end) assert.fail(`Timeout: ${what}`);
}

// (failures are reported on the console – expected here)
const { warn, error } = console;
const masters = [];
beforeEach(() => { console.warn = console.error = () => {}; });
afterEach(() => { console.warn = warn; console.error = error; for (const m of masters.splice(0)) m.dispose(); });

/**
 * @param {Record<string, (msg: object) => 'ok'|'fail'|'silent'|'noScene'>} clients what a client does with a bucket
 */
function rig(clients = {}, { local, captureScene = async () => ({ state: 'S', files: [FILE] }), openScene = () => true } = {}) {
    const r = { sent: [], errors: [], done: 0, finished: [], held: {} };
    const jobs = r.jobs = Object.fromEntries(Object.keys(clients).map(id => [id, 0]));
    const transport = r.transport = {
        close() {},
        send(msg) {
            r.sent.push(msg);
            const act = clients[msg.to];
            if (!act) return;
            const reply = m => transport.onmessage({ from: msg.to, to: msg.from, message: 'failed', ...m });
            if (msg.type === 'scene') queueMicrotask(() => {
                const opened = openScene(msg);
                if (opened) r.held[msg.to] = msg.sceneId;
                reply({ type: opened ? 'scene-ready' : 'scene-error', sceneId: msg.sceneId });
            });
            if (msg.type === 'job') {
                jobs[msg.to]++;
                const result = act(msg), about = { jobId: msg.jobId, bucketId: msg.bucket.id };
                if (result === 'ok') setTimeout(reply, 0, { type: 'result', ...about, data: new Float32Array(4) });
                else if (result !== 'silent') setTimeout(reply, 0, { type: 'job-error', ...about, noScene: result === 'noScene' });
            }
        },
    };
    r.master = new RenderMaster(transport, {
        captureScene, local: { name: 'own', renderRegion: local ?? (async () => new Float32Array(4)) }, onChange() {},
        onBucket: (bucket, data, final) => { if (final) r.finished.push(bucket.id); }, onDone: () => { r.done++; }, onError: err => r.errors.push(err),
    });
    masters.push(r.master);
    r.master.renderLocal = !!local;
    r.hello = id => transport.onmessage({ type: 'hello', from: id, name: id, gpu: '', master: null, sceneFrom: r.master.id, sceneId: r.held[id] ?? null });
    r.scenes = () => r.sent.filter(m => m.type === 'scene');
    r.ended = () => until(() => r.done || r.errors.length, 'the job ends');
    Object.keys(clients).forEach(r.hello);
    return r;
}

test('every bucket is rendered once', async () => {
    const r = rig({ a: () => 'ok', b: () => 'ok' });
    r.master.start(JOB);
    await r.ended();
    assert.deepEqual([...r.finished].sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i));
});

test('a failing client: the healthy one renders everything', async () => {
    const r = rig({ bad: () => 'fail', good: () => 'ok' });
    r.master.start(JOB);
    await r.ended();
    assert.equal(r.errors.length, 0);
    assert.equal(r.finished.length, 16);
    assert.ok(r.jobs.bad <= 3, `${r.jobs.bad} buckets for the failing client`);
});

test('a lone failing client ends the job with its error', async () => {
    const r = rig({ bad: () => 'fail' });
    r.master.start(JOB);
    await r.ended();
    assert.equal(r.errors[0].worker, 'bad');
    assert.equal(r.master.running, false);
    assert.ok(r.jobs.bad <= 3);
});

test('a single failure of a lone client is made up for', async () => {
    let failed = false;
    const r = rig({ a: () => (failed ? 'ok' : (failed = true, 'fail')) });
    r.master.start(JOB);
    await r.ended();
    assert.equal(r.done, 1);
});

test('a bucket nobody can render ends the job', async () => {
    const act = msg => (msg.bucket.id === 5 ? 'fail' : 'ok');
    const r = rig({ a: act, b: act });
    r.master.start(JOB);
    await r.ended();
    assert.equal(r.done, 0);
    assert.equal(r.errors.length, 1);
});

test('a silent client does not hold up a job others fail', async () => {
    const r = rig({ silent: () => 'silent', bad: () => 'fail' });
    r.master.start({ ...JOB, fullW: 64, fullH: 128 });
    await until(() => r.jobs.bad >= 2, 'the failing client tries');
    await settle();
    assert.equal(r.master.running, true);
    for (const p of r.master.job.pending.values()) p.since -= 1e6;   // held for a long time
    r.master._watch();
    await r.ended();
    assert.equal(r.errors.length, 1);
});

test('a client gone without an error: the job waits', async () => {
    const r = rig({ a: () => 'silent' });
    r.master.start(JOB);
    await settle();
    r.master.drop('a');
    assert.equal(r.master.running, true);
    assert.equal(r.errors.length, 0);
});

test('a client that lost the scene gets it again with its next heartbeat', async () => {
    let lost = false;
    const r = rig({ a: () => (lost ? 'ok' : (lost = true, r.held.a = null, 'noScene')) });
    r.master.start(JOB);
    await until(() => lost, 'the first bucket');
    await settle();
    assert.equal(r.jobs.a, 1);
    r.hello('a');
    await r.ended();
    assert.equal(r.done, 1);
    assert.equal(r.scenes().length, 2);
});

test('a scene the client cannot open is sent twice at most', async () => {
    const r = rig({ a: () => 'ok' }, { openScene: () => false });
    r.master.start(JOB);
    for (let i = 0; i < 10; i++) { await settle(1); r.hello('a'); }
    await r.ended();
    assert.equal(r.scenes().length, 2);
    assert.equal(r.errors.length, 1);
});

test('a scene that cannot be captured ends the job', async () => {
    const r = rig({ a: () => 'ok' }, { captureScene: async () => { throw new Error('no files'); } });
    r.master.start(JOB);
    for (let i = 0; i < 3; i++) { await settle(1); r.hello('a'); }
    await r.ended();
    assert.equal(r.errors[0].message, 'no files');
});

test('own computer alone: a failure ends the job, the next one works', async () => {
    const r = rig({}, { local: async () => { throw new Error('GPU'); } });
    r.master.start({ ...JOB, localOnly: true });
    await r.ended();
    assert.equal(r.errors[0].message, 'GPU');
    assert.equal(r.master.running, false);
    r.master.hooks.local.renderRegion = async () => new Float32Array(4);
    r.master.start({ ...JOB, localOnly: true });
    await until(() => r.done, 'the second job');
});

test('own computer fails: the clients carry on', async () => {
    const r = rig({ a: () => 'ok' }, { local: async () => { throw new Error('GPU'); } });
    r.master.start(JOB);
    await r.ended();
    assert.equal(r.errors.length, 0);
    assert.equal(r.finished.length, 16);
});

test('a job started while the cancelled one is still ending', async () => {
    let first = true;
    const local = (region, samples, { signal }) => (first ? (first = false, new Promise((_, reject) => signal.addEventListener('abort',
        () => setTimeout(reject, 10, new DOMException('Aborted', 'AbortError'))))) : Promise.resolve(new Float32Array(4)));
    const r = rig({}, { local });
    r.master.start({ ...JOB, localOnly: true });
    r.master.cancel();
    r.master.start({ ...JOB, localOnly: true });
    await r.ended();
    assert.equal(r.done, 1);
});

for (const order of ['before', 'after', 'as an error after']) {
    test(`the cancelled job's scene comes ${order} the new one: only the new one is sent`, async () => {
        const waiting = [];
        const r = rig({ a: () => 'ok' }, { captureScene: () => new Promise((resolve, reject) => waiting.push({ resolve, reject })) });
        r.master.start(JOB);
        r.master.cancel();
        r.master.start(JOB);
        const { sceneId } = r.master.job;
        const old = () => (order === 'as an error after' ? waiting[0].reject(new Error('late')) : waiting[0].resolve({ state: 'old', files: [FILE] }));
        if (order === 'before') { old(); await settle(); }
        waiting[1].resolve({ state: 'new', files: [FILE] });
        if (order !== 'before') old();
        await r.ended();
        assert.equal(r.errors.length, 0);
        assert.deepEqual(r.scenes().map(m => [m.state, m.sceneId, m.files.length]), [['new', sceneId, 1]]);
    });
}

test('files count as held only once they were sent', async () => {
    const waiting = [];
    const r = rig({ a: () => 'ok' }, { captureScene: () => new Promise(resolve => waiting.push(resolve)) });
    const scene = { state: 'S', files: [FILE] };
    r.master.start(JOB);
    r.master.cancel();
    waiting[0](scene);
    await settle();
    r.master.start(JOB);
    waiting[1](scene);
    await until(() => r.done === 1, 'the first picture');
    r.master.start(JOB);
    waiting[2](scene);
    await until(() => r.done === 2, 'the second picture');
    assert.deepEqual(r.scenes().map(m => m.files.length), [1, 0]);
});

for (const type of ['scene-ready', 'scene-error']) {
    test(`a late ${type} to the cancelled job's scene changes nothing`, async () => {
        const r = rig();
        r.transport.onmessage({ type: 'hello', from: 'c', name: 'c', master: null });
        const client = r.master.clients.get('c');
        const say = (what, sceneId) => r.transport.onmessage({ type: what, from: 'c', to: r.master.id, sceneId, message: 'late' });
        const state = () => structuredClone({ scene: client.sceneId, files: client.files, sending: client.sending, transfer: client.transfer, error: client.error });
        r.master.start(JOB);
        await settle();
        const old = r.master.job.sceneId;
        r.master.start(JOB);
        await settle();
        const onItsWay = state();
        say(type, old);
        assert.deepEqual(state(), onItsWay);
        say('scene-ready', r.master.job.sceneId);
        assert.equal(client.sceneId, r.master.job.sceneId);
        const there = state();
        say(type, old);
        assert.deepEqual(state(), there);
    });
}

test('the second pass keeps the scene', async () => {
    const r = rig({ a: () => 'ok' });
    r.master.start(JOB);
    await until(() => r.done === 1, 'the first pass');
    r.master.start({ ...JOB, keepScene: true });
    await until(() => r.done === 2, 'the second pass');
    assert.equal(r.scenes().length, 1);
});

test('master and render client together', async () => {
    const ends = {}, status = [];
    const link = (me, other) => (ends[me] = { close() {}, send: msg => queueMicrotask(() => ends[other]?.onmessage?.(structuredClone(msg))) });
    const finished = [];
    let done = false;
    const master = new RenderMaster(link('master', 'client'), { captureScene: async () => ({ state: { view: 1 }, files: [] }), local: { name: 'own' },
        onChange() {}, onBucket: (b, data, final) => { if (final) finished.push(data[0]); }, onDone: () => { done = true; }, onError: err => assert.fail(err) });
    masters.push(master);
    master.renderLocal = false;
    const client = new RenderClient(link('client', 'master'), { id: 'c', name: 'client', renderer: null, loadScene: async state => assert.deepEqual(state, { view: 1 }),
        renderRegion: async region => new Float32Array([region.x + region.y * 1000]), onStatus: s => status.push(s.state) });
    try {
        await until(() => master.clients.size, 'the client greets');
        master.start(JOB);
        await until(() => done, 'the picture');
        assert.equal(new Set(finished).size, 16);
        assert.ok(status.includes('rendering'));
    } finally { client.dispose(); }
});
