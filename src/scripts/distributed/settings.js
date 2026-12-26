// Settings page "Distributed Rendering" (setup menu) and the status page of a render client
// (notes/distributed.md).
import { layerFor } from '../shadow-dom.js';
import { t } from '../i18n.js';
import { INPUT } from '../ui-controls.js';
import { LOCAL_ID, CLIENT_COLORS } from './master.js';
import { createOffer, rtcSupported } from './rtc.js';
import { nativeHost } from '../native/host.js';

const el = (tag, cls = '', text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
};

export const BUCKET_OPTIONS = [64, 128, 256];
const TEXT = INPUT.replace('text-right tabular-nums', 'text-left');
const SMALL_BUTTON = 'shrink-0 rounded bg-white/10 px-2 py-0.5 text-white hover:bg-white/20 disabled:opacity-40';

/** copy a text, the button says so for a moment */
function copyButton(getText) {
    const b = el('button', SMALL_BUTTON, t('setup.distributed.copy'));
    b.type = 'button';
    b.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(getText()); } catch { return; }
        b.textContent = t('setup.distributed.copied');
        setTimeout(() => { b.textContent = t('setup.distributed.copy'); }, 1500);
    });
    return b;
}

/**
 * Pairing with a computer in the network (rtc.js): link with the offer for the render computer, field for its answer
 * code. pair.create() makes the offer, its accept(answer) connects the render computer.
 */
function pairingBox(section, pair) {
    const box = el('div', 'mt-2 flex flex-col gap-1.5 rounded bg-white/5 p-2');
    box.hidden = true;
    const link = el('input', TEXT);
    Object.assign(link, { readOnly: true, spellcheck: false });
    const answer = el('input', TEXT);
    Object.assign(answer, { type: 'text', autocomplete: 'off', spellcheck: false, placeholder: t('setup.distributed.answerPlaceholder') });
    const connect = el('button', SMALL_BUTTON, t('setup.distributed.connect'));
    connect.type = 'button';
    const status = el('div', 'text-white/60');
    const row = (...nodes) => { const r = el('div', 'flex items-center gap-1.5'); r.append(...nodes); return r; };
    const steps = el('div', 'flex flex-col gap-1.5');
    steps.append(el('div', 'text-white/70', t('setup.distributed.pairStep1')), row(link, copyButton(() => link.value)),
        el('div', 'mt-1 text-white/70', t('setup.distributed.pairStep2')), row(answer, connect));
    box.append(steps, status);
    section.append(box);

    let offer = null;
    const setStatus = (text, tone = 'text-white/60') => { status.textContent = text; status.className = tone; };
    async function start() {
        offer?.close();
        offer = null;
        box.hidden = steps.hidden = false;
        link.value = answer.value = '';
        connect.disabled = true;
        setStatus(t('setup.distributed.pairCreating'));
        try {
            const o = await pair.create();
            offer = o;
            link.value = `${location.origin}${location.pathname}?render-client#pair=${o.code}`;
            connect.disabled = false;
            setStatus(t('setup.distributed.pairWaiting'));
        } catch (err) {
            setStatus(t('setup.distributed.pairFailed', { message: err?.message || err }), 'text-red-300');
        }
    }
    async function accept() {
        const o = offer;
        if (!o || !answer.value.trim()) return;
        connect.disabled = true;
        setStatus(t('setup.distributed.pairConnecting'));
        try {
            await o.accept(answer.value);
            offer = null;
            link.value = answer.value = '';
            steps.hidden = true;
            setStatus(t('setup.distributed.pairDone'), 'text-emerald-300');
        } catch (err) {
            if (err?.message === 'timeout') {
                o.close();
                offer = null;
                setStatus(t('setup.distributed.pairTimeout'), 'text-red-300');
            } else {
                connect.disabled = false;   // a broken code: try again with the same link
                setStatus(t('setup.distributed.pairBadCode'), 'text-red-300');
            }
        }
    }
    connect.addEventListener('click', accept);
    answer.addEventListener('keydown', e => { if (e.key === 'Enter') accept(); });
    return { start };
}

/**
 * In a window of RINDR-Render.exe: this computer as a render computer for another – its pairing link pasted here, the
 * program opens the matching window (engine of a remote 3D window or render client), which shows the answer code
 * (clients/windows/rindr-render.cpp, op 'open'). Not in a browser: there the link is opened in a tab of its own.
 */
function serveBox(section) {
    const wv = nativeHost();
    if (!wv) return;
    section.heading(t('setup.distributed.serve'));
    const link = el('input', TEXT);
    Object.assign(link, { type: 'text', autocomplete: 'off', spellcheck: false, placeholder: t('setup.distributed.servePlaceholder') });
    const open = el('button', SMALL_BUTTON, t('setup.distributed.serveOpen'));
    open.type = 'button';
    const row = el('div', 'flex items-center gap-1.5');
    row.append(link, open);
    const status = el('div', 'text-white/60');
    section.append(row, status);
    section.hint(t('setup.distributed.serveHint'));
    let req = 0;
    const setStatus = (key, tone) => { status.textContent = key ? t(key) : ''; status.className = tone; };
    wv.addEventListener('message', e => {
        const m = e.data;
        if (m?.op !== 'opened' || m.req !== req) return;
        if (m.error) setStatus('setup.distributed.serveInvalid', 'text-red-300');
        else { link.value = ''; setStatus('setup.distributed.serveOpened', 'text-emerald-300'); }
    });
    const send = () => {
        const url = link.value.trim();
        if (!url) return;
        // (checked by the program too – the same rule)
        if (!/#pair=/.test(url) || !/[?&](engine|render-client)/.test(url)) { setStatus('setup.distributed.serveInvalid', 'text-red-300'); return; }
        wv.postMessage({ op: 'open', req: ++req, url });
    };
    open.addEventListener('click', send);
    link.addEventListener('keydown', e => { if (e.key === 'Enter') send(); });
}

/** pairing on this page: the offer's channel becomes a client of the master here */
function localPair(addPeer) {
    return {
        async create() {
            const o = await createOffer();
            return { code: o.code, accept: async answer => addPeer(await o.accept(answer)), close: () => o.close() };
        },
    };
}

/**
 * @param section  setup menu section
 * @param {{ master, settings: { renderLocal, bucket }, save: () => void, cancel: () => void,
 *   openClient?: () => void, addPeer: (channel: RTCDataChannel) => void,
 *   pair?: { create(): Promise<{ code, accept(answer): Promise<void>, close() }> } }} api
 *   pair: pairing made elsewhere (the engine of a remote 3D window holds the connection); otherwise here, its channel
 *   to addPeer; openClient: none – no button (a render client tab reaches a master in this browser only); remote: the
 *   master is the engine of a remote 3D window – its own buckets are the render computer's, not this computer's;
 *   farm: render nodes in the network (farm.js createFarm) – listed with their state, paired automatically or by a click;
 *   settings.manager: the render manager's address (not on a remote UI)
 * @returns {{ refresh: () => void }}
 */
export function buildDistributedSection(section, api) {
    const { master, settings } = api;
    section.hint(t('setup.distributed.hint'));
    section.heading(t('setup.distributed.clients'));
    const list = el('div', 'flex flex-col gap-1');
    section.append(list);
    if (rtcSupported()) {
        let pairing = null;
        section.button(t('setup.distributed.pair'), () => pairing.start());
        section.hint(t('setup.distributed.pairHint'));
        pairing = pairingBox(section, api.pair ?? localPair(api.addPeer));
    }
    if (api.openClient) section.button(t('setup.distributed.openClient'), api.openClient);
    serveBox(section);
    // render nodes in the network (farm.js – only in a window of RINDR-Render.exe): found by its program, paired without links
    const farmList = api.farm ? el('div', 'flex flex-col gap-1') : null;
    if (api.farm) {
        section.heading(t('setup.distributed.found'));
        section.toggle(t('setup.distributed.foundAuto'), () => api.farm.auto, v => { api.farm.auto = v; refresh(); });
        section.append(farmList);
    }
    // the render manager (notes/distributed.md "Render manager"): its address – the render window sends its jobs there
    if (!api.remote) {
        section.heading(t('setup.distributed.manager'));
        const address = el('input', TEXT);
        Object.assign(address, { type: 'text', autocomplete: 'off', spellcheck: false, placeholder: t('setup.distributed.managerPlaceholder'), value: settings.manager || '' });
        address.addEventListener('change', () => { settings.manager = address.value.trim(); api.save(); });
        section.append(address);
        section.hint(t('setup.distributed.managerHint'));
    }
    section.heading(t('setup.distributed.job'));
    section.toggle(t(api.remote ? 'setup.distributed.renderLocalRemote' : 'setup.distributed.renderLocal'), () => settings.renderLocal, v => { settings.renderLocal = v; master.setRenderLocal(v); api.save(); refresh(); });
    section.select(t('setup.distributed.bucketSize'), BUCKET_OPTIONS.map(n => ({ label: `${n} × ${n} px`, value: String(n) })),
        () => String(settings.bucket), v => { settings.bucket = Number(v); api.save(); });
    section.hint(t('setup.distributed.startHint'));
    const cancel = section.button(t('setup.distributed.cancel'), api.cancel);
    const status = el('div', 'mt-1 text-white/60');
    section.append(status);

    const row = (color, name, detail, state) => {
        const r = el('div', 'flex items-center gap-2 rounded bg-white/5 px-2 py-1');
        const dot = el('span', 'size-2.5 shrink-0 rounded-full');
        dot.style.background = color;
        const text = el('div', 'min-w-0 flex-1');
        text.append(el('div', 'truncate text-white', name), el('div', 'truncate text-white/40', detail));
        r.append(dot, text, el('span', 'shrink-0 text-white/60', state));
        return r;
    };
    function refresh() {
        const job = master.job;
        const rows = [];
        if (settings.renderLocal) {
            const busy = job && !job.finished && [...job.pending.values()].some(p => p.client === LOCAL_ID);
            const done = job?.perClient.get(LOCAL_ID) || 0;
            rows.push(row(CLIENT_COLORS[0], t(api.remote ? 'setup.distributed.renderComputer' : 'setup.distributed.thisComputer'), t('setup.distributed.buckets', { count: done }),
                busy ? t('setup.distributed.state.rendering') : t('setup.distributed.state.ready')));
        }
        for (const c of master.list()) {
            const state = !c.online ? 'lost' : c.busyOther ? 'other' : c.error ? 'error' : c.bucket ? 'rendering'
                : job && !job.finished && c.sceneId !== job.sceneId ? 'loading' : 'ready';
            const done = job?.perClient.get(c.id) || 0;
            rows.push(row(c.color, c.name || c.id, [c.gpu, t('setup.distributed.buckets', { count: done })].filter(Boolean).join(' · '),
                t(`setup.distributed.state.${state}`)));
        }
        if (!master.clients.size) rows.push(el('div', 'text-white/40', t('setup.distributed.none')));
        list.replaceChildren(...rows);
        if (farmList) {
            const nodes = api.farm.list();
            farmList.replaceChildren(...(nodes.length ? nodes.map(n => {
                const state = n.state === 'failed' ? t('setup.distributed.node.failed', { message: t(`setup.distributed.node.error.${n.error}`, { message: n.error }) })
                    : n.busy && n.state !== 'connected' ? t('setup.distributed.node.busy') : t(`setup.distributed.node.${n.state}`);
                const r = row('#64748b', n.name, [n.gpu, n.rt ? t('setup.distributed.node.rt') : '', n.address].filter(Boolean).join(' · '), state);
                if (n.state === 'found' || n.state === 'failed') {
                    const b = el('button', SMALL_BUTTON, t('setup.distributed.connect'));
                    b.type = 'button';
                    b.addEventListener('click', () => api.farm.connect(n));
                    r.append(b);
                }
                return r;
            }) : [el('div', 'text-white/40', t('setup.distributed.foundNone'))]));
        }
        const running = master.running;
        cancel.enable(running);
        status.textContent = running ? t('setup.distributed.progress', { done: job.done, total: job.total })
            : api.lastResult ?? '';
    }
    refresh();
    return { refresh };
}

/** full page of a render client: who it is, whom it works for, what it renders; while pairing its answer code */
export function clientView(name, gpu) {
    const page = el('div', 'fixed inset-0 z-50 flex items-center justify-center bg-[#171717] text-sm text-white');
    const box = el('div', 'w-96 max-w-[calc(100cqw-2rem)] rounded-lg bg-black/60 p-4 backdrop-blur');
    const title = el('div', 'mb-1 font-medium', t('distributed.client.title'));
    const who = el('div', 'mb-3 text-white/50', [name, gpu].filter(Boolean).join(' · '));
    const state = el('div', 'text-white/80');
    const bar = el('div', 'mt-2 h-1 overflow-hidden rounded bg-white/10');
    const fill = el('div', 'h-full bg-sky-400 transition-[width]');
    fill.style.width = '0%';
    bar.append(fill);
    const count = el('div', 'mt-2 text-white/40');
    // pairing with a master in the network: the answer code to bring back to it
    const pair = el('div', 'mt-3 flex flex-col gap-1.5');
    pair.hidden = true;
    const code = el('textarea', `${TEXT} h-16 resize-none break-all font-mono text-xs`);
    Object.assign(code, { readOnly: true, spellcheck: false });
    code.addEventListener('focus', () => code.select());
    pair.append(el('div', 'text-white/70', t('distributed.client.answerLabel')), code, copyButton(() => code.value));
    box.append(title, who, state, bar, count, pair);
    page.append(box);
    layerFor().append(page);
    return {
        update({ state: s, bucket, frame, progress = 0, done = 0, message, size = '' }) {
            state.textContent = t(`distributed.client.${s}`, { id: bucket?.id ?? '', frame: frame != null ? frame + 1 : '', message: message || '', percent: Math.round(progress * 100), size });
            fill.style.width = s === 'rendering' || s === 'receiving' || s === 'frame' ? `${Math.round(progress * 100)}%` : '0%';
            count.textContent = t('setup.distributed.buckets', { count: done });
        },
        showAnswer(text) {
            code.value = text;
            pair.hidden = !text;
        },
    };
}
