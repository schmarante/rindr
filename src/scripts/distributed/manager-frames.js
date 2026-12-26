// The render manager's whole-picture jobs (manager-protocol.js "Whole pictures"; notes/distributed.md "Render manager"):
// a queue of animation jobs. The manager page pairs free render nodes itself (pairNode – its program carries the offer,
// as for a viewer), sends them the head job's scene (the render client's `scene`) and one frame after the other
// (`frame` – the node renders, denoises and saves a whole picture, the file comes back); a node lost gives its frame
// back. When a job's frames are all there: one zip. No job left: the nodes are released.
import { createOffer, channelTransport } from './rtc.js';
import { newId } from './protocol.js';
import { zipStore } from '../zip.js';

const FRAME_TRIES = 3;   // a frame failing (or its node lost) this often fails the job
const NODE_ERRORS = 2;   // a node failing this many frames of a job is left out of it
const SCENE_ERRORS = 3;  // this many nodes unable to load the scene fail the job
const ZIP_MAX = 3.9e9;   // a zip without zip64 (zip.js): sizes and offsets in 32 bits

/**
 * @param {{ pairNode(address: string, offer: string): Promise<string>, onChange(): void, onStatus(job): void,
 *   onDone(job): void }} hooks  pairNode: the node's answer code; onStatus: a job's state/progress changed (for its
 *   viewer); onDone: a job finished (done, error, cancelled)
 */
export function createFrameRunner(hooks) {
    const me = `manager-${newId()}`;
    const jobs = [];     // waiting and running, in order
    const pool = new Map();   // farm node id → { node, transport, offer, client, sceneId, loading, frame, state }

    function add(job) {
        // job: { id, name, viewer, from, meta: { clip, frames: [time…], viewWidth, viewHeight, width, height, scale, samples, format,
        // transparent, state }, files: [{ path, file }] }
        Object.assign(job, {
            sceneId: newId(), state: 'queued', done: 0, total: job.meta.frames.length, at: job.at ?? Date.now(),
            frames: job.meta.frames.map((time, index) => ({ index, time, state: 'pending', p: 0, tries: 0, failedOn: new Set() })), results: [],
            refused: new Set(), sceneErrors: 0,   // nodes left out of this job (scene not loadable, frames failing)
        });
        jobs.push(job);
        positions();
        pump();
    }

    const head = () => jobs[0] || null;
    function positions() {
        jobs.forEach((job, i) => { job.position = i; if (job.state === 'queued') hooks.onStatus(job); });
        hooks.onChange();
    }

    // more nodes would help: the head job has frames nobody works on yet
    function wantsNodes() {
        const job = head();
        if (!job) return false;
        const open = job.frames.filter(f => f.state === 'pending').length;
        const idle = [...pool.values()].filter(n => n.frame == null).length;
        return open > idle;
    }

    // a node the head job can use (not left out of it)
    const accepts = nodeId => !head()?.refused.has(nodeId);

    // a free node for the jobs: paired from here, it says hello, gets the scene, then frames
    async function takeNode(node) {
        const entry = { node, transport: null, offer: null, client: null, sceneId: null, loading: null, frame: null, state: 'pairing', errors: 0 };
        pool.set(node.id, entry);
        hooks.onChange();
        try {
            entry.offer = await createOffer();
            const answer = await hooks.pairNode(node.address, entry.offer.code);
            const channel = await entry.offer.accept(answer);
            // released meanwhile (the jobs ended while it paired): the connection goes again
            if (pool.get(node.id) !== entry) { channel.close(); entry.offer.close(); return; }
            const transport = entry.transport = channelTransport(channel);
            entry.state = 'connected';
            transport.onmessage = msg => message(entry, msg);
            transport.onclose = () => lost(entry);
            if (!head()) release(entry);   // (the jobs ended meanwhile)
        } catch (err) {
            console.warn(`[Manager] ${node.name}: ${err?.message || err}`);
            entry.offer?.close();
            pool.delete(node.id);
            throw err;
        } finally {
            hooks.onChange();
        }
    }

    function send(entry, msg) { entry.transport?.send({ ...msg, from: me, to: entry.client }); }

    function message(entry, msg) {
        if (!msg || (msg.to && msg.to !== me)) return;
        const job = head();
        if (msg.type === 'hello') {
            if (!entry.client) { entry.client = msg.from; entry.state = 'ready'; pump(); }
            return;
        }
        if (msg.type === 'scene-ready') {
            if (msg.sceneId !== entry.loading) return;   // (an older scene's – another one is on its way)
            entry.loading = null;
            entry.sceneId = msg.sceneId;
            pump();
        } else if (msg.type === 'scene-error') {
            if (msg.sceneId !== entry.loading) return;
            console.warn(`[Manager] ${entry.node.name}: scene – ${msg.message}`);
            // it cannot load this scene: left out of the job (the others go on); several such nodes: the job fails
            if (job) {
                job.refused.add(entry.node.id);
                if (++job.sceneErrors >= SCENE_ERRORS) { release(entry); finish(job, 'error', msg.message); return; }
            }
            release(entry);
        } else if (msg.type === 'frame-progress') {
            const f = job?.id === msg.jobId && job.frames[msg.index];
            if (f) { f.p = msg.p; hooks.onChange(); }
        } else if (msg.type === 'frame-result') {
            entry.frame = null;
            const f = job?.id === msg.jobId && job.frames[msg.index];
            if (f && f.state !== 'done') {
                f.state = 'done';
                f.p = 1;
                job.results[msg.index] = msg.file;
                job.done++;
                hooks.onStatus(job);
            }
            pump();
        } else if (msg.type === 'frame-error') {
            entry.frame = null;
            const f = job?.id === msg.jobId && job.frames[msg.index];
            if (f) {
                f.state = 'pending';
                f.failedOn.add(entry.node.id);   // (another node gets it first)
                if (++f.tries >= FRAME_TRIES) { finish(job, 'error', msg.message); return; }
                // a node failing frames again and again: left out of this job
                if (++entry.errors >= NODE_ERRORS) { job.refused.add(entry.node.id); release(entry); }
            }
            pump();
        }
        hooks.onChange();
    }

    function lost(entry) {
        if (pool.get(entry.node.id) !== entry) return;
        pool.delete(entry.node.id);
        const job = head();
        const f = job && entry.frame != null ? job.frames[entry.frame] : null;
        if (f?.state === 'assigned') {
            f.state = 'pending';
            // (a frame that takes its node down again and again – e.g. too much memory – fails the job)
            if (++f.tries >= FRAME_TRIES) { entry.offer?.close(); finish(job, 'error', 'node lost'); return; }
        }
        entry.offer?.close();
        pump();
        hooks.onChange();
    }

    function release(entry) {
        pool.delete(entry.node.id);
        if (entry.client) entry.transport?.send({ type: 'release', from: me });
        entry.transport?.close();
        entry.offer?.close();
        hooks.onChange();
    }

    // the head job on the nodes: the scene where it is missing, a pending frame to every idle node
    function pump() {
        const job = head();
        if (!job) { for (const entry of [...pool.values()]) release(entry); return; }
        if (job.state === 'queued') { job.state = 'rendering'; job.started = performance.now(); hooks.onStatus(job); }
        for (const entry of pool.values()) {
            if (!entry.client || entry.frame != null) continue;
            if (entry.sceneId !== job.sceneId) {
                if (entry.loading !== job.sceneId) {
                    entry.loading = job.sceneId;
                    send(entry, { type: 'scene', sceneId: job.sceneId, state: job.meta.state, files: job.files, keep: null });
                }
                continue;
            }
            // a pending frame – one that did not fail on this node yet, else any
            const f = job.frames.find(x => x.state === 'pending' && !x.failedOn.has(entry.node.id)) ?? job.frames.find(x => x.state === 'pending');
            if (!f) continue;
            f.state = 'assigned';
            f.p = 0;
            entry.frame = f.index;
            const { clip, viewWidth, viewHeight, width, height, scale, samples, format, transparent } = job.meta;
            send(entry, { type: 'frame', jobId: job.id, sceneId: job.sceneId, index: f.index,
                frame: { time: f.time, clip, viewWidth, viewHeight, width, height, scale, samples, format, transparent } });
        }
        if (job.done >= job.total) finish(job, 'done');
        hooks.onChange();
    }

    async function finish(job, state, message = '') {
        const i = jobs.indexOf(job);
        if (i < 0) return;
        jobs.splice(i, 1);
        // frames still being rendered for it stop
        for (const entry of pool.values()) if (entry.frame != null) { send(entry, { type: 'cancel', jobId: job.id }); entry.frame = null; }
        job.state = state;
        job.message = message;
        job.ms = job.started ? performance.now() - job.started : 0;
        job.files = null;   // (the scene's bytes)
        if (state === 'done') {
            try {
                const ext = job.meta.format || 'png';
                const digits = Math.max(4, String(job.total).length);
                const size = job.results.reduce((n, b) => n + b.size, 0);
                if (size > ZIP_MAX) throw new Error(`the pictures are ${(size / 1e9).toFixed(1)} GB – more than a zip holds (4 GB)`);
                const entries = [];
                for (let n = 0; n < job.total; n++) {
                    entries.push({ name: `${job.name}_${String(n + 1).padStart(digits, '0')}.${ext}`, data: new Uint8Array(await job.results[n].arrayBuffer()) });
                    job.results[n] = null;
                }
                job.blob = new Blob([zipStore(entries)], { type: 'application/zip' });
            } catch (err) {
                console.error('[Manager] zip:', err);
                job.state = 'error';
                job.message = err?.message || String(err);
            }
            job.results = null;
        }
        hooks.onDone(job);
        positions();
        pump();
    }

    // nodes with nothing to do for the head job (all its frames given out) – for others waiting meanwhile
    function releaseIdle() {
        const job = head();
        if (job?.frames.some(f => f.state === 'pending')) return;
        for (const entry of [...pool.values()]) if (entry.client && entry.frame == null && !entry.loading) release(entry);
    }

    function cancel(id) {
        const job = jobs.find(j => j.id === id);
        if (job) finish(job, 'cancelled');
    }

    return {
        add, cancel, wantsNodes, takeNode, accepts, releaseIdle,
        has: nodeId => pool.has(nodeId),
        get jobs() { return jobs; },
        get pool() { return [...pool.values()]; },
        get since() { return head()?.at ?? Infinity; },
    };
}
