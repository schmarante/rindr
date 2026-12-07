// The render manager's page (RINDR-Render.exe --manager opens RINDR with ?manager – docs/distributed.md
// "Render-Manager"): it brokers the render nodes its program finds (farm.watch – clients/windows/native/farm.h) to the
// viewers that connect (manager-protocol.js; their messages come through the program's channel "relay" –
// clients/windows/native/manager.h): the node list to every viewer, a viewer's offer to a node (farm.pair – the
// program carries it there, the node's page answers), the answer back. It renders nothing itself; the panel shows the
// nodes (free, with which viewer, busy) and the viewers with the progress of their jobs.
import { WindowLink } from '../native/window-link.js';
import { MANAGER_PORT } from './manager-protocol.js';
import { t } from '../i18n.js';
import { layerFor } from '../shadow-dom.js';

const OPEN = 0, TEXT = 1, CLOSE = 3;   // the program's frames (manager.h; binary ones are not used)
const PAIR_MS = 90000;
const enc = new TextEncoder(), dec = new TextDecoder();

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

    const viewers = new Map();   // id → { id, address, origin, progress: { done, total } | null }
    let nodes = [];              // the program's list: { id, name, gpu, rt, address, locked, busy }
    const usedBy = new Map();    // node id → { viewer, at, pairing } it was paired with or is being paired with (reserved)
    const pending = new Map();   // the program's pairing requests: req → (reply) => void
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
    // (a node paired or being paired counts as busy here at once – its own busy flag comes only with the next search)
    const nodeList = () => nodes.map(n => ({ id: n.id, name: n.name, gpu: n.gpu, rt: n.rt, address: n.address, locked: n.locked,
        busy: !!n.busy || usedBy.has(n.id), user: usedBy.has(n.id) ? viewers.get(usedBy.get(n.id).viewer)?.address || '' : '' }));
    const listChanged = () => { const list = nodeList(); for (const id of viewers.keys()) send(id, { type: 'nodes', nodes: list }); changed(); };

    link.onmessage = ({ data }) => {
        const u8 = new Uint8Array(data);
        if (u8.byteLength < 5) return;
        const viewer = new DataView(data).getUint32(0, true);
        const kind = u8[4];
        try {
            if (kind === OPEN) {
                viewers.set(viewer, { id: viewer, progress: null, ...JSON.parse(dec.decode(u8.subarray(5))) });
                send(viewer, { type: 'welcome', name: hooks.name, nodes: nodeList() });
            } else if (kind === CLOSE) {
                viewers.delete(viewer);
                for (const [node, u] of usedBy) if (u.viewer === viewer) usedBy.delete(node);
                listChanged();
            } else if (kind === TEXT) onText(viewer, JSON.parse(dec.decode(u8.subarray(5))));
        } catch (err) { console.warn('[Manager] message:', err); }
        changed();
    };

    function onText(viewer, m) {
        if (m.type === 'pair') {
            const node = nodes.find(n => n.id === m.node);
            if (!node) { send(viewer, { type: 'paired', req: m.req, error: 'gone' }); return; }
            // one viewer per node: reserved from the request on (two viewers asking at once got the same node)
            if (node.busy || usedBy.has(node.id)) { send(viewer, { type: 'paired', req: m.req, error: 'busy' }); return; }
            usedBy.set(node.id, { viewer, at: performance.now(), pairing: true });
            listChanged();
            const id = ++req;
            const timer = setTimeout(() => pending.get(id)?.({ error: 'timeout' }), PAIR_MS);
            pending.set(id, r => {
                clearTimeout(timer);
                pending.delete(id);
                if (r.error) { usedBy.delete(node.id); listChanged(); }
                else usedBy.set(node.id, { viewer, at: performance.now(), pairing: false });
                send(viewer, { type: 'paired', req: m.req, ...(r.error ? { error: r.error } : { answer: r.answer }) });
                changed();
            });
            wv.postMessage({ op: 'farm.pair', req: id, address: node.address, offer: m.offer });
        } else if (m.type === 'progress') {
            const v = viewers.get(viewer);
            if (v) v.progress = m.done >= 0 ? { done: m.done, total: m.total } : null;
        }
    }

    // the nodes the program finds (every few seconds; busy: working for a viewer)
    wv.addEventListener('message', e => {
        const m = e.data;
        if (m?.op === 'farm.nodes') {
            nodes = m.nodes || [];
            // a node free again (its busy flag gone – some seconds after pairing, so it had time to say busy): released
            for (const [id, u] of usedBy) {
                const n = nodes.find(x => x.id === id);
                if (!n || (!u.pairing && !n.busy && performance.now() - u.at > 10000)) usedBy.delete(id);
            }
            listChanged();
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
    const row = (color, name, detail, state) => {
        const r = el('div', 'flex items-center gap-3 rounded bg-white/5 px-3 py-1.5');
        const dot = el('span', 'size-2.5 shrink-0 rounded-full');
        dot.style.background = color;
        const text = el('div', 'min-w-0 flex-1');
        text.append(el('div', 'truncate text-white', name), el('div', 'truncate text-xs text-white/40', detail));
        r.append(dot, text, el('span', 'shrink-0 text-white/60', state));
        return r;
    };
    function draw() {
        panel.replaceChildren();
        const head = el('div', 'flex max-w-3xl flex-col gap-0.5');
        head.append(el('div', 'text-base font-medium text-white', t('manager.title')), el('div', 'text-white/50', t('manager.address', { port: MANAGER_PORT })));
        panel.append(head);
        const list = nodeList();
        const ns = section(t('manager.nodes'));
        ns.append(...(list.length ? list.map(n => row(n.busy ? (n.user ? '#38bdf8' : '#f59e0b') : '#a3e635', n.name,
            [n.gpu, n.rt ? t('setup.distributed.node.rt') : '', n.address].filter(Boolean).join(' · '),
            n.busy ? (n.user ? t('manager.nodeUsedBy', { viewer: n.user }) : t('manager.nodeBusy')) : t('manager.nodeFree')))
            : [el('div', 'text-white/40', t('manager.noNodes'))]));
        const vs = section(t('manager.viewers'));
        vs.append(...(viewers.size ? [...viewers.values()].map(v => {
            const used = [...usedBy.values()].filter(u => u.viewer === v.id).length;
            const state = v.progress ? t('manager.viewerRendering', { percent: Math.round((v.progress.done / Math.max(1, v.progress.total)) * 100) }) : t('manager.viewerIdle');
            return row('#38bdf8', v.address || '?', [v.origin, t('manager.viewerNodes', { count: used })].filter(Boolean).join(' · '), state);
        }) : [el('div', 'text-white/40', t('manager.noViewers'))]));
        panel.append(el('div', 'mt-auto max-w-3xl text-xs text-white/40', t('manager.hint')));
    }
    draw();
    return { refresh: changed };
}
