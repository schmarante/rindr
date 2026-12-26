// HQ / render status bottom left (#pt-status): a view of the status the engine reports – path tracing phases, render
// jobs of the render window, distributed rendering (buckets, clients, scene transfers). Plain data in, no engine objects.
//   showPathTracing({ status, saving, passName, renderJob, distPass, progressVisible, viewMode, modeBeforeHq })
//     status: pathTracing.getStatus() (or a stand-in: { phase: 'bvh' | 'saving', progress, samples, maxSamples })
//     saving: { text } while a render job writes its file; passName: light pass being denoised (name) or null
//     renderJob: { text, pass } of the render window or null; distPass: { n, total, rendered } (transparent distributed)
//   showDistributed({ running, done, total, workers, elapsedMs, localOnly, lastResult, distPass, transfers })
//     transfers: [{ name, color, sent, total }] – the scene on its way to each client
// The round ✕ calls onCancel (the engine decides what it stops).
import { t, getLocale } from '../i18n.js';
import { formatSize } from '../format-size.js';
import { imageStage, passOverall } from '../render-progress.js';

// label: i18n key, translated when the status is shown
const PT_PHASES = {
    unsupported:       { label: 'pathtracing.phases.unsupported',    color: 'bg-neutral-400' },
    waiting:           { label: 'pathtracing.phases.waiting',        color: 'bg-neutral-400' },
    queued:            { label: 'pathtracing.phases.queued',         color: 'bg-neutral-400' },   // another player has the engine
    bvh:               { label: 'pathtracing.phases.bvh',            color: 'bg-amber-400' },
    compiling:         { label: 'pathtracing.phases.compiling',      color: 'bg-amber-400' },
    preview:           { label: 'pathtracing.phases.preview',        color: 'bg-violet-400' },
    motion:            { label: 'pathtracing.phases.motion',         color: 'bg-violet-400' },
    error:             { label: 'pathtracing.phases.error',          color: 'bg-red-400' },
    suspended:         { label: 'pathtracing.phases.suspended',      color: 'bg-orange-400' },
    rendering:         { label: 'pathtracing.phases.rendering',      color: 'bg-sky-400' },
    'denoise-loading': { label: 'pathtracing.phases.denoiseLoading', color: 'bg-fuchsia-400' },
    denoising:         { label: 'pathtracing.phases.denoising',      color: 'bg-fuchsia-400' },
    done:              { label: 'pathtracing.phases.done',           color: 'bg-emerald-400' },
    saving:            { label: 'pathtracing.phases.saving',         color: 'bg-teal-400' },   // render job: file being written
};
const STATIC_PHASES = new Set(['done', 'waiting', 'queued', 'unsupported', 'error', 'suspended']);
const FULL_BAR_PHASES = new Set(['preview', 'bvh', 'compiling', 'denoise-loading', 'suspended']);   // motion: its resolution
const COMPILE_HINT_MS = 2000;   // compiling this long: not in the browser's cache yet – say that it happens once
const RENDER_PHASES = new Set(['rendering', 'denoise-loading', 'denoising']);
// Segments of the status bar for a render job with several passes (transparent PNG – local and distributed), user's
// scheme: a pass still to come dark grey; the current one fills blue while rendering, then purple over it while denoising,
// green once done – then the next pass the same way
const PASS_STAGE_COLORS = { render: 'bg-sky-400', denoise: 'bg-violet-400', done: 'bg-emerald-400' };

// 12.4 s / 2:05 min (number format of the language)
export function formatRenderTime(ms) {
    const s = ms / 1000;
    if (s < 60) return t('pathtracing.seconds', { value: s.toLocaleString(getLocale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });
    return t('pathtracing.minutes', { minutes: Math.floor(s / 60), seconds: String(Math.floor(s % 60)).padStart(2, '0') });
}

export function createHqStatus(dom, { onCancel }) {
    const el = {
        root: dom.getElementById('pt-status'),
        dot: dom.getElementById('pt-status-dot'),
        label: dom.getElementById('pt-status-label'),
        value: dom.getElementById('pt-status-value'),
        bar: dom.getElementById('pt-status-bar'),
        detail: dom.getElementById('pt-status-detail'),
        cancel: dom.getElementById('pt-status-cancel'),
    };
    let last = '', segments = null, transfers = null;
    el.cancel?.addEventListener('click', () => onCancel());

    // render time of the last image: from the moment the path tracer renders at full quality until "done" (denoising
    // included) – scene build, BVH, shader compiling and the reduced frames while orbiting do not count; a restart (camera,
    // material …) starts the clock again
    const timer = { start: null, samples: 0, ms: null };
    function trackRenderTime(s) {
        const now = performance.now();
        if (RENDER_PHASES.has(s.phase)) {
            if (timer.start === null || s.samples < timer.samples) { timer.start = now; timer.ms = null; }
            timer.samples = s.samples;
        } else if (s.phase === 'done') {
            if (timer.start !== null && timer.ms === null) timer.ms = now - timer.start;
        } else {
            timer.start = null;
        }
    }

    function showPathTracing({ status: s, saving, passName, renderJob, distPass, progressVisible, viewMode, modeBeforeHq }) {
        if (!saving) trackRenderTime(s);
        const phase = PT_PHASES[s.phase];
        const pct = Math.floor(s.progress * 100);
        let samples = t(s.adaptive ? 'pathtracing.samplesAdaptive' : 'pathtracing.samples', { samples: Math.floor(s.samples), maxSamples: s.maxSamples });
        // caustics: their photons so far (millions)
        if (s.photons > 0) samples += ' · ' + t('pathtracing.photons', { value: (s.photons / 1e6).toLocaleString(getLocale(), { maximumFractionDigits: 0 }) });
        let value = '';
        let detail = '';
        switch (s.phase) {
            case 'unsupported':
                detail = t('pathtracing.detail.unsupported');
                break;
            case 'error':
                detail = s.error.includes('maximum storage buffer binding size') || s.error.includes('maxBufferSize')
                    ? t('pathtracing.detail.bufferTooSmall')
                    : t('pathtracing.detail.gpuError');
                break;
            case 'suspended':
                detail = t('pathtracing.detail.suspended');
                break;
            case 'preview':
                detail = t('pathtracing.detail.preview');
                break;
            case 'motion':
                // orbit preview: its samples while the camera rests (mouse still pressed) as bar, resolution in the text
                value = t('pathtracing.percent', { value: Math.floor(s.progress * 100) });
                detail = t('pathtracing.detail.motionSamples', { samples, value: Math.round(s.resolution * 100) });
                break;
            case 'rendering':
                value = t('pathtracing.percent', { value: pct });
                // all samples there, scene data still coming (pathtracer.js pendingData): the picture starts again with it
                detail = s.pending === 'edges' ? t('pathtracing.detail.pendingEdges', { samples })
                    : s.denoise ? t('pathtracing.detail.renderingDenoise', { samples }) : samples;
                break;
            case 'denoise-loading':
                detail = t('pathtracing.detail.denoiseLoading');
                break;
            case 'saving':
                value = t('pathtracing.percent', { value: pct });
                detail = saving.text;
                break;
            case 'compiling': {
                // the shaders compiling now (the kernel with its size) – each one compile without progress of its own, the
                // time so far (user: see what happens in the background)
                const jobs = s.jobs?.length ? s.jobs : [{ key: 'kernel', bytes: 0 }];
                const list = jobs.map(j => (j.bytes ? t(`pathtracing.compile.${j.key}Size`, { size: Math.round(j.bytes / 1024) }) : t(`pathtracing.compile.${j.key}`)));
                detail = t('pathtracing.detail.compiling', { list: list.join(' · '), time: t('pathtracing.seconds', { value: Math.floor(s.compileMs / 1000) }) });
                // (from the browser's shader cache it takes well below that)
                if (s.compileMs >= COMPILE_HINT_MS) detail += ' – ' + t('pathtracing.detail.compilingOnce');
                break;
            }
            case 'denoising': {
                value = t('pathtracing.percent', { value: pct });
                // light passes: one after the other, by name
                const p = s.passes, n = p && Math.min(p.done + 1, p.total);
                detail = !p ? samples : passName != null
                    ? t('lightMix.status.denoisingPass', { name: passName, n, total: p.total })
                    : t('lightMix.status.denoising', { n, total: p.total });
                break;
            }
            case 'done':
                value = t('pathtracing.percent', { value: 100 });
                detail = s.denoise ? t('pathtracing.detail.doneDenoised', { samples }) : samples;
                if (timer.ms !== null) detail += ' · ' + formatRenderTime(timer.ms);
                break;
        }
        // a render job of the render window: its own label, the pass text of a transparent export
        if (renderJob?.text) detail = renderJob.text;
        // transparent distributed image between its passes (this computer denoises the injected pass): its segments stay and
        // show the denoising (user: "a status update of the two pass indicators")
        const distSeg = distPass && { pass: distPass.n, total: distPass.total,
            ...(distPass.rendered && ['done', 'denoising', 'denoise-loading'].includes(s.phase) ? imageStage(s)
                : { stage: 'render', p: distPass.rendered ? 1 : 0 }) };
        if (distSeg) detail = `${t(`imageExport.passBackground.${distPass.n === 0 ? 'black' : 'grey'}`)} · ${detail}`;
        const jobPass = renderJob?.pass ?? distSeg;
        const key = `${s.phase}|${value}|${detail}|${!progressVisible}|${!!renderJob}|${viewMode}|${jobPass ? `${jobPass.pass}:${jobPass.stage}:${jobPass.p.toFixed(3)}` : ''}`;
        if (key === last) return;
        last = key;
        // while loading, the progress display shows the state at the same place
        el.root.classList.toggle('hidden', !phase || progressVisible);
        // ✕: cancel the render job, or stop path tracing (back to the mode before HQ)
        el.cancel.hidden = viewMode !== 'hq';
        el.cancel.title = renderJob ? t('render.cancel') : t('render.stopHq', { mode: t(`viewMode.${modeBeforeHq}.label`) });
        if (!phase) return;
        el.label.textContent = renderJob?.pass ? t('render.runningPass', { n: renderJob.pass.pass + 1, total: renderJob.pass.total })
            : distSeg ? t('setup.distributed.titlePass', { n: distSeg.pass + 1, total: distSeg.total })
            : renderJob ? t('render.running') : t(phase.label);
        // render job with several passes: one segment per pass, side by side – the bar shows from the start that another
        // pass follows (showPassSegments)
        const pass = jobPass;
        showPassSegments(pass);
        if (pass) {
            value = t('pathtracing.percent', { value: Math.floor(passOverall(pass) * 100) });
            el.value.textContent = value;
            el.detail.textContent = detail;
            el.dot.className = `inline-block size-2 rounded-full ${PASS_STAGE_COLORS[pass.stage]} animate-pulse`;
            return;
        }
        el.value.textContent = value;
        el.detail.textContent = detail;
        el.dot.className = `inline-block size-2 rounded-full ${phase.color}`
            + (STATIC_PHASES.has(s.phase) ? '' : ' animate-pulse');
        el.bar.className = `h-full rounded ${phase.color}`;
        el.bar.style.width = FULL_BAR_PHASES.has(s.phase) ? '100%' : `${s.progress * 100}%`;
    }

    function showPassSegments(pass) {
        const track = el.bar.parentElement;
        if (!pass) {
            if (segments) { segments.hidden = true; track.hidden = false; }
            return;
        }
        if (!segments || segments.children.length !== pass.total) {
            segments?.remove();
            const box = document.createElement('div');
            box.className = 'flex h-1 gap-0.5';
            for (let i = 0; i < pass.total; i++) {
                const seg = document.createElement('div');
                seg.className = 'relative h-full flex-1 overflow-hidden rounded bg-neutral-700';
                const base = document.createElement('div');     // rendering (blue) / done (green)
                const over = document.createElement('div');     // denoising (purple) over the rendered blue
                base.className = 'absolute inset-y-0 left-0 w-0 rounded';
                over.className = `absolute inset-y-0 left-0 w-0 rounded ${PASS_STAGE_COLORS.denoise}`;
                seg.append(base, over);
                box.append(seg);
            }
            track.after(box);
            segments = box;
        }
        track.hidden = true;
        segments.hidden = false;
        [...segments.children].forEach((seg, i) => {
            const [base, over] = seg.children;
            const stage = i < pass.pass ? 'done' : i === pass.pass ? pass.stage : null;
            const p = Math.min(Math.max(pass.p, 0), 1);
            base.className = `absolute inset-y-0 left-0 rounded ${PASS_STAGE_COLORS[stage === 'done' ? 'done' : 'render']}`;
            base.style.width = !stage ? '0%' : stage === 'render' ? `${p * 100}%` : '100%';
            over.style.width = stage === 'denoise' ? `${p * 100}%` : '0%';
        });
    }

    // distributed rendering: buckets, clients, time; the scene on its way to each client as one bar per client
    function showTransfers(rows) {
        let box = transfers;
        // display, not the hidden attribute/class: Tailwind's flex would override them
        if (!rows.length) { if (box) box.style.display = 'none'; return; }
        if (!box) {
            box = transfers = document.createElement('div');
            box.className = 'mt-2 flex flex-col gap-1.5';
            el.detail.after(box);
        }
        box.style.display = '';
        box.replaceChildren(...rows.map(r => {
            const row = document.createElement('div');
            const head = document.createElement('div');
            head.className = 'flex items-baseline justify-between gap-2';
            const name = document.createElement('span');
            name.className = 'truncate text-white/80';
            name.textContent = r.name;
            const text = document.createElement('span');
            text.className = 'shrink-0 tabular-nums text-white/50';
            text.textContent = r.text;
            head.append(name, text);
            const track = document.createElement('div');
            track.className = 'mt-0.5 h-1 overflow-hidden rounded bg-white/15';
            const fill = document.createElement('div');
            fill.className = `h-full rounded${r.loading ? ' animate-pulse' : ''}`;
            fill.style.cssText = `width:${r.p * 100}%;background:${r.color}`;
            track.append(fill);
            row.append(head, track);
            return row;
        }));
    }
    function showDistributed({ running, done, total, workers, elapsedMs, localOnly, lastResult, distPass, transfers: sending }) {
        // only this computer (light passes without distributing): no "distributed" in the status
        let detail = running
            ? localOnly ? t('setup.distributed.statusRunningLocal', { done, total, time: formatRenderTime(elapsedMs) })
                : t('setup.distributed.statusRunning', { done, total, workers, time: formatRenderTime(elapsedMs) })
            : lastResult || '';
        if (distPass && running) detail = `${t(`imageExport.passBackground.${distPass.n === 0 ? 'black' : 'grey'}`)} · ${detail}`;
        const label = distPass ? t('setup.distributed.titlePass', { n: distPass.n + 1, total: distPass.total })
            : localOnly ? t('render.running') : t('setup.distributed.title');
        const value = t('pathtracing.percent', { value: Math.floor(done / total * 100) });
        // bytes sent (computers in the network), then loading until the client reports ready (tabs of this browser get the
        // files at once)
        const rows = running ? sending.map(c => {
            const busy = c.total > 0 && c.sent < c.total;
            const p = busy ? c.sent / c.total : 1;
            const locale = getLocale();
            return { name: c.name, color: c.color, p, loading: !busy,
                text: busy ? t('setup.distributed.sending', { percent: Math.floor(p * 100), sent: formatSize(c.sent, locale), total: formatSize(c.total, locale) })
                    : t('setup.distributed.loadingScene') };
        }) : [];
        const key = `dist|${label}|${running}|${value}|${detail}|${rows.map(r => `${r.name}:${r.text}`).join('|')}`;
        if (key === last) return;
        last = key;
        showTransfers(rows);
        el.root.classList.remove('hidden');
        // transparent image: one segment per pass like the local render – the buckets fill it blue (showPassSegments)
        const segPass = distPass && { pass: distPass.n, total: distPass.total, stage: 'render', p: running ? done / total : 1 };
        showPassSegments(segPass);
        el.label.textContent = label;
        el.value.textContent = segPass ? t('pathtracing.percent', { value: Math.floor(passOverall(segPass) * 100) }) : value;
        el.detail.textContent = detail;
        el.dot.className = `inline-block size-2 rounded-full bg-amber-400${running ? ' animate-pulse' : ''}`;
        el.bar.className = 'h-full rounded bg-amber-400';
        el.bar.style.width = `${(done / total) * 100}%`;
        el.cancel.hidden = false;
        el.cancel.title = t(running ? 'setup.distributed.cancel' : 'setup.distributed.close');
    }

    return {
        showPathTracing,
        showDistributed,
        /** shown anew with the next status (another job took the panel) */
        invalidate() { last = ''; },
        /** distributed picture closed: the path tracing status takes the panel back */
        endDistributed() { last = ''; showTransfers([]); el.cancel.hidden = true; },
    };
}
