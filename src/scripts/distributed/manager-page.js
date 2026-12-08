// The render manager's page (RINDR-Render.exe --manager opens RINDR with ?manager – docs/distributed.md
// "Render-Manager"): it brokers the render nodes its program finds (farm.watch – clients/windows/native/farm.h) to the
// viewers that connect (manager-protocol.js; their messages come through the program's channel "relay" –
// clients/windows/native/manager.h) and runs the animation jobs they send (manager-frames.js). One line for both: a
// node that becomes free goes to the first that waits – a viewer rendering buckets (it gets the node offered and pairs
// it) or the animation jobs (the page pairs it itself). It renders nothing itself; the panel shows nodes, viewers and
// jobs (the finished ones to download).
import { WindowLink } from '../native/window-link.js';
import { MANAGER_PORT, CHUNK, packBinary, unpackBinary } from './manager-protocol.js';
import { createFrameRunner } from './manager-frames.js';
import { formatSize } from './protocol.js';
import { t } from '../i18n.js';
import { layerFor } from '../shadow-dom.js';

const OPEN = 0, TEXT = 1, BINARY = 2, CLOSE = 3;   // the program's frames (manager.h)
const PAIR_MS = 90000;
const OFFER_MS = 30000;      // a node offered to a waiting viewer: reserved this long for its pairing
const FRAMES = -1;           // "viewer" of the nodes the animation jobs use
const PANEL = -2;            // "viewer" of the panel's own actions (cancel any job)
const KEEP_DONE = 20;        // finished jobs kept for download here
const SMALL = 'shrink-0 rounded bg-white/10 px-2 py-0.5 text-white hover:bg-white/20 disabled:opacity-40';
const enc = new TextEncoder(), dec = new TextDecoder();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const el = (tag, cls = '', text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
};

/** @param {{ name: string }} hooks  name: how the manager calls itself to the viewers */
export async function startManager(hooks) {
    const wv = globalThis.chrome?.webview;
    if (!wv) return null;
    const link = new WindowLink(wv, 'relay');
    await link.open(15000);

    const viewers = new Map();   // id → { id, address, origin, progress, waiting: since | 0 }
    let nodes = [];              // the program's list: { id, name, gpu, rt, address, locked, busy }
    const usedBy = new Map();    // node id → { viewer, at, pairing, offered } – paired, being paired or offered (reserved)
    const pending = new Map();   // the program's pairing requests: req → (reply) => void
    const uploads = new Map();   // job id → job being received
    const finished = [];         // finished jobs (newest first)
    let req = 0;

    // --- the program's frames ---
    function frame(viewer, kind, payload = new Uint8Array(0)) {
        const f = new Uint8Array(5 + payload.byteLength);
        new DataView(f.buffer).setUint32(0, viewer, true);
        f[4] = kind;
        f.set(payload, 5);
        link.send(f);
    }
    const send = (viewer, msg) => { if (viewers.has(viewer)) frame(viewer, TEXT, enc.encode(JSON.stringify(msg))); };
    const viewerName = id => (id === FRAMES ? t('manager.animationJobs') : viewers.get(id)?.address || '');
    // (a node paired, being paired or offered counts as busy here at once – its own flag comes with the next search)
    const nodeList = () => nodes.map(n => ({ id: n.id, name: n.name, gpu: n.gpu, rt: n.rt, address: n.address, locked: n.locked,
        busy: !!n.busy || usedBy.has(n.id), user: usedBy.has(n.id) ? viewerName(usedBy.get(n.id).viewer) : '' }));
    const listChanged = () => { const list = nodeList(); for (const id of viewers.keys()) send(id, { type: 'nodes', nodes: list }); changed(); };

    // the program pairs: this offer to that node, its answer back
    function pairWith(address, offer) {
        return new Promise((resolve, reject) => {
            const id = ++req;
            const timer = setTimeout(() => pending.get(id)?.({ error: 'timeout' }), PAIR_MS);
            pending.set(id, r => {
                clearTimeout(timer);
                pending.delete(id);
                if (r.error) reject(new Error(r.error)); else resolve(r.answer);
            });
            wv.postMessage({ op: 'farm.pair', req: id, address, offer });
        });
    }

    const runner = createFrameRunner({
        pairNode: pairWith,
        onChange: () => changed(),
        onStatus: job => jobStatus(job),
        onDone: job => {
            jobStatus(job);
            if (job.state === 'done') { finished.unshift(job); finished.splice(KEEP_DONE); sendResult(job); }
            hand();
        },
    });

    link.onmessage = ({ data }) => {
        const u8 = new Uint8Array(data);
        if (u8.byteLength < 5) return;
        const viewer = new DataView(data).getUint32(0, true);
        const kind = u8[4], payload = u8.subarray(5);
        try {
            if (kind === OPEN) {
                viewers.set(viewer, { id: viewer, progress: null, waiting: 0, ...JSON.parse(dec.decode(payload)) });
                send(viewer, { type: 'welcome', name: hooks.name, nodes: nodeList() });
            } else if (kind === CLOSE) gone(viewer);
            else if (kind === TEXT) onText(viewer, JSON.parse(dec.decode(payload)));
            else if (kind === BINARY) onFile(viewer, unpackBinary(payload));
        } catch (err) { console.warn('[Manager] message:', err); }
        changed();
    };

    // a viewer gone: its nodes and reservations free; a job still coming dropped, a queued or running one goes on
    function gone(viewer) {
        viewers.delete(viewer);
        for (const [node, u] of usedBy) if (u.viewer === viewer) usedBy.delete(node);
        for (const job of uploads.values()) if (job.viewer === viewer) uploads.delete(job.id);
        for (const job of runner.jobs) if (job.viewer === viewer) job.viewer = 0;
        listChanged();
        hand();
    }

    function onText(viewer, m) {
        if (m.type === 'pair') {
            const node = nodes.find(n => n.id === m.node);
            if (!node) { send(viewer, { type: 'paired', req: m.req, error: 'gone' }); return; }
            // one viewer per node: reserved from the request on – or offered to this viewer (the queue)
            const own = usedBy.get(node.id);
            if ((node.busy || own) && !(own?.viewer === viewer && own.offered)) { send(viewer, { type: 'paired', req: m.req, error: 'busy' }); return; }
            usedBy.set(node.id, { viewer, at: performance.now(), pairing: true });
            listChanged();
            pairWith(node.address, m.offer).then(answer => {
                if (usedBy.get(node.id)?.viewer === viewer) usedBy.set(node.id, { viewer, at: performance.now(), pairing: false });
                send(viewer, { type: 'paired', req: m.req, answer });
                listChanged();
            }, err => {
                if (usedBy.get(node.id)?.viewer === viewer) usedBy.delete(node.id);
                send(viewer, { type: 'paired', req: m.req, error: err.message });
                listChanged();
                hand();
            });
        } else if (m.type === 'progress') {
            const v = viewers.get(viewer);
            if (!v) return;
            v.progress = m.done >= 0 ? { done: m.done, total: m.total } : null;
            if (m.done < 0) v.waiting = 0;   // its picture is done: it waits no more
        } else if (m.type === 'wait') {
            const v = viewers.get(viewer);
            if (v && !v.waiting) { v.waiting = Date.now(); hand(); }
        } else if (m.type === 'job') {
            if (uploads.has(m.id) || runner.jobs.some(j => j.id === m.id)) return;
            const { id, files = [], type, name, ...meta } = m;
            const job = {
                id, viewer, from: viewers.get(viewer)?.address || '', name: name || 'rindr', meta, at: Date.now(),
                incoming: files.map(f => ({ ...f, data: new Uint8Array(f.size), got: 0 })),
                bytes: files.reduce((n, f) => n + f.size, 0), received: 0, state: 'receiving',
            };
            uploads.set(id, job);
            if (job.received >= job.bytes) queue(job); else jobStatus(job);
        } else if (m.type === 'cancel') {
            const upload = uploads.get(m.id);
            if (upload && (viewer === PANEL || upload.viewer === viewer)) { uploads.delete(m.id); upload.state = 'cancelled'; jobStatus(upload); return; }
            const job = runner.jobs.find(j => j.id === m.id);
            if (job && (viewer === PANEL || job.viewer === viewer)) runner.cancel(m.id);   // (a viewer cancels its own jobs only)
        }
    }

    function onFile(viewer, { header, bytes }) {
        const job = uploads.get(header.id);
        if (!job || job.viewer !== viewer) return;
        const f = job.incoming[header.index];
        if (!f || header.offset + bytes.byteLength > f.size) return;
        f.data.set(bytes, header.offset);
        f.got += bytes.byteLength;
        job.received += bytes.byteLength;
        if (job.received >= job.bytes) queue(job);
    }

    // a job received completely: its files as File objects, into the runner's queue
    function queue(job) {
        uploads.delete(job.id);
        job.files = job.incoming.map(f => ({ path: f.path, file: new File([f.data], f.path.split(/[\\/]/).pop() || f.path, { type: f.type || '', lastModified: f.lastModified || Date.now() }) }));
        job.incoming = null;
        runner.add(job);
        hand();
    }

    function jobStatus(job) {
        // (only the same state's progress is thinned out – a new state always goes)
        const now = performance.now();
        if (job.state === job.sentState && job.state === 'rendering' && job.done < job.total && now - (job.sentAt || 0) < 300) return;
        job.sentAt = now;
        job.sentState = job.state;
        send(job.viewer, { type: 'job-status', id: job.id, state: job.state, position: job.position, done: job.done ?? 0, total: job.total ?? job.meta?.frames?.length ?? 0, message: job.message });
    }

    async function sendResult(job) {
        const viewer = job.viewer;
        if (!viewer || !viewers.has(viewer)) return;
        send(viewer, { type: 'result', id: job.id, mime: job.blob.type, size: job.blob.size, name: `${job.name}.zip` });
        for (let offset = 0; offset < job.blob.size; offset += CHUNK) {
            if (!viewers.has(viewer)) return;
            while (link.bufferedAmount > 4 * CHUNK) await sleep(10);
            frame(viewer, BINARY, packBinary({ id: job.id, offset }, new Uint8Array(await job.blob.slice(offset, offset + CHUNK).arrayBuffer())));
        }
        send(viewer, { type: 'result-end', id: job.id });
    }

    // --- the line: free nodes to the first that waits (a viewer rendering buckets, the animation jobs) ---
    function hand() {
        // nodes the animation job has nothing for any more go to waiting viewers
        if ([...viewers.values()].some(v => v.waiting)) runner.releaseIdle();
        const free = nodes.filter(n => !n.busy && !usedBy.has(n.id) && !runner.has(n.id));
        for (const node of free) {
            const waiting = [...viewers.values()].filter(v => v.waiting).map(v => ({ since: v.waiting, viewer: v.id }));
            if (runner.wantsNodes() && runner.accepts(node.id)) waiting.push({ since: runner.since, viewer: FRAMES });
            if (!waiting.length) break;
            waiting.sort((a, b) => a.since - b.since);
            const first = waiting[0].viewer;
            usedBy.set(node.id, { viewer: first, at: performance.now(), pairing: true, offered: first !== FRAMES });
            if (first === FRAMES) {
                runner.takeNode(node).then(() => { usedBy.set(node.id, { viewer: FRAMES, at: performance.now(), pairing: false }); listChanged(); },
                    () => { usedBy.delete(node.id); listChanged(); });
            } else send(first, { type: 'node', node: nodeList().find(n => n.id === node.id) });
        }
        listChanged();
    }

    // the nodes the program finds (every few seconds; busy: working for a viewer or a job)
    wv.addEventListener('message', e => {
        const m = e.data;
        if (m?.op === 'farm.nodes') {
            nodes = m.nodes || [];
            const now = performance.now();
            for (const [id, u] of usedBy) {
                const n = nodes.find(x => x.id === id);
                // gone; free again a while after pairing (time to say busy); an offer nobody took; a job's node released
                if (!n || (u.offered && u.pairing && now - u.at > OFFER_MS)
                    || (!u.pairing && u.viewer !== FRAMES && !n.busy && now - u.at > 10000)
                    || (u.viewer === FRAMES && !u.pairing && !runner.has(id))) usedBy.delete(id);
            }
            listChanged();
            hand();
        } else if (m?.op === 'farm.paired') pending.get(m.req)?.(m);
    });
    wv.postMessage({ op: 'farm.watch' });

    // --- panel ---
    const panel = el('div', 'fixed inset-0 z-50 flex flex-col gap-3 overflow-y-auto bg-[#171717] p-6 text-sm text-white/90');
    layerFor().append(panel);
    let queued = false;
    function changed() {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; draw(); });
    }
    const section = title => { const s = el('div', 'flex max-w-3xl flex-col gap-1'); s.append(el('div', 'mt-2 font-medium text-white/70', title)); panel.append(s); return s; };
    const row = (color, name, detail, state, ...extra) => {
        const r = el('div', 'flex items-center gap-3 rounded bg-white/5 px-3 py-1.5');
        const dot = el('span', 'size-2.5 shrink-0 rounded-full');
        dot.style.background = color;
        const text = el('div', 'min-w-0 flex-1');
        text.append(el('div', 'truncate text-white', name), el('div', 'truncate text-xs text-white/40', detail));
        r.append(dot, text, el('span', 'shrink-0 text-white/60', state), ...extra);
        return r;
    };
    const jobDetail = job => [job.from, job.meta.viewWidth ? `${Math.round(job.meta.viewWidth * (job.meta.scale || 1))} px` : '',
        (job.meta.format || 'png').toUpperCase(), `${job.meta.samples} spp`].filter(Boolean).join(' · ');
    function draw() {
        panel.replaceChildren();
        const head = el('div', 'flex max-w-3xl flex-col gap-0.5');
        head.append(el('div', 'text-base font-medium text-white', t('manager.title')), el('div', 'text-white/50', t('manager.address', { port: MANAGER_PORT })));
        panel.append(head);
        const list = nodeList();
        const ns = section(t('manager.nodes'));
        ns.append(...(list.length ? list.map(n => {
            const entry = runner.pool.find(e => e.node.id === n.id);
            const state = entry ? (entry.frame != null ? t('manager.nodeFrame', { frame: entry.frame + 1 }) : t('manager.nodeUsedBy', { viewer: t('manager.animationJobs') }))
                : n.busy ? (n.user ? t('manager.nodeUsedBy', { viewer: n.user }) : t('manager.nodeBusy')) : t('manager.nodeFree');
            return row(n.busy ? (n.user ? '#38bdf8' : '#f59e0b') : '#a3e635', n.name,
                [n.gpu, n.rt ? t('setup.distributed.node.rt') : '', n.address].filter(Boolean).join(' · '), state);
        }) : [el('div', 'text-white/40', t('manager.noNodes'))]));
        const js = section(t('manager.jobs'));
        const active = [...uploads.values(), ...runner.jobs];
        js.append(...(active.length || finished.length ? [
            ...active.map(job => {
                const cancel = el('button', SMALL, '✕');
                cancel.title = t('manager.cancel');
                cancel.onclick = () => { onText(PANEL, { type: 'cancel', id: job.id }); changed(); };
                const state = job.state === 'receiving' ? t('manager.jobReceiving', { percent: Math.round((job.received / Math.max(1, job.bytes)) * 100) })
                    : job.state === 'queued' ? t('manager.jobQueued', { n: job.position + 1 })
                    : t('manager.jobRendering', { done: job.done, total: job.total });
                return row('#38bdf8', job.name, jobDetail(job), state, cancel);
            }),
            ...finished.map(job => {
                const save = el('button', SMALL, t('manager.download'));
                save.onclick = () => {
                    const a = document.createElement('a');
                    a.href = URL.createObjectURL(job.blob);
                    a.download = `${job.name}.zip`;
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
                };
                return row('#a3e635', job.name, `${new Date(job.at).toLocaleTimeString()} · ${jobDetail(job)} · ${t('manager.frames', { count: job.total })} · ${formatSize(job.blob.size)} · ${(job.ms / 1000).toFixed(0)} s`, t('manager.jobDone'), save);
            }),
        ] : [el('div', 'text-white/40', t('manager.noJobs'))]));
        const vs = section(t('manager.viewers'));
        vs.append(...(viewers.size ? [...viewers.values()].map(v => {
            const used = [...usedBy.values()].filter(u => u.viewer === v.id && !u.offered).length;
            const state = v.progress ? t('manager.viewerRendering', { percent: Math.round((v.progress.done / Math.max(1, v.progress.total)) * 100) }) : t('manager.viewerIdle');
            return row('#38bdf8', v.address || '?', [v.origin, t('manager.viewerNodes', { count: used }), v.waiting ? t('manager.viewerWaiting') : ''].filter(Boolean).join(' · '), state);
        }) : [el('div', 'text-white/40', t('manager.noViewers'))]));
        panel.append(el('div', 'mt-auto max-w-3xl text-xs text-white/40', t('manager.hint')));
    }
    draw();
    setInterval(changed, 1000);   // (frame progress)
    return { refresh: changed };
}
