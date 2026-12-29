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
// failures within a job (a worker that fails would otherwise get the same work again and again)
const BUCKET_TRIES = 2;     // times a client gets the same bucket
const CLIENT_FAILURES = 3;  // failed buckets in a row, then the client is out for this job
const SCENE_TRIES = 2;      // times a client gets the scene (the second time with all its files)
const RETURN_MS = 30000;    // a lost client may come back this long before a job with errors gives up waiting for it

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
     *   onChange: () => void, onDone: (stats) => void, onError: (err, job) => void }} hooks
     *   onError: the job ended without its picture – no worker is left that can render the rest (err.worker: the name of
     *   the client whose error it is; none: the own computer's)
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
            if (this.running && !this.job.localOnly && !c.busyOther && !this.job.out.has(c.id) && c.sceneId !== this.job.sceneId && !c.sending) this._sendScene(c);
            if (wasLost || this.running) this._dispatch();
            this.hooks.onChange?.();
            return;
        }
        if (msg.to !== this.id) return;
        const c = this._client(msg.from);
        if (!c) return;
        const job = this.job;
        if (msg.type === 'scene-ready') {
            // the answer to a cancelled job's scene changes nothing: the current one is on its way or there already (what the
            // client holds without a job, its heartbeat tells)
            if (msg.sceneId !== job?.sceneId) return;
            c.sceneId = msg.sceneId;
            c.sending = false;
            c.transfer = null;
            c.error = null;
            this._dispatch();
        } else if (msg.type === 'scene-error') {
            if (msg.sceneId !== job?.sceneId) return;   // (as above)
            c.files = null;   // what it holds is unclear: the next scene goes whole
            c.sending = false;
            c.transfer = null;
            c.error = msg.message;
            if (!job.finished) this._sceneFailed(c, msg.message);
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
            // it does not hold the scene (any more): nothing for it until its next heartbeat tells – which sends the scene again
            if (msg.noScene) c.sceneId = null;
            this._requeue(c);
            if (!job.finished) this._bucketFailed(c, msg.bucketId, msg.message);
            this._dispatch();
        }
    }

    // --- Failures: a client gets a failed bucket once more at most, buckets it has not failed first; failing on and on it
    // is out for the rest of the job (its scene is not sent again either). Nobody left who can render a waiting bucket →
    // the job ends with the error (_giveUp) instead of standing still.
    _bucketFailed(c, bucketId, message) {
        const job = this.job;
        job.stalled.delete(c.id);
        const tries = job.tries.get(bucketId) ?? new Map();
        tries.set(c.id, (tries.get(c.id) || 0) + 1);
        job.tries.set(bucketId, tries);
        const failures = (job.failures.get(c.id) || 0) + 1;
        job.failures.set(c.id, failures);
        this._failed(message, c);
        if (failures >= CLIENT_FAILURES) this._exclude(c, message);
    }

    _sceneFailed(c, message) {
        const job = this.job;
        const failures = (job.sceneFailures.get(c.id) || 0) + 1;
        job.sceneFailures.set(c.id, failures);
        this._failed(message, c);
        if (failures >= SCENE_TRIES) this._exclude(c, message);
        this._dispatch();
    }

    _failed(message, c = null) {
        this.job.error = Object.assign(message instanceof Error ? message : new Error(message), c ? { worker: c.name } : {});
    }

    _exclude(c, message) {
        console.warn(`[Distributed] ${c.name}: out for this job – ${message}`);
        this.job.out.add(c.id);
        c.error = message;
    }

    _localUsable(job) {
        return (this.renderLocal || job.localOnly) && !job.localFailed;
    }

    /** the next bucket for a client: one it has not failed yet first; null: none (left) for it */
    _take(c) {
        const { queue, tries } = this.job;
        const failed = b => tries.get(b.id)?.get(c.id) || 0;
        let i = tries.size ? queue.findIndex(b => !failed(b)) : 0;
        if (i < 0) i = queue.findIndex(b => failed(b) < BUCKET_TRIES);
        return i < 0 ? null : queue.splice(i, 1)[0] ?? null;
    }

    // end the job when something failed and nobody can render one of the waiting buckets any more. Without an error it
    // waits: a client may still be connected or come back.
    _giveUp() {
        const job = this.job;
        if (!job || job.finished || !job.error || !job.queue.length || this._localUsable(job)) return;
        const now = performance.now();
        const able = job.localOnly ? [] : [...this.clients.values()].filter(c => !job.out.has(c.id) && !job.stalled.has(c.id) && !c.busyOther
            && now - c.lastSeen < RETURN_MS);
        // (called after every result: only a waiting bucket that failed before can have nobody left – not the whole queue)
        const waiting = id => !job.doneIds.has(id) && !job.pending.has(id);
        const stuck = ([id, tries]) => waiting(id) && !able.some(c => (tries.get(c.id) || 0) < BUCKET_TRIES);
        if (able.length && ![...job.tries].some(stuck)) return;
        this.cancel();
        this.hooks.onError?.(job.error, job);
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
        if (changed) { this._dispatch(); this.hooks.onChange?.(); } else this._giveUp();   // (a lost client's time to return is up)
    }

    // end of a job (queue empty): a bucket a client has held far longer than a bucket takes (measured) goes back into the
    // queue – a free worker renders it (a client whose GPU stalls – its browser answered nothing any more, not even a new
    // device – kept the job at n − 1 of n for good); the client stays busy until it reports, the first result counts.
    // Buckets waiting because others failed them do not count as work left (they may wait for just this client).
    _takeOver() {
        const job = this.job;
        if (!job || job.finished || job.queue.some(b => !job.tries.has(b.id))) return false;
        const now = performance.now();
        const limit = Math.max(STALL_MIN_MS, 4 * (job.bucketsTimed ? job.bucketMs / job.bucketsTimed : 0));
        let taken = false;
        for (const p of job.pending.values()) {
            if (p.client === LOCAL_ID || now - p.since < limit) continue;
            console.warn(`[Distributed] ${p.name}: bucket ${p.bucket.id} taken over after ${Math.round((now - p.since) / 1000)} s`);
            job.pending.delete(p.bucket.id);
            job.queue.push(p.bucket);
            job.stalled.add(p.client);
            taken = true;
        }
        return taken;
    }

    // the scene to a client: the state, and of its files only those the client does not hold yet (a client keeps the files
    // of the scenes it got – `keep` names all the scene needs; the next job with the same models sends the state alone)
    // The job may be cancelled and another one started while its scene is still being put together: only the transfer that
    // is still the client's current one sends anything or changes the client.
    async _sendScene(c) {
        const job = this.job;
        c.sending = true;
        const transfer = c.transfer = { sent: 0, total: 0 };
        const current = () => c.transfer === transfer && this.job === job;
        const end = () => { c.sending = false; c.transfer = null; };
        this.hooks.onChange?.();
        try {
            const { state, files } = await job.scene;
            if (!current()) return;
            if (job.finished) { end(); return; }   // done without this client
            const held = c.files ?? new Set();
            const keep = files.map(fileKey);
            const missing = files.filter((f, i) => !held.has(keep[i]));
            this._send(c.id, { type: 'scene', sceneId: job.sceneId, state, files: missing, keep }, {
                onProgress: (sent, total) => {
                    if (c.transfer !== transfer) return;   // done, cancelled or sent anew
                    transfer.sent = sent;
                    transfer.total = total;
                    this.hooks.onChange?.();
                },
            });
            c.files = new Set([...held, ...keep]);   // (only what was really sent)
        } catch (err) {
            if (!current()) return;
            console.error('[Distributed] scene:', err);
            end();
            if (!job.finished) this._sceneFailed(c, err?.message || String(err));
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
            // failures: bucketId → (client → times), client → failed buckets in a row / failed scenes, clients out of the job,
            // clients whose bucket was taken over (silent since), the last error, the own computer failed
            tries: new Map(), failures: new Map(), sceneFailures: new Map(), out: new Set(), stalled: new Set(), error: null, localFailed: false,
            scene: localOnly ? null : previous?.scene ?? this.hooks.captureScene() };
        for (const c of this.clients.values()) {
            c.bucket = null;
            c.done = 0;
            c.error = null;   // a new job, a new try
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
            c.sending = false;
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
        if (this._localUsable(job) && !this._localBusy && job.queue.length) this._renderLocal();
        for (const c of this.clients.values()) {
            if (!job.queue.length || job.localOnly) break;
            if (c.lost || c.busyOther || c.bucket || c.sceneId !== job.sceneId || job.out.has(c.id)) continue;
            const bucket = this._take(c);
            if (!bucket) continue;
            c.bucket = bucket;
            job.pending.set(bucket.id, { bucket, client: c.id, progress: 0, color: c.color, name: c.name, since: performance.now() });
            this._send(c.id, { type: 'job', jobId: job.jobId, sceneId: job.sceneId, bucket, fullW: job.fullW, fullH: job.fullH, samples: job.samples, matte: job.matte, passes: job.passes, frame: job.frame });
        }
        this.hooks.onChange?.();
        this._giveUp();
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
        job.failures.delete(c.id);
        job.stalled.delete(c.id);
        // the first result of a bucket counts: also one taken over meanwhile (back in the queue, or with another client –
        // its result comes too late then); not one the own computer renders now (its loop counts it)
        const p = job.pending.get(bucketId);
        const queued = p ? -1 : job.queue.findIndex(b => b.id === bucketId);   // (almost always it is pending)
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
            while (this._localUsable(job) && !job.finished && job.queue.length && !abort.signal.aborted) {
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
                    if (!abort.signal.aborted && !job.finished) {
                        console.error('[Distributed] own bucket:', err?.message || err);
                        job.localFailed = true;   // not again in this job – the clients carry on, without any the job ends (_giveUp)
                        this._failed(err);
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
            this._dispatch();   // the bucket given back; a job started while this one was still ending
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
        if (on && this.job) this.job.localFailed = false;   // switched on by hand: once more
        if (!on) this._localAbort?.abort();
        else this._dispatch();
    }

    dispose() {
        this.cancel();
        clearInterval(this._timer);
        this.transport.close();
    }
}
