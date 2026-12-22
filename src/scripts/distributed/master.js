// Master of distributed rendering (notes/distributed.md): the user's browser. Knows the render clients from their
// heartbeat, sends them the scene, hands out buckets one at a time from a queue (fast clients simply take more –
// no imbalance from expensive regions such as glass), collects the results, puts a lost client's bucket back
// into the queue. The own computer can render along as a worker of its own (in process, no transport).
//
// Buckets: square tiles of the full image, ordered from the centre outwards (the subject shows first).
import { HEARTBEAT_MS, LOST_MS, newId } from './protocol.js';

/** a scene file's identity between master and client: path, size, last change */
export const fileKey = f => `${f.path}|${f.file?.size ?? ''}|${f.file?.lastModified ?? ''}`;

// client colours (labels of the buckets) – the own computer takes the first
export const CLIENT_COLORS = ['#38bdf8', '#f59e0b', '#a3e635', '#f472b6', '#c084fc', '#2dd4bf', '#fb7185', '#facc15'];
export const LOCAL_ID = 'local';
// a client's bucket at the end of a job is taken over after max(this, 4 × the job's time per bucket) – longer than a
// client's first kernel compile with the scene's features
const STALL_MIN_MS = 20000;

/** buckets of a w × h image, size s, ordered by distance of their centre from the image centre */
export function makeBuckets(w, h, s) {
    const list = [];
    for (let y = 0; y < h; y += s) for (let x = 0; x < w; x += s) list.push({ id: list.length, x, y, w: Math.min(s, w - x), h: Math.min(s, h - y) });
    const d = b => Math.hypot(b.x + b.w / 2 - w / 2, (b.y + b.h / 2 - h / 2) * 1.2);
    return list.sort((a, b) => d(a) - d(b));
}

export class RenderMaster {
    /**
     * @param {{ send, onmessage, close }} transport
     * @param {{ captureScene: () => Promise<{ state, files }>, local: { name: string,
     *   renderRegion: (region, samples, options) => Promise<Float32Array> }, onBucket: (bucket, data) => void,
     *   onChange: () => void, onDone: (stats) => void }} hooks
     */
    constructor(transport, hooks) {
        this.transport = transport;
        this.hooks = hooks;
        this.id = newId();
        // id → { id, name, gpu, lastSeen, sceneId, lost, color, bucket, done, busyOther, transfer }; transfer while the scene
        // goes to the client: { sent, total } bytes – sent = total (or nothing to follow, tabs): the client loads it
        this.clients = new Map();
        this.renderLocal = true;
        this.job = null;            // { jobId, sceneId, fullW, fullH, samples, queue, pending: Map(bucketId → info), done, total, t0 }
        this._colorSeq = 1;
        transport.onmessage = msg => this._message(msg);
        transport.onpeerclosed = id => this.drop(id);
        this._timer = setInterval(() => this._watch(), HEARTBEAT_MS);
    }

    /** a client whose connection closed (computer in the network): its bucket goes back into the queue, it leaves the list */
    drop(id) {
        const c = this.clients.get(id);
        if (!c) return;
        this._requeue(c);
        this.clients.delete(id);
        this._dispatch();
        this.hooks.onChange?.();
    }

    /** clients for the settings list (own computer first while it renders along) */
    list() {
        const now = performance.now();
        return [...this.clients.values()].map(c => ({ ...c, online: !c.lost && now - c.lastSeen < LOST_MS }));
    }

    get running() {
        return !!this.job && !this.job.finished;
    }

    _send(to, msg, options) {
        this.transport.send({ ...msg, from: this.id, to }, options);
    }

    _client(id) {
        return this.clients.get(id);
    }

    _message(msg) {
        if (!msg || msg.from === this.id) return;
        if (msg.type === 'hello') {
            let c = this.clients.get(msg.from);
            if (!c) {
                c = { id: msg.from, color: CLIENT_COLORS[this._colorSeq++ % CLIENT_COLORS.length], done: 0, bucket: null, sceneId: null };
                this.clients.set(msg.from, c);
            }
            const wasLost = c.lost;
            Object.assign(c, { name: msg.name, gpu: msg.gpu, lastSeen: performance.now(), lost: false, busyOther: !!msg.master && msg.master !== this.id });
            c.sceneId = msg.master === this.id || msg.sceneFrom === this.id ? msg.sceneId : null;
            // a running job: a new (or returning) free client gets the scene (not for a job of this computer alone)
            if (this.running && !this.job.localOnly && !c.busyOther && c.sceneId !== this.job.sceneId && !c.sending) this._sendScene(c);
            if (wasLost || this.running) this._dispatch();
            this.hooks.onChange?.();
            return;
        }
        if (msg.to !== this.id) return;
        const c = this._client(msg.from);
        if (!c) return;
        const job = this.job;
        if (msg.type === 'scene-ready') {
            c.sending = false;
            c.transfer = null;
            c.sceneId = msg.sceneId;
            this._dispatch();
        } else if (msg.type === 'scene-error') {
            c.sending = false;
            c.transfer = null;
            c.files = null;   // what it holds is unclear: the next scene goes whole
            c.error = msg.message;
            this.hooks.onChange?.();
        } else if (!job || msg.jobId !== job.jobId) {
            return;
        } else if (msg.type === 'progress') {
            const p = job.pending.get(msg.bucketId);
            if (p && p.client === c.id) { p.progress = msg.p; this.hooks.onChange?.(); }
        } else if (msg.type === 'partial') {
            const p = job.pending.get(msg.bucketId);
            if (p && p.client === c.id) this.hooks.onBucket(p.bucket, msg.data, false);   // preview, the final one follows
        } else if (msg.type === 'result') {
            this._result(c, msg.bucketId, msg.data, msg.passes);
        } else if (msg.type === 'job-error') {
            console.warn(`[Distributed] ${c.name}: bucket ${msg.bucketId} failed – ${msg.message}`);
            this._requeue(c);
            this._dispatch();
        }
    }

    /** heartbeat check: lost clients give their bucket back */
    _watch() {
        const now = performance.now();
        let changed = false;
        for (const c of this.clients.values()) {
            if (c.lost || now - c.lastSeen < LOST_MS) continue;
            c.lost = true;
            c.sceneId = null;
            c.files = null;   // (a client that comes back may be a new page)
            c.transfer = null;
            changed = true;
            this._requeue(c);
        }
        if (this._takeOver()) changed = true;
        if (changed) { this._dispatch(); this.hooks.onChange?.(); }
    }

    // end of a job (queue empty): a bucket a client has held far longer than a bucket takes (measured) goes back into the
    // queue – a free worker renders it (a client whose GPU stalls – its browser answered nothing any more, not even a new
    // device – kept the job at n − 1 of n for good); the client stays busy until it reports, the first result counts
    _takeOver() {
        const job = this.job;
        if (!job || job.finished || job.queue.length) return false;
        const now = performance.now();
        const limit = Math.max(STALL_MIN_MS, 4 * (job.bucketsTimed ? job.bucketMs / job.bucketsTimed : 0));
        let taken = false;
        for (const p of job.pending.values()) {
            if (p.client === LOCAL_ID || now - p.since < limit) continue;
            console.warn(`[Distributed] ${p.name}: bucket ${p.bucket.id} taken over after ${Math.round((now - p.since) / 1000)} s`);
            job.pending.delete(p.bucket.id);
            job.queue.push(p.bucket);
            taken = true;
        }
        return taken;
    }

    // the scene to a client: the state, and of its files only those the client does not hold yet (a client keeps the files
    // of the scenes it got – `keep` names all the scene needs; the next job with the same models sends the state alone)
    async _sendScene(c) {
        c.sending = true;
        const transfer = c.transfer = { sent: 0, total: 0 };
        this.hooks.onChange?.();
        try {
            const { state, files } = await this.job.scene;
            c.files ??= new Set();
            const keep = files.map(fileKey);
            const missing = files.filter((f, i) => !c.files.has(keep[i]));
            for (const k of keep) c.files.add(k);
            this._send(c.id, { type: 'scene', sceneId: this.job.sceneId, state, files: missing, keep }, {
                onProgress: (sent, total) => {
                    if (c.transfer !== transfer) return;   // done, cancelled or sent anew
                    transfer.sent = sent;
                    transfer.total = total;
                    this.hooks.onChange?.();
                },
            });
        } catch (err) {
            c.sending = false;
            c.transfer = null;
            console.error('[Distributed] scene:', err);
        }
    }

    /**
     * Start a job: full image fullW × fullH, samples per pixel, bucket size; matte: grey value of a plain background
     * (passes of a transparent image) or null; passes: the buckets come with their light passes (light-passes.js). The
     * scene goes to every free client – keepScene: the scene of the job before (unchanged – e.g. the second pass of a
     * transparent image), clients holding it start at once. The own computer starts at once when it renders along;
     * localOnly: only the own computer (a render with light passes without distributing – the buckets carry them).
     * frame: the picture's frame in the master's view when its aspect differs ({ zoom, gauge } of the camera – viewer.js
     * applyExportScale; the own computer's camera has it already).
     */
    start({ fullW, fullH, samples, bucketSize, matte = null, keepScene = false, passes = false, localOnly = false, frame = null }) {
        const previous = keepScene ? this.job : null;
        this.cancel();
        const queue = makeBuckets(fullW, fullH, bucketSize);
        this.job = { jobId: newId(), sceneId: previous?.sceneId ?? newId(), fullW, fullH, samples, matte, passes, localOnly, frame, queue, pending: new Map(), done: 0, doneIds: new Set(), bucketMs: 0, bucketsTimed: 0,
            total: queue.length, t0: performance.now(), finished: false, perClient: new Map(),
            scene: localOnly ? null : previous?.scene ?? this.hooks.captureScene() };
        for (const c of this.clients.values()) {
            c.bucket = null;
            c.done = 0;
            if (!localOnly && !c.lost && !c.busyOther && c.sceneId !== this.job.sceneId) this._sendScene(c);
        }
        this.hooks.onChange?.();
        this._dispatch();
    }

    cancel() {
        const job = this.job;
        if (!job) return;
        job.finished = true;
        this._localAbort?.abort();
        for (const c of this.clients.values()) {
            if (c.bucket) this._send(c.id, { type: 'cancel', jobId: job.jobId });
            c.bucket = null;
            c.transfer = null;
        }
        this.transport.send({ type: 'release', from: this.id });
        this.job = null;
        this.hooks.onChange?.();
    }

    /** hand out buckets to every idle worker (clients with the scene; the own computer) */
    _dispatch() {
        const job = this.job;
        if (!job || job.finished) return;
        if ((this.renderLocal || job.localOnly) && !this._localBusy && job.queue.length) this._renderLocal();
        for (const c of this.clients.values()) {
            if (!job.queue.length || job.localOnly) break;
            if (c.lost || c.busyOther || c.bucket || c.sceneId !== job.sceneId) continue;
            const bucket = job.queue.shift();
            c.bucket = bucket;
            job.pending.set(bucket.id, { bucket, client: c.id, progress: 0, color: c.color, name: c.name, since: performance.now() });
            this._send(c.id, { type: 'job', jobId: job.jobId, sceneId: job.sceneId, bucket, fullW: job.fullW, fullH: job.fullH, samples: job.samples, matte: job.matte, passes: job.passes, frame: job.frame });
        }
        this.hooks.onChange?.();
    }

    _requeue(c) {
        const job = this.job;
        if (!c.bucket) return;
        if (job && !job.finished && job.pending.get(c.bucket.id)?.client === c.id) {
            job.pending.delete(c.bucket.id);
            job.queue.unshift(c.bucket);   // first in line again
        }
        c.bucket = null;
    }

    _result(c, bucketId, data, passes) {
        const job = this.job;
        if (c.bucket?.id === bucketId) c.bucket = null;
        // the first result of a bucket counts: also one taken over meanwhile (back in the queue, or with another client –
        // its result comes too late then); not one the own computer renders now (its loop counts it)
        const p = job.pending.get(bucketId);
        const queued = job.queue.findIndex(b => b.id === bucketId);
        const taken = p && p.client !== c.id;
        if (job.doneIds.has(bucketId) || (!p && queued < 0) || (taken && p.client === LOCAL_ID)) { this._dispatch(); return; }
        const bucket = p?.bucket ?? job.queue[queued];
        if (p) job.pending.delete(bucketId); else job.queue.splice(queued, 1);
        if (p && !taken) this._timed(p.since);
        job.doneIds.add(bucketId);
        c.done++;
        job.done++;
        job.perClient.set(c.id, (job.perClient.get(c.id) || 0) + 1);
        this.hooks.onBucket(bucket, data, true, passes);
        if (job.done === job.total) this._finish();
        else this._dispatch();
    }

    // how long a bucket takes (measured on the workers' results – for _takeOver)
    _timed(since) {
        const job = this.job;
        job.bucketMs += performance.now() - since;
        job.bucketsTimed++;
    }

    async _renderLocal() {
        const job = this.job;
        this._localBusy = true;
        const abort = this._localAbort = new AbortController();
        const self = { id: LOCAL_ID, name: this.hooks.local.name, color: CLIENT_COLORS[0] };
        try {
            while ((this.renderLocal || job.localOnly) && !job.finished && job.queue.length && !abort.signal.aborted) {
                const bucket = job.queue.shift();
                const info = { bucket, client: LOCAL_ID, progress: 0, color: self.color, name: self.name, since: performance.now() };
                job.pending.set(bucket.id, info);
                this.hooks.onChange?.();
                let data, passes;
                try {
                    const out = await this.hooks.local.renderRegion({ x: bucket.x, y: bucket.y, w: bucket.w, h: bucket.h, fullW: job.fullW, fullH: job.fullH },
                        job.samples, { signal: abort.signal, matte: job.matte, passes: job.passes, onProgress: p => { info.progress = p; this.hooks.onChange?.(); },
                            onPartial: partial => { if (!job.finished) this.hooks.onBucket(bucket, partial, false); } });
                    data = out.data ?? out;
                    passes = out.passes;
                } catch (err) {
                    job.pending.delete(bucket.id);
                    if (!job.finished) job.queue.unshift(bucket);
                    if (err?.name !== 'AbortError') {
                        console.error('[Distributed] own bucket:', err?.message || err);
                        this.renderLocal = false;   // do not retry endlessly – the clients carry on
                        this.hooks.onLocalError?.(err, job);
                    }
                    break;
                }
                if (job.finished) break;
                // (a client delivered it first – a bucket taken over from it: counted there)
                if (job.pending.get(bucket.id) !== info || job.doneIds.has(bucket.id)) continue;
                job.pending.delete(bucket.id);
                this._timed(info.since);
                job.doneIds.add(bucket.id);
                job.done++;
                job.perClient.set(LOCAL_ID, (job.perClient.get(LOCAL_ID) || 0) + 1);
                this.localDone = (this.localDone || 0) + 1;
                this.hooks.onBucket(bucket, data, true, passes);
                if (job.done === job.total) { this._finish(); break; }
                this._dispatch();
            }
        } finally {
            this._localBusy = false;
        }
    }

    _finish() {
        const job = this.job;
        job.finished = true;
        job.ms = performance.now() - job.t0;
        this.transport.send({ type: 'release', from: this.id });
        for (const c of this.clients.values()) c.bucket = null;
        this.hooks.onDone?.({ ms: job.ms, buckets: job.total, perClient: job.perClient });
        this.hooks.onChange?.();
    }

    /** own computer renders along (switch in the settings) – takes effect for the next bucket */
    setRenderLocal(on) {
        this.renderLocal = on;
        if (!on) this._localAbort?.abort();
        else this._dispatch();
    }

    dispose() {
        this.cancel();
        clearInterval(this._timer);
        this.transport.close();
    }
}
