// The render manager's page (RINDR-Render.exe --manager opens RINDR with ?manager – docs/distributed.md
// "Render-Manager"): viewers in the network send render jobs (manager-protocol.js) through the program (its channel
// "relay" – clients/windows/native/manager.h), the page takes them one after the other – the scene loaded like a render
// client's, the picture rendered like the render window's with the render nodes it found (farm.js) and this computer –
// and sends the picture back. It keeps the last pictures (download here), should a viewer be gone meanwhile.
// Left: a panel with the nodes, the queue and the finished pictures; right: the 3D view of the job being rendered
// (the player element in the job's view size, shown scaled to fit).
import { WindowLink } from '../native/window-link.js';
import { packBinary, unpackBinary, CHUNK, MANAGER_PORT } from './manager-protocol.js';
import { formatSize } from './protocol.js';
import { t } from '../i18n.js';
import { layerFor } from '../shadow-dom.js';

const OPEN = 0, TEXT = 1, BINARY = 2, CLOSE = 3;   // the program's frames (manager.h)
const PANEL = -1;                                   // "viewer" of the panel's own actions (cancel any job)
const KEEP_RESULTS = 30;                            // finished pictures kept for download here
const PANEL_PX = 320;
const STATUS_MS = 250;                              // status to a viewer at most this often while rendering
const SMALL = 'shrink-0 rounded bg-white/10 px-2 py-0.5 text-white hover:bg-white/20 disabled:opacity-40';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const enc = new TextEncoder(), dec = new TextDecoder();

const el = (tag, cls = '', text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
};

/**
 * @param {{ name: string, gpu: string, element: HTMLElement,
 *   nodes(): { name: string, detail: string, state: string, color: string }[],
 *   runJob(meta, files: { path, file }[], onPhase: (state: string, progress?: number) => void): Promise<Blob>,
 *   cancel(): void }} hooks
 *   element: the player's element (sized and placed here); runJob: the scene loaded and rendered (viewer.js); cancel:
 *   the running render stopped (like ✕)
 */
export async function startManager(hooks) {
    const wv = globalThis.chrome?.webview;
    if (!wv) return null;
    const link = new WindowLink(wv, 'relay');
    await link.open(15000);

    const viewers = new Map();   // id → { id, address, origin }
    const jobs = new Map();      // job id → job (receiving, queued, running)
    const queue = [];
    const results = [];          // finished (newest first)
    let running = null;

    // --- the program's frames ---
    function frame(viewer, kind, payload = new Uint8Array(0)) {
        const f = new Uint8Array(5 + payload.byteLength);
        new DataView(f.buffer).setUint32(0, viewer, true);
        f[4] = kind;
        f.set(payload, 5);
        link.send(f);
    }
    const sendText = (viewer, msg) => { if (viewer && viewers.has(viewer)) frame(viewer, TEXT, enc.encode(JSON.stringify(msg))); };

    link.onmessage = ({ data }) => {
        const u8 = new Uint8Array(data);
        if (u8.byteLength < 5) return;
        const viewer = new DataView(data).getUint32(0, true);
        const kind = u8[4], payload = u8.subarray(5);
        try {
            if (kind === OPEN) {
                viewers.set(viewer, { id: viewer, ...JSON.parse(dec.decode(payload)) });
                sendText(viewer, { type: 'welcome', name: hooks.name, gpu: hooks.gpu });
            } else if (kind === CLOSE) gone(viewer);
            else if (kind === TEXT) onText(viewer, JSON.parse(dec.decode(payload)));
            else if (kind === BINARY) onFile(viewer, unpackBinary(payload));
        } catch (err) { console.warn('[Manager] message:', err); }
        changed();
    };

    // a viewer gone: a job still coming is dropped; a queued or running one stays (its picture is kept here)
    function gone(viewer) {
        viewers.delete(viewer);
        for (const job of jobs.values()) {
            if (job.viewer !== viewer) continue;
            job.viewer = 0;
            if (job.state === 'receiving') jobs.delete(job.id);
        }
    }

    function onText(viewer, m) {
        if (m.type === 'job') {
            if (jobs.has(m.id)) return;
            const { id, files = [], type, ...meta } = m;
            const job = {
                id, viewer, from: viewers.get(viewer)?.address || '', name: meta.name || 'rindr', meta,
                files: files.map(f => ({ ...f, data: new Uint8Array(f.size), got: 0 })),
                total: files.reduce((n, f) => n + f.size, 0), received: 0, state: 'receiving', progress: 0, at: Date.now(),
            };
            jobs.set(id, job);
            if (job.received >= job.total) enqueue(job);
            else status(job);
        } else if (m.type === 'cancel') {
            const job = jobs.get(m.id);
            if (!job || (viewer !== PANEL && job.viewer !== viewer)) return;   // (a viewer cancels its own jobs only)
            if (job === running) hooks.cancel();
            else { jobs.delete(job.id); const i = queue.indexOf(job); if (i >= 0) queue.splice(i, 1); job.state = 'cancelled'; status(job); positions(); }
        }
    }

    function onFile(viewer, { header, bytes }) {
        const job = jobs.get(header.id);
        if (!job || job.viewer !== viewer || job.state !== 'receiving') return;
        const f = job.files[header.index];
        if (!f || header.offset + bytes.byteLength > f.size) return;
        f.data.set(bytes, header.offset);
        f.got += bytes.byteLength;
        job.received += bytes.byteLength;
        job.progress = job.total ? job.received / job.total : 1;
        if (job.received >= job.total) enqueue(job);
    }

    function enqueue(job) {
        job.state = 'queued';
        queue.push(job);
        positions();
        pump();
    }
    // every waiting job's place (jobs before it, the running one counted)
    function positions() {
        queue.forEach((job, i) => { job.position = i + (running ? 1 : 0); status(job); });
        changed();
    }

    function status(job, force = true) {
        const now = performance.now();
        if (!force && now - (job.sentAt || 0) < STATUS_MS) return;
        job.sentAt = now;
        sendText(job.viewer, { type: 'status', id: job.id, state: job.state, position: job.position, progress: job.progress, message: job.message });
    }

    async function pump() {
        if (running || !queue.length) return;
        const job = running = queue.shift();
        positions();
        const files = job.files.map(f => ({ path: f.path, file: new File([f.data], f.path.split(/[\\/]/).pop() || f.path, { type: f.type || '', lastModified: f.lastModified || Date.now() }) }));
        job.files = null;   // (the bytes live on in the File objects only)
        job.started = performance.now();
        try {
            place(job.meta.viewWidth, job.meta.viewHeight);
            const blob = await hooks.runJob(job.meta, files, (state, progress = 0) => {
                const again = state !== job.state;
                job.state = state;
                job.progress = progress;
                status(job, again);
                changed();
            });
            job.blob = blob;
            job.state = 'done';
            job.ms = performance.now() - job.started;
            job.progress = 1;
            results.unshift(job);
            results.splice(KEEP_RESULTS);
            await sendResult(job);
        } catch (err) {
            job.state = err?.name === 'AbortError' ? 'cancelled' : 'error';
            job.message = job.state === 'error' ? (err?.message || String(err)) : '';
            if (job.state === 'error') console.error('[Manager] job:', err);
            status(job);
        }
        jobs.delete(job.id);
        running = null;
        positions();
        pump();
    }

    async function sendResult(job) {
        const viewer = job.viewer;
        if (!viewer || !viewers.has(viewer)) return;
        status(job);
        sendText(viewer, { type: 'result', id: job.id, mime: job.blob.type, size: job.blob.size, name: fileName(job) });
        for (let offset = 0; offset < job.blob.size; offset += CHUNK) {
            if (!viewers.has(viewer)) return;
            while (link.bufferedAmount > 4 * CHUNK) await sleep(10);
            const bytes = new Uint8Array(await job.blob.slice(offset, offset + CHUNK).arrayBuffer());
            frame(viewer, BINARY, packBinary({ id: job.id, offset }, bytes));
        }
        sendText(viewer, { type: 'result-end', id: job.id });
    }

    const fileName = job => `${job.name}.${job.meta.format || 'png'}`;

    // --- the view: the player element at the job's view size, scaled into the space right of the panel ---
    const element = hooks.element;
    let viewW = 960, viewH = 540;
    function place(w = viewW, h = viewH) {
        viewW = Math.max(16, Math.round(w || viewW));
        viewH = Math.max(16, Math.round(h || viewH));
        const areaW = Math.max(64, window.innerWidth - PANEL_PX - 32), areaH = Math.max(64, window.innerHeight - 32);
        const fit = Math.min(areaW / viewW, areaH / viewH);
        Object.assign(element.style, {
            position: 'fixed', inset: 'auto', left: `${PANEL_PX + 16 + (areaW - viewW * fit) / 2}px`, top: `${16 + (areaH - viewH * fit) / 2}px`,
            width: `${viewW}px`, height: `${viewH}px`, transform: `scale(${fit})`, transformOrigin: '0 0',
        });
        window.dispatchEvent(new Event('resize'));   // (the app's view follows the window's resize event)
    }
    window.addEventListener('resize', e => { if (e.isTrusted) place(); });
    place();

    // --- panel ---
    const panel = el('div', 'fixed inset-y-0 left-0 z-50 flex flex-col gap-3 overflow-y-auto bg-black/60 p-4 text-xs text-white/90 backdrop-blur');
    panel.style.width = `${PANEL_PX}px`;
    layerFor().append(panel);
    let queued = false;
    function changed() {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => { queued = false; draw(); });
    }
    const section = title => { const s = el('div', 'flex flex-col gap-1'); s.append(el('div', 'mt-1 font-medium text-white/70', title)); panel.append(s); return s; };
    const row = (color, name, detail, state, ...extra) => {
        const r = el('div', 'flex items-center gap-2 rounded bg-white/5 px-2 py-1');
        const dot = el('span', 'size-2.5 shrink-0 rounded-full');
        dot.style.background = color;
        const text = el('div', 'min-w-0 flex-1');
        text.append(el('div', 'truncate text-white', name), el('div', 'truncate text-white/40', detail));
        r.append(dot, text, el('span', 'shrink-0 text-white/60', state), ...extra);
        return r;
    };
    const jobState = job => job.state === 'queued' ? t('manager.state.queued', { n: job.position + 1 })
        : ['receiving', 'rendering', 'loading'].includes(job.state) && job.progress ? `${t(`manager.state.${job.state}`)} ${Math.round(job.progress * 100)} %`
        : t(`manager.state.${job.state}`);
    const jobDetail = job => [job.from, `${job.meta.width} × ${job.meta.height}`, (job.meta.format || 'png').toUpperCase(), `${job.meta.samples} spp`].filter(Boolean).join(' · ');
    function draw() {
        panel.replaceChildren();
        const head = el('div', 'flex flex-col gap-0.5');
        head.append(el('div', 'text-sm font-medium text-white', t('manager.title')), el('div', 'text-white/50', t('manager.address', { port: MANAGER_PORT })));
        panel.append(head);
        const nodes = section(t('manager.nodes'));
        const list = hooks.nodes();
        nodes.append(...(list.length ? list.map(n => row(n.color, n.name, n.detail, n.state)) : [el('div', 'text-white/40', t('manager.noNodes'))]));
        const waiting = section(t('manager.queue'));
        const active = [running, ...[...jobs.values()].filter(j => j.state === 'receiving'), ...queue].filter(Boolean);
        waiting.append(...(active.length ? active.map(job => {
            const cancel = el('button', SMALL, '✕');
            cancel.title = t('manager.cancel');
            cancel.onclick = () => onText(PANEL, { type: 'cancel', id: job.id });
            return row('#38bdf8', job.name, jobDetail(job), jobState(job), cancel);
        }) : [el('div', 'text-white/40', t('manager.empty'))]));
        const done = section(t('manager.done'));
        done.append(...(results.length ? results.map(job => {
            const save = el('button', SMALL, t('manager.download'));
            save.onclick = () => {
                const a = document.createElement('a');
                a.href = URL.createObjectURL(job.blob);
                a.download = fileName(job);
                a.click();
                setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            };
            const when = new Date(job.at).toLocaleTimeString();
            return row('#a3e635', job.name, `${when} · ${jobDetail(job)} · ${formatSize(job.blob.size)} · ${(job.ms / 1000).toFixed(1)} s`, '', save);
        }) : [el('div', 'text-white/40', t('manager.none'))]));
        panel.append(el('div', 'mt-auto text-white/40', t('manager.hint')));
    }
    draw();
    setInterval(changed, 1000);   // (nodes come and go)
    return { refresh: changed };
}
