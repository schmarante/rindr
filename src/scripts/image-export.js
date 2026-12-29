// Render window (teapot in the bottom bar – image export and distributed rendering in one, user's wish): the current
// view path traced as PNG – optionally with a transparent background that keeps the ground shadow – or as JPG, at a
// picture size (export-size.js: the view's, Full HD, 4K UHD, 8K, the file's output aspect, an own width × height – up to
// ctx.maxSize() px on the long edge; another aspect than the view's: a frame over the view shows what the picture holds
// while the window is open), with a chosen number of samples. Here: waits for the finished (denoised) image like the AI button. Distributed: the buckets go to
// the render clients (notes/distributed.md) – the window closes so the labelled buckets can be watched, status and ✕
// bottom left, the file is saved when the image is done. Panel style like the other windows, no darkening.
// The image itself comes from the viewer (ctx.exportImage → canvas; transparency: exportImage/composeMatte in viewer.js;
// ctx.distributed.render). EXR/PSD: one layer per light pass – ctx.renderPasses renders them and returns the file; with it
// the transparent PNG too (one render, alpha from the transparency pass). Every file is saved here.
import { eventTarget, layerFor } from './shadow-dom.js';
import { t, getLocale } from './i18n.js';
import { dialogOpen } from './dialog.js';
import { icon } from './icons.js';
import { IMAGE_EXPORT } from './config.js';
import { INPUT, SELECT, draggable, fmt } from './ui-controls.js';
import { SIZE_PRESETS, fitSize, sizeForAspect, fitFrame, aspectLabel } from './export-size.js';

const BTN = 'rounded px-3 py-1 outline-none transition-colors';
const ICON_CLOSE = icon('close', 'size-3.5');

/**
 * @param {{ exportImage(transparent: boolean, onProgress: (text: string, p: number) => void, isOpen: () => boolean): Promise<HTMLCanvasElement|Blob>,
 *           getName(): string, getSize(): { width: number, height: number }, maxSize(): number, samples(): number,
 *           fileAspect?(): number|null, viewElement?(): HTMLElement|null, releaseHeld?(): void,
 *           distributed?: { ready(): { clients: number, local: boolean }, render(size, samples, transparent): Promise<HTMLCanvasElement|Blob>,
 *           manage(): void },
 *           manager?: { address(): string, attach(onStatus, signal): Promise<handle>, render(handle, settings): Promise<Blob>, detach(handle): void,
 *             animation(): { clips, clip, duration, time } | null, submitAnimation(settings, onStatus, signal, detach): Promise<Blob|null> } }} ctx
 *   manager: the render manager (notes/distributed.md "Render manager") – its address (empty: none set); attach pairs its
 *   free render nodes with this viewer (a handle for this render), render renders distributed ({ size, samples,
 *   format, transparent, local }), detach releases the nodes; animation/submitAnimation: an animation as whole pictures on
 *   the manager's nodes ({ from, to, fps, size, … } – the zip back, null when sent to the background)
 *   exportImage(transparent, onProgress, isOpen, size, samples); size everywhere: the picture's pixels { width, height }
 *   getSize: the view's canvas pixels; fileAspect: the output aspect of the file's camera (null: none); viewElement: the
 *   3D view's element (the frame overlay goes in there, under the panels – none without)
 */
export const SAMPLE_CHOICES = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096];

export function createImageExport(ctx) {
    const state = { format: 'png', transparent: true, samples: 0, distributed: false, onManager: true, managerLocal: true, busy: false,
        kind: 'image', anim: { from: 0, to: null, fps: 25 },   // kind: a picture or an animation (the manager's whole pictures)
        // the picture's size: a preset (view, fullhd, uhd, 8k, file) or custom (width × height, lock: the aspect kept)
        size: { preset: 'view', width: 1920, height: 1080, lock: true } };
    const FPS = [12, 24, 25, 30, 50, 60];
    let managerJob = null;   // { abort: AbortController } while the manager's nodes are paired
    // on the render manager (address set, chosen): it renders every format there
    const managerOn = () => !!ctx.manager?.address() && state.onManager;
    const layered = () => (!!ctx.renderPasses || managerOn()) && (state.format === 'exr' || state.format === 'psd');
    // an animation job: the manager set and the scene animated
    const animation = () => (managerOn() ? ctx.manager.animation?.() ?? null : null);
    const animating = () => state.kind === 'animation' && !!animation();
    const frameCount = () => Math.max(1, Math.floor((state.anim.to - state.anim.from) * state.anim.fps + 1e-6) + 1);
    const root = document.createElement('div');
    root.className = 'pointer-events-none fixed inset-0 z-40 flex items-center justify-center p-4 text-xs text-white/90';
    root.hidden = true;
    (ctx.layer ?? layerFor()).append(root);   // the player's layer (ctx.layer – several players on a page)
    // the picture's frame over the view while the window is open (another aspect than the view's): outside darkened – in the
    // 3D view's element, under the panels
    const frame = document.createElement('div');
    frame.className = 'pointer-events-none absolute inset-0 overflow-hidden';
    frame.dataset.part = 'export-frame';
    frame.hidden = true;
    const frameBox = document.createElement('div');
    frameBox.className = 'absolute outline outline-1 outline-white/70 shadow-[0_0_0_100vmax_rgba(0,0,0,0.45)]';
    frame.append(frameBox);
    const sizeChoices = () => {
        const view = ctx.getSize(), max = ctx.maxSize(), fileAspect = ctx.fileAspect?.() ?? null;
        const list = [{ id: 'view', ...view }, ...SIZE_PRESETS.map(p => ({ ...p }))];
        if (fileAspect > 0) list.push({ id: 'file', ...sizeForAspect(fileAspect, max) });
        return { view, max, list };
    };
    // the picture's pixels as chosen (a preset beyond the GPU's limit or a file aspect gone: the view's)
    function chosenSize(choices = sizeChoices()) {
        const { view, max, list } = choices;
        if (state.size.preset === 'custom') return fitSize(state.size.width, state.size.height, max);
        const p = list.find(x => x.id === state.size.preset);
        if (!p || (p.id !== 'view' && Math.max(p.width, p.height) > max)) { state.size.preset = 'view'; return { ...view }; }
        return { width: p.width, height: p.height };
    }
    function placeFrame() {
        const view = !root.hidden && ctx.viewElement?.();
        const w = view?.clientWidth, h = view?.clientHeight;
        const size = w && h && chosenSize();
        if (!size || Math.abs((size.width / size.height) / (w / h) - 1) < 2e-3) { frame.hidden = true; return; }
        if (frame.parentNode !== view) view.append(frame);
        ctx.releaseHeld?.();   // a picture of the last render still shown (its own aspect): the view under the frame again
        const f = fitFrame(w, h, size.width / size.height);
        Object.assign(frameBox.style, { left: `${f.x}px`, top: `${f.y}px`, width: `${f.w}px`, height: `${f.h}px` });
        frame.hidden = false;
    }
    window.addEventListener('resize', () => { if (!root.hidden) placeFrame(); }, { signal: ctx.signal });

    const close = () => {
        managerJob?.abort.abort();   // (pairing with the manager's nodes stops – they are released)
        managerJob = null;
        root.hidden = true;
        frame.hidden = true;
        state.busy = false;
    };
    document.addEventListener('pointerdown', e => {
        if (root.hidden || dialogOpen(root) || managerJob) return;   // (pairing with the manager's nodes: only Cancel/Esc end it)
        if (!root.firstElementChild?.contains(eventTarget(e))) close();
    }, { capture: true, signal: ctx.signal });
    window.addEventListener('keydown', e => { if (e.key === 'Escape' && !root.hidden && !dialogOpen(root)) { e.stopPropagation(); close(); } }, { capture: true, signal: ctx.signal });

    function render(progress = null) {
        const panel = document.createElement('div');
        panel.className = 'pointer-events-auto w-[min(22rem,100%)] overflow-hidden rounded-lg bg-black/60 shadow-2xl backdrop-blur-sm';
        const head = document.createElement('div');
        head.className = 'flex items-center gap-2 border-b border-white/10 px-4 py-2.5';
        const title = document.createElement('span');
        title.className = 'flex-1 font-medium';
        title.textContent = t('imageExport.title');
        const dist = ctx.distributed?.ready() ?? { clients: 0, local: true };
        if (state.distributed && !dist.clients) state.distributed = false;   // the clients went away
        const x = document.createElement('button');
        x.className = 'text-white/50 hover:text-white';
        x.innerHTML = ICON_CLOSE;
        x.title = t('setup.close');
        x.onclick = close;
        head.append(title, x);

        const body = document.createElement('div');
        body.className = 'flex flex-col gap-2.5 px-4 py-3';
        // a picture or the animation (as whole pictures on the render manager's nodes)
        const anim = animation();
        if (anim) {
            if (state.anim.to == null || state.anim.to > anim.duration) state.anim.to = anim.duration;
            if (state.anim.from > state.anim.to) state.anim.from = 0;
            const kinds = document.createElement('div');
            kinds.className = 'flex gap-1';
            for (const k of ['image', 'animation']) {
                const b = document.createElement('button');
                b.className = `${BTN} ${state.kind === k ? 'bg-sky-500/40 text-white' : 'bg-white/10 text-white/80 hover:bg-white/20'}`;
                b.textContent = t(`imageExport.kind.${k}`);
                b.disabled = state.busy;
                b.onclick = () => { state.kind = k; if (k === 'animation' && (state.format === 'exr' || state.format === 'psd')) state.format = 'png'; render(); };
                kinds.append(b);
            }
            body.append(row(t('imageExport.kind.label'), kinds));
        } else state.kind = 'image';
        // format
        const formats = document.createElement('div');
        formats.className = 'flex gap-1';
        if (!ctx.renderPasses && !managerOn() && (state.format === 'exr' || state.format === 'psd')) state.format = 'png';
        for (const f of (ctx.renderPasses || managerOn()) && !animating() ? ['png', 'jpg', 'exr', 'psd'] : ['png', 'jpg']) {
            const b = document.createElement('button');
            b.className = `${BTN} ${state.format === f ? 'bg-sky-500/40 text-white' : 'bg-white/10 text-white/80 hover:bg-white/20'}`;
            b.textContent = f.toUpperCase();
            b.disabled = state.busy;
            b.onclick = () => { state.format = f; render(); };
            formats.append(b);
        }
        body.append(row(t('imageExport.format'), formats));
        // EXR/PSD: what the layers are
        if (layered()) {
            const hint = document.createElement('div');
            hint.className = 'text-white/40';
            hint.textContent = t('imageExport.passesLayered');
            body.append(hint);
        }
        // transparent background (PNG) – also distributed (two distributed passes in front of different backgrounds)
        if (state.format === 'png') {
            const label = document.createElement('label');
            label.className = 'flex cursor-pointer items-start gap-2';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.className = 'mt-0.5 accent-sky-400';
            box.checked = state.transparent;
            box.disabled = state.busy;
            box.onchange = () => { state.transparent = box.checked; render(); };
            const text = document.createElement('span');
            text.append(t('imageExport.transparent'));
            const hint = document.createElement('div');
            hint.className = 'text-white/40';
            hint.textContent = t(ctx.renderPasses || managerOn() ? 'imageExport.transparentHintPasses' : 'imageExport.transparentHint');
            text.append(hint);
            label.append(box, text);
            body.append(label);
        }
        // size: the view's, a preset, the file's output aspect or an own width × height (only what the GPU can hold)
        const choices = sizeChoices();
        const chosen = chosenSize(choices);
        const sizeSelect = document.createElement('select');
        sizeSelect.className = `${SELECT} flex-1`;
        sizeSelect.title = t('imageExport.sizeTitle');
        for (const c of choices.list) {
            const name = t(`imageExport.preset.${c.id}`, { aspect: aspectLabel(c.width, c.height, getLocale()) });
            const o = new Option(t('imageExport.preset.option', { name, width: c.width, height: c.height }), c.id);
            o.disabled = c.id !== 'view' && Math.max(c.width, c.height) > choices.max;
            if (o.disabled) o.title = t('imageExport.tooLarge', { max: choices.max });
            sizeSelect.append(o);
        }
        sizeSelect.append(new Option(t('imageExport.preset.custom'), 'custom'));
        for (const o of sizeSelect.options) o.className = 'bg-neutral-900';
        sizeSelect.value = state.size.preset;
        sizeSelect.disabled = state.busy;
        sizeSelect.onchange = () => {
            // an own size starts from the one chosen before
            if (sizeSelect.value === 'custom') Object.assign(state.size, chosenSize());
            state.size.preset = sizeSelect.value;
            render();
        };
        body.append(row(t('imageExport.sizeLabel'), sizeSelect));
        if (state.size.preset === 'custom') {
            const custom = document.createElement('div');
            custom.className = 'ml-[5.75rem] flex items-center gap-1.5';
            const ratio = () => state.size.width / state.size.height;
            const field = key => {
                const input = document.createElement('input');
                input.className = `${INPUT} w-20`;
                input.type = 'number';
                input.min = '16';
                input.max = String(choices.max);
                input.step = '1';
                input.title = t(`imageExport.${key}`);
                input.value = String(state.size[key]);
                input.disabled = state.busy;
                const apply = v => {
                    const r = ratio();
                    const n = Math.round(Math.min(choices.max, Math.max(16, Number(v) || 16)));
                    state.size[key] = n;
                    if (state.size.lock) {
                        const other = key === 'width' ? 'height' : 'width';
                        state.size[other] = Math.round(Math.min(choices.max, Math.max(16, key === 'width' ? n / r : n * r)));
                    }
                    for (const [k, el] of Object.entries(inputs)) if (el !== input || !dragging) el.value = String(state.size[k]);
                    info.textContent = sizeInfo();
                    placeFrame();
                };
                let dragging = false;
                input.onchange = () => apply(input.value);
                draggable(input, { perPixel: v => Math.max(1, v / 200), min: 16, max: choices.max, step: 1,
                    onStart: () => { dragging = true; }, onEnd: () => { dragging = false; }, onDrag: apply });
                return input;
            };
            const inputs = {};
            inputs.width = field('width');
            inputs.height = field('height');
            const lock = document.createElement('button');
            lock.className = `rounded p-1 ${state.size.lock ? 'text-sky-300' : 'text-white/50'} hover:bg-white/10`;
            lock.innerHTML = icon(state.size.lock ? 'lock' : 'lock-open', 'size-3.5');
            lock.title = t(state.size.lock ? 'imageExport.lockAspect' : 'imageExport.unlockAspect');
            lock.disabled = state.busy;
            lock.onclick = () => { state.size.lock = !state.size.lock; render(); };
            custom.append(inputs.width, document.createTextNode('×'), inputs.height, lock);
            body.append(custom);
        }
        const sizeInfo = () => {
            const s = chosenSize();
            return t('imageExport.sizeInfo', { width: s.width, height: s.height, aspect: aspectLabel(s.width, s.height, getLocale()) });
        };
        const info = document.createElement('div');
        info.className = 'text-white/50';
        info.textContent = sizeInfo();
        body.append(info);
        const view = choices.view;
        if (ctx.viewElement && Math.abs((chosen.width / chosen.height) / (view.width / view.height) - 1) >= 2e-3) {
            const hint = document.createElement('div');
            hint.className = 'text-white/40';
            hint.textContent = t('imageExport.frameHint');
            body.append(hint);
        }
        // samples per pixel (0 = as in the path tracing settings)
        const samples = document.createElement('select');
        samples.className = 'min-w-0 flex-1 cursor-pointer rounded bg-white/10 px-1.5 py-0.5 text-white outline-none focus:bg-white/20';
        samples.append(new Option(t('imageExport.samplesAsSet', { samples: ctx.samples() }), '0'));
        for (const n of SAMPLE_CHOICES) samples.append(new Option(String(n), String(n)));
        for (const o of samples.options) o.className = 'bg-neutral-900';
        samples.value = String(state.samples);
        samples.disabled = state.busy;
        samples.onchange = () => { state.samples = Number(samples.value); };
        body.append(row(t('imageExport.samples'), samples));
        // the animation's range: from – to (seconds) at fps
        if (animating()) {
            const time = (key, max) => {
                const input = document.createElement('input');
                input.className = `${INPUT} w-16`;
                input.type = 'number';
                input.step = '0.01';
                input.min = '0';
                input.max = String(anim.duration);
                input.value = fmt(state.anim[key]);
                input.disabled = state.busy;
                const apply = v => { state.anim[key] = Math.min(max(), Math.max(0, Number(v) || 0)); if (state.anim.from > state.anim.to) state.anim[key === 'from' ? 'to' : 'from'] = state.anim[key]; count.textContent = t('imageExport.frames', { count: frameCount() }); };
                input.onchange = () => { apply(input.value); render(); };
                draggable(input, { perPixel: () => 0.01, min: 0, max: anim.duration, onDrag: apply });
                return input;
            };
            const range = document.createElement('div');
            range.className = 'flex items-center gap-1.5';
            const fps = document.createElement('select');
            fps.className = `${SELECT} w-auto`;
            for (const n of FPS) fps.append(new Option(t('imageExport.fps', { fps: n }), String(n)));
            for (const o of fps.options) o.className = 'bg-neutral-900';
            fps.value = String(state.anim.fps);
            fps.disabled = state.busy;
            const count = document.createElement('span');
            count.className = 'text-white/50';
            count.textContent = t('imageExport.frames', { count: frameCount() });
            fps.onchange = () => { state.anim.fps = Number(fps.value); count.textContent = t('imageExport.frames', { count: frameCount() }); };
            range.append(time('from', () => anim.duration), document.createTextNode('–'), time('to', () => anim.duration), document.createTextNode('s'), fps);
            body.append(row(t('imageExport.range'), range), count);
        }
        // the render manager: the job goes there (its nodes render it), the picture comes back
        const managerAddress = ctx.manager?.address() || '';
        const onManager = managerOn();
        if (managerAddress) {
            const label = document.createElement('label');
            label.className = 'flex cursor-pointer items-start gap-2';
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.className = 'mt-0.5 accent-sky-400';
            box.checked = state.onManager;
            box.disabled = state.busy;
            box.onchange = () => { state.onManager = box.checked; render(); };
            const text = document.createElement('span');
            text.append(t('imageExport.manager'));
            const hint = document.createElement('div');
            hint.className = 'text-white/40';
            hint.textContent = t('imageExport.managerHint', { address: managerAddress });
            text.append(hint);
            label.append(box, text);
            body.append(label);
            if (onManager && !animating()) {
                const local = document.createElement('label');
                local.className = 'ml-6 flex cursor-pointer items-center gap-2';
                const lbox = document.createElement('input');
                lbox.type = 'checkbox';
                lbox.className = 'accent-sky-400';
                lbox.checked = state.managerLocal;
                lbox.disabled = state.busy;
                lbox.onchange = () => { state.managerLocal = lbox.checked; };
                local.append(lbox, t('imageExport.managerLocal'));
                body.append(local);
            }
        }
        // distributed rendering: on the render clients (and this computer, if it renders along)
        if (ctx.distributed && !onManager) {
            const label = document.createElement('label');
            label.className = `flex items-start gap-2 ${dist.clients ? 'cursor-pointer' : 'opacity-50'}`;
            const box = document.createElement('input');
            box.type = 'checkbox';
            box.className = 'mt-0.5 accent-sky-400';
            box.checked = state.distributed;
            box.disabled = state.busy || !dist.clients;
            box.onchange = () => { state.distributed = box.checked; render(); };
            const text = document.createElement('span');
            text.append(t('imageExport.distributed'));
            const hint = document.createElement('div');
            hint.className = 'text-white/40';
            hint.textContent = dist.clients
                ? t(dist.local ? 'imageExport.distributedClientsLocal' : 'imageExport.distributedClients', { count: dist.clients })
                : t('imageExport.distributedNone');
            const manage = document.createElement('button');
            manage.className = 'ml-1 text-sky-300 hover:underline';
            manage.textContent = t('imageExport.distributedManage');
            manage.onclick = e => { e.preventDefault(); close(); ctx.distributed.manage(); };
            hint.append(' ', manage);
            text.append(hint);
            label.append(box, text);
            body.append(label);
        }
        if (progress) {
            const p = document.createElement('div');
            p.className = 'text-sky-200';
            p.textContent = progress;
            body.append(p);
        }

        const foot = document.createElement('div');
        foot.className = 'flex justify-end gap-2 px-4 pb-3';
        const cancel = document.createElement('button');
        cancel.className = `${BTN} bg-white/10 text-white/80 hover:bg-white/20`;
        cancel.textContent = t('dialog.cancel');
        cancel.onclick = close;
        const go = document.createElement('button');
        go.className = `${BTN} bg-sky-500/80 text-white hover:bg-sky-500 disabled:opacity-50`;
        go.textContent = t('imageExport.export');
        go.disabled = state.busy;
        go.onclick = run;
        // an animation job on its way at the manager: the window may go, the job goes on (its zip waits there)
        if (managerJob?.detach && (managerJob.phase === 'queued' || managerJob.phase === 'rendering')) {
            const away = document.createElement('button');
            away.className = `${BTN} bg-white/10 text-white/80 hover:bg-white/20`;
            away.textContent = t('imageExport.background');
            away.onclick = () => { const job = managerJob; managerJob = null; job.detach.abort(); close(); };
            foot.append(away);
        }
        foot.append(cancel, go);

        panel.append(head, body, foot);
        root.replaceChildren(panel);
        placeFrame();
    }

    function row(label, control) {
        const r = document.createElement('div');
        r.className = 'flex items-center gap-3';
        const l = document.createElement('span');
        l.className = 'w-20 text-white/60';
        l.textContent = label;
        r.append(l, control);
        return r;
    }

    // the window gets out of the way: progress and ✕ in the status bottom left (viewer.js), the file comes at the end
    async function run() {
        const { format, samples } = state;
        const size = chosenSize();
        const transparent = format === 'png' && state.transparent;
        if (ctx.manager?.address() && state.onManager) return animating() ? runAnimation() : runOnManager();
        // transparent PNG: one render with the passes it needs (else two renders in front of black and grey)
        if (layered() || (transparent && ctx.renderPasses)) return runPasses();
        if (state.distributed) return runDistributed();
        close();
        let canvas;
        try {
            canvas = await ctx.exportImage(transparent, null, null, size, samples);
        } catch (err) {
            if (err?.name !== 'AbortError') ctx.onError?.(err);
            return;
        }
        const type = format === 'png' ? 'image/png' : 'image/jpeg';
        // transparent: already a finished PNG (premultiplied, see composeMatte), otherwise a canvas
        const blob = canvas instanceof Blob ? canvas : await new Promise(resolve => canvas.toBlob(resolve, type, IMAGE_EXPORT.jpegQuality));
        await saveBlob(blob, `${ctx.getName() || 'rindr'}.${format}`);
    }

    // over the render manager: its free render nodes paired (the window shows it), then rendered distributed like
    // "Distributed" – the window gets out of the way, the buckets of every node in the view, the file at the end; the
    // nodes released afterwards
    async function runOnManager() {
        const { format } = state;
        const size = chosenSize();
        const job = managerJob = { abort: new AbortController() };
        state.busy = true;
        render(t('imageExport.managerConnecting'));
        let handle;
        try {
            handle = await ctx.manager.attach(s => { if (managerJob === job) render(t('imageExport.managerPairing', { count: s.count })); }, job.abort.signal);
        } catch (err) {
            // cancelled here (Cancel, Esc – the window closed already) or another try started meanwhile
            if (managerJob !== job || job.abort.signal.aborted) return;
            managerJob = null;
            state.busy = false;
            const known = ['unreachable', 'unavailable', 'noPage'].includes(err?.message);
            render(known ? t(`imageExport.managerError.${err.message}`, { address: ctx.manager.address() }) : t('imageExport.managerFailed', { message: err?.message || err }));
            return;
        }
        if (managerJob !== job) { ctx.manager.detach(handle); return; }
        managerJob = null;
        close();
        try {
            const blob = await ctx.manager.render(handle, { size, samples: state.samples || ctx.samples(), format,
                transparent: format === 'png' && state.transparent, local: state.managerLocal });
            await saveBlob(blob, `${ctx.getName() || 'rindr'}.${format}`);
        } catch (err) {
            if (err?.name !== 'AbortError') ctx.onError?.(err);
        } finally {
            ctx.manager.detach(handle);
        }
    }

    // an animation on the render manager: sent there with the scene, rendered as whole pictures on its nodes; the window
    // shows the job (queued, frames done) and saves the zip – or goes to the background (the job goes on, the zip waits
    // at the manager); Cancel cancels the job there
    async function runAnimation() {
        const { format } = state;
        const size = chosenSize();
        const job = managerJob = { abort: new AbortController(), detach: new AbortController(), phase: 'sending' };
        state.busy = true;
        render(t('imageExport.managerConnecting'));
        const pct = (a, b) => `${Math.round(Math.max(0, Math.min(1, b ? a / b : 1)) * 100)} %`;
        const show = s => {
            // (the manager's "receiving" comes while bytes still leave here – the upload's own progress counts)
            if (managerJob !== job || s.state === 'receiving') return;
            job.phase = s.state;
            render(s.state === 'sending' ? t('imageExport.animSending', { percent: pct(s.sent, s.total) })
                : s.state === 'queued' ? t('imageExport.animQueued', { n: (s.position ?? 0) + 1 })
                : s.state === 'rendering' ? t('imageExport.animRendering', { done: s.done ?? 0, total: s.total ?? frameCount() })
                : s.state === 'downloading' ? t('imageExport.animDownloading', { percent: pct(s.received, s.total) })
                : t('imageExport.animDone'));
        };
        try {
            const zip = await ctx.manager.submitAnimation({ from: state.anim.from, to: state.anim.to, fps: state.anim.fps, size,
                samples: state.samples || ctx.samples(), format, transparent: format === 'png' && state.transparent }, show, job.abort.signal, job.detach.signal);
            if (managerJob !== job) return;
            managerJob = null;
            close();
            if (zip) await saveBlob(zip, `${ctx.getName() || 'rindr'}.zip`);
        } catch (err) {
            if (managerJob !== job || job.abort.signal.aborted) return;
            managerJob = null;
            state.busy = false;
            if (err?.name === 'AbortError') { render(t('imageExport.animCancelled')); return; }
            const known = ['unreachable', 'unavailable', 'noPage'].includes(err?.message);
            render(known ? t(`imageExport.managerError.${err.message}`, { address: ctx.manager.address() })
                : err?.message === 'lost' ? t(job.phase === 'sending' ? 'imageExport.animLostSending' : 'imageExport.animLost')
                : t('imageExport.managerFailed', { message: err?.message || err }));
        }
    }

    // distributed: the window gets out of the way (buckets, status and ✕ bottom left), the file comes at the end
    async function runDistributed() {
        const { format } = state;
        const size = chosenSize();
        const transparent = format === 'png' && state.transparent;
        close();
        let canvas;
        try {
            canvas = await ctx.distributed.render(size, state.samples || ctx.samples(), transparent);
        } catch (err) {
            if (err?.name !== 'AbortError') ctx.onError?.(err);
            return;
        }
        const type = format === 'png' ? 'image/png' : 'image/jpeg';
        const blob = canvas instanceof Blob ? canvas : await new Promise(resolve => canvas.toBlob(resolve, type, IMAGE_EXPORT.jpegQuality));
        await saveBlob(blob, `${ctx.getName() || 'rindr'}.${format}`);
    }

    // EXR/PSD: the light passes rendered (distributed or here), the file saved at the end; transparent PNG: returns it
    async function runPasses() {
        const { format } = state;
        const size = chosenSize();
        close();
        let png;
        try {
            png = await ctx.renderPasses(size, state.samples || ctx.samples(), state.distributed, format);
        } catch (err) {
            if (err?.name !== 'AbortError') ctx.onError?.(err);
            return;
        }
        // (EXR/PSD: the layered file; transparent PNG: the picture)
        if (png) await saveBlob(png, `${ctx.getName() || 'rindr'}.${format}`);
    }

    return {
        open() { if (!root.hidden) return; root.hidden = false; render(); },
        get isOpen() { return !root.hidden; },
    };
}

// always straight into the downloads (a "save as" dialog only works right after the click – in HQ the export
// waits for the finished image, then the browser refused the dialog and downloaded anyway: inconsistent)
async function saveBlob(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
