// Pictures of the scene as files: raster and HQ at any size, transparent background and shadow, light passes for EXR/PSD,
// the same distributed over several computers (notes/export-ai.md, notes/distributed.md).

import { resolveExportSize, fitFrame, frameCamera } from '../export-size.js';
import { passRank } from '../render-progress.js';
import { usePlayer } from '../runtime.js';
import * as THREE from 'three/webgpu';
import { t, getLocale } from '../i18n.js';
import { encodePng } from '../png-encode.js';
import { memoryBudget, formatBytes } from '../memory-budget.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createPictureExport(ctx) {
    const {
        canvasEl, maxExportSize, fileAspect, pathTracing, setViewMode, toUi, nextFrame, loadRender, camera, player,
        canvasTarget, renderer, lens, tone, exportFrame, environment, contactShadow, waitForImage, ensurePathTracer,
        runDistributedJob, endDistributedView, controls, beamsBusy, scene,
    } = ctx;

    // Transparent PNG by "triangulation matting": the same view twice – in front of a black and a grey background
    // (only the visible background; HDRI light, reflections and the ground shadow catcher stay). Per pixel the
    // background shines through by (I_grey − I_black) / background → alpha; the black image is the colour
    // premultiplied with it (stored as is). Works for everything that blends with the background: soft depth of
    // field edges, glass, the ground shadow, bloom/glare/colour fringes (additive). The path
    // tracer's noise is the same in both passes (stable noise), so solid parts stay exactly opaque.
    // Computed before tone mapping: the 8-bit values are turned back through sRGB and the ACES curve per channel.
    const MATTE_GREY_Y = 0.6;   // grey background before the ACES fit (display ≈ 0.44 linear) – well below the bloom threshold

    function exportTarget(size) {
        return resolveExportSize(size, { view: { width: canvasEl.width, height: canvasEl.height }, max: maxExportSize(), fileAspect: fileAspect() });
    }
    const sameAsView = target => target.width === canvasEl.width && target.height === canvasEl.height;

    async function exportImageNow(transparent, onProgress, isOpen, size = 1, samples = 0) {
        releaseExportScale();   // the screen size again before measuring it
        const target = exportTarget(size);
        const mode = takeRenderMode();
        const job = ctx.renderJob = { cancelled: false, text: '' };
        const keep = transparent && sameAsView(target) && ctx.viewMode === 'hq' && pathTracing.getStatus().phase === 'done'
            ? await pathTracing.snapshotImage() : null;
        if (ctx.viewMode !== 'hq') setViewMode('hq');
        const before = pathTracing.maxSamples;
        // set in any case: the picture in the view may be an earlier render's with its own count (setMaxSamplesLater – `before`
        // is then only what comes next); one with fewer samples than wanted starts over
        const shown = pathTracing.activeSamples, wanted = samples || before;
        pathTracing.maxSamples = wanted;
        if (shown > 0 && wanted > shown) pathTracing.reset();
        let done = false;
        try {
            const result = await exportScaled(transparent, (text, p, pass) => {
                job.text = text;
                // per pass only forward (loading the denoiser reports 0 for a moment)
                if (pass && job.pass?.pass === pass.pass && passRank(job.pass) > passRank(pass)) pass = job.pass;
                job.pass = pass || null;
                onProgress?.(text, p);
            },
                () => !job.cancelled && (isOpen?.() ?? true), target);
            done = true;
            return result;
        } catch (err) {
            if (!job.cancelled) throw err;
            if (mode !== 'hq') setViewMode(mode);
            throw new DOMException('Render cancelled', 'AbortError');
        } finally {
            // the settings' samples from the next restart on – the image shown keeps the render's (no accumulating on)
            if (pathTracing.maxSamples !== before) pathTracing.setMaxSamplesLater(before);
            ctx.renderJob = null;
            toUi.hq.invalidate();
            if (done && transparent) {
                if (keep) {
                    await nextFrame(); await nextFrame();   // the background is back in the path tracer (it restarted)
                    await pathTracing.injectImage(keep.data, keep.w, keep.h, keep.samples);
                    holdRenderView(mode);
                } else if (mode !== 'hq') setViewMode(mode);
            } else if (done) holdRenderView(mode);
        }
    }
    async function exportScaled(transparent, onProgress, isOpen, target) {
        applyExportScale(target);
        loadRender.force = true;
        await nextFrame(); await nextFrame();   // path tracer noticed the new size and restarted
        let done = false;
        try {
            const result = await exportPasses(transparent, onProgress, isOpen);
            done = true;
            return result;
        } finally {
            // the picture stays at the export size (holdExportScale); the transparent passes leave no picture of the view
            if (done && !transparent) holdExportScale();
            else restoreExportScale();
        }
    }

    let exportHeld = false;

    const exportFrameInfo = () => (ctx.exportSizing?.camera ? { zoom: camera.zoom, gauge: camera.filmGauge } : null);
    // exports always at every device pixel – also at the view's size on a HiDPI screen, whose view is traced smaller
    // (pathtracer.js sizeFactor); held like the size until the view changes
    function applyExportScale(target) {
        pathTracing.fullResolution = true;
        if (sameAsView(target)) return;
        usePlayer(player);
        pathTracing.exportPicture = true;   // no image filter/fade at the picture's size, its denoise holds the frames
        const logical = canvasTarget.getSize(new THREE.Vector2()), ratio = canvasTarget.getPixelRatio();
        const viewAspect = logical.x / logical.y, aspect = target.width / target.height;
        const frame = fitFrame(logical.x, logical.y, aspect);
        const pr = target.height / frame.h;   // picture pixels per CSS pixel of the frame
        ctx.exportSizing = { width: logical.x, height: logical.y, ratio, camera: null };
        // (+ half a pixel: the drawing buffer is floor(size × ratio))
        renderer.setDrawingBufferSize((target.width + 0.5) / pr, (target.height + 0.5) / pr, pr);
        lens.setPixelScale(pr / ratio);
        if (Math.abs(aspect / viewAspect - 1) > 1e-3) {
            ctx.exportSizing.camera = { aspect: camera.aspect, zoom: camera.zoom, gauge: camera.filmGauge };
            const f = frameCamera(aspect, viewAspect, camera.filmGauge);
            camera.aspect = f.aspect;
            camera.zoom = f.zoom;
            camera.filmGauge = f.gauge;
            camera.updateProjectionMatrix();
            pathTracing.updateCamera();
            canvasEl.style.objectFit = 'contain';   // the picture in its frame, letterboxed
        }
    }
    function restoreExportScale() {
        usePlayer(player);
        const sizing = ctx.exportSizing;
        ctx.exportSizing = null;
        exportHeld = false;
        if (sizing) {
            renderer.setDrawingBufferSize(sizing.width, sizing.height, sizing.ratio);
            if (sizing.camera) {
                camera.aspect = sizing.camera.aspect;
                camera.zoom = sizing.camera.zoom;
                camera.filmGauge = sizing.camera.gauge;
                camera.updateProjectionMatrix();
                pathTracing.updateCamera();
                canvasEl.style.objectFit = '';
            }
        }
        lens.setPixelScale(1);
        pathTracing.fullResolution = false;
        pathTracing.exportPicture = false;
        loadRender.force = true;
    }
    function holdExportScale() {
        exportHeld = true;
    }
    function releaseExportScale() {
        if (!exportHeld) return;
        restoreExportScale();
    }

    function holdRenderView(mode) {
        ctx.renderedFrom = mode !== 'hq' ? mode : null;
    }
    // the mode a render starts from. The picture of an earlier render still in the view (holdRenderView): the same mode as
    // that one – and restarts must not end the hold any more, they would switch HQ off in the middle of this render (it
    // then waited for its picture forever)
    function takeRenderMode() {
        const mode = ctx.renderedFrom ?? ctx.viewMode;
        ctx.renderedFrom = null;
        return mode;
    }

    // alpha of the transparent export is computed back through the ACES curve without the image look: those
    // captures are taken with ACES + neutral look (only the output changes – the path traced image stays)
    async function captureNeutral() {
        const curve = tone.toneMapping;
        tone.toneMapping = THREE.ACESFilmicToneMapping;
        lens.neutralLook = true;
        lens.apply();
        try {
            return await exportFrame();
        } finally {
            tone.toneMapping = curve;
            lens.neutralLook = false;
            lens.apply();
        }
    }
    // grey background of the second matte pass in scene units: the ACES input is colour · exposure / 0.6 (rounded to 8 bit –
    // the path tracer stores colour backgrounds as 8-bit texture); greyY = its value before the ACES fit (composeMatte)
    function matteGrey() {
        const grey = Math.round(MATTE_GREY_Y * 0.6 / tone.toneMappingExposure * 255) / 255;
        return { grey, greyY: grey * tone.toneMappingExposure / 0.6 };
    }
    // plain background for the matte passes (grey value) or null = the view's own – also per bucket on a render client
    // (job.matte); true if it changed (the path tracer restarted with it)
    function setMatte(value) {
        if ((environment.matte?.r ?? null) === value) return false;
        environment.matte = value === null ? null : new THREE.Color(value, value, value);
        environment.apply();
        contactShadow.markDirty();
        return true;
    }
    async function exportPasses(transparent, onProgress, isOpen) {
        if (!transparent) {
            await waitForImage((text, p) => onProgress(text, p), isOpen);   // one pass: no pass segments
            return exportFrame();
        }
        const { grey, greyY } = matteGrey();
        const passes = [['black', 0], ['grey', grey]];
        const shots = [];
        let color = null;   // image in front of black with the image look (colour of the PNG)
        try {
            for (let n = 0; n < passes.length; n++) {
                // plain colour: the path tracer has its own path for colour backgrounds (an own float/half-float
                // texture produced a shader variant with an unresolved sampler)
                environment.matte = new THREE.Color(passes[n][1], passes[n][1], passes[n][1]);
                environment.apply();
                contactShadow.markDirty();
                await nextFrame(); await nextFrame();   // path tracer restarted with the new background
                const text = `${t(`imageExport.passBackground.${passes[n][0]}`)} · `;
                await waitForImage((detail, p, stage) => onProgress(text + detail, (n + p) / passes.length, { pass: n, total: passes.length, ...stage }), isOpen);
                onProgress(text + t('pathtracing.phases.done'), (n + 1) / passes.length, { pass: n, total: passes.length, stage: 'done', p: 1 });
                shots.push(await captureNeutral());
                if (n === 0) color = await exportFrame();
            }
        } finally {
            environment.matte = null;
            environment.apply();
        }
        return composeMatte(shots[0], shots[1], greyY, color);
    }
    // ACES fit (three.js RRTAndODTFit) inverted: display-linear value → value before the fit
    function acesFitInverse(L) {
        const A = 1 - 0.983729 * L, B = 0.0245786 - 0.983729 * 0.432951 * L, C = -0.000090537 - 0.238081 * L;
        if (A < 1e-6) return 1e6;
        return (-B + Math.sqrt(Math.max(B * B - 4 * A * C, 0))) / (2 * A);
    }
    // Output premultiplied with black: colour = image in front of black, alpha = coverage – light without
    // coverage (bloom, glare) stays additive (compositing software: interpret as premultiplied)
    function composeMatte(black, grey, greyY, color) {
        const w = black.width, h = black.height;
        const K = black.getContext('2d').getImageData(0, 0, w, h).data;
        const G = grey.getContext('2d').getImageData(0, 0, w, h).data;
        const C = color.getContext('2d').getImageData(0, 0, w, h).data;   // colour with the image look
        // 8-bit sRGB → value before the ACES fit
        const LUT = new Float32Array(256);
        for (let i = 0; i < 256; i++) {
            const v = i / 255, lin = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
            LUT[i] = acesFitInverse(Math.min(lin, 0.9999));
        }
        for (let i = 0; i < K.length; i += 4) {
            let alpha = 0;
            for (let c = 0; c < 3; c++) alpha += 1 - (LUT[G[i + c]] - LUT[K[i + c]]) / greyY;
            // 8-bit rounding: background never exactly 0, solid parts never exactly 1 – small tolerance at both ends
            alpha = Math.min(Math.max((alpha / 3 - 0.015) / 0.97, 0), 1);
            C[i + 3] = Math.round(alpha * 255);
        }
        // written as PNG directly: a canvas keeps colours premultiplied itself and would lose the colour of
        // glow pixels with alpha 0 (and round the others)
        return encodePng(C, w, h);
    }

    // path tracer done with pending changes (scene rebuilt, new background) before a job whose picture is injected – not
    // waiting for its kernel or a first sample: injectImage needs neither, and a compile finishing afterwards no longer
    // restarts (throws away) the injected picture. Waiting for them held up the clients for the compile and a whole sample
    // of this computer, even when it did not render along (user: it went into HQ first and took ages).
    async function pathTracerApplied() {
        await nextFrame(); await nextFrame();
        for (let i = 0; i < 1200 && pathTracing.building; i++) await nextFrame();
    }

    async function renderDistributedImageNow(size, samples, transparent = false) {
        releaseExportScale();   // the screen size again before measuring it
        const target = exportTarget(size);
        const mode = takeRenderMode();
        const keep = ctx.viewMode === 'hq' && ['rendering', 'denoise-loading', 'denoising', 'done'].includes(pathTracing.getStatus().phase)
            ? await pathTracing.snapshotImage().catch(() => null) : null;
        pathTracing.holdKernel = true;   // the view traces nothing until the picture comes (this computer's buckets: renderRegion)
        try { await ensurePathTracer(); await pathTracerApplied(); } catch (err) { pathTracing.holdKernel = false; throw err; }
        applyExportScale(target);
        const { grey, greyY } = matteGrey();
        const passes = transparent ? [0, grey] : [null];
        let outcome = null;   // 'done' | 'cancelled'
        const render = ctx.distRender = { cancelled: false };
        const check = () => { if (render.cancelled) throw new DOMException('Render cancelled', 'AbortError'); };
        // path tracer resolution of the canvas at the picture's size (the HQ image of the start comes back only at the same size)
        const traced = () => pathTracing.traceSize();
        try {
            loadRender.force = true;
            await nextFrame(); await nextFrame();   // canvas and path tracer at the export size
            let preview = keep && { data: keep.data, width: keep.w, height: keep.h };
            const shots = [];
            let color = null;   // first pass with the image look (colour of the PNG)
            for (let n = 0; n < passes.length; n++) {
                // the path tracer takes the new background before the job – otherwise it rebuilt once the render loop ran again
                // and threw the injected picture away (rendered the pass itself)
                ctx.distPass = transparent ? { n, total: passes.length, rendered: false } : null;   // segments from the start
                if (setMatte(passes[n])) await pathTracerApplied();
                check();
                const image = await runDistributedJob(traced, samples, preview, { matte: passes[n], keepScene: n > 0, frame: exportFrameInfo() });
                check();
                preview = image;
                if (ctx.distPass) ctx.distPass.rendered = true;
                await pathTracing.prepareCaustics({ photons: false });
                await pathTracing.injectImage(image.data, image.width, image.height, samples);
                pathTracing.holdKernel = false;   // should it restart after all, it renders the picture itself rather than wait
                endDistributedView();
                if (pathTracing.beamsWanted) { await nextFrame(); await nextFrame(); }   // the beams at the picture's size
                await waitForImage(() => {}, () => !render.cancelled);   // denoised – the status shows it (pass segments: purple)
                pathTracing.holdKernel = true;
                if (!transparent) { outcome = 'done'; return await exportFrame(); }
                shots.push(await captureNeutral());
                if (n === 0) color = await exportFrame();
                check();
            }
            outcome = 'done';
            return composeMatte(shots[0], shots[1], greyY, color);
        } catch (err) {
            if (!render.cancelled && err?.name !== 'AbortError') throw err;
            outcome = 'cancelled';
            throw new DOMException('Render cancelled', 'AbortError');
        } finally {
            pathTracing.holdKernel = false;
            ctx.distRender = null;
            ctx.distPass = null;
            setMatte(null);
            if (outcome === 'done' && !transparent) holdExportScale();   // the picture stays (see holdExportScale)
            else restoreExportScale();
            loadRender.force = true;
            // cancelled, failed, or a transparent image (its passes leave the path tracer without the view's background): back to the
            // mode it started from – from HQ its image as it was (scale 1; after the restart with the background)
            if (outcome !== 'done' || transparent) {
                if (mode !== 'hq') setViewMode(mode);
                else if (keep && sameAsView(target) && keep.w === traced().w && keep.h === traced().h) {   // not after a resize
                    await nextFrame(); await nextFrame();   // restarted (background, size)
                    await pathTracing.injectImage(keep.data, keep.w, keep.h, keep.samples).catch(() => {});
                }
            } else holdRenderView(mode);
        }
    }
    // Render window, EXR/PSD (notes/pathtracer.md "Light passes"): the buckets with their light passes – on this computer alone
    // (localOnly) or distributed – into their GPU textures (light-mix.js), the image injected as the path tracer's finished
    // one; the denoiser then denoises the passes instead of the image (the picture shows their sum), afterwards the file is
    // written with one layer per pass (light-mix-export.js) and saved.
    // Transparent PNG (format 'png'): the same buckets with only the picture without its background and the transparency
    // (MATTE_PASSES) – one render instead of two in front of black and grey (exportPasses, still the way without the
    // megakernel): the mix shows the picture in front of black, then in front of grey (grey · transparency), both captured
    // through the image chain like the shots of two renders → composeMatte (composeMix). Returns the PNG; afterwards the
    // rendered picture with its background is injected again – the view keeps the render like after an opaque export.
    let lightMix = null;      // LightMix (reused; its textures live as long as its picture is shown)

    async function renderLightPassesNow(size, samples, distributed, format) {
        const matte = format === 'png';
        releaseExportScale();   // the screen size again before measuring it
        const target = exportTarget(size);
        const mode = takeRenderMode();
        const keep = ctx.viewMode === 'hq' && ['rendering', 'denoise-loading', 'denoising', 'done'].includes(pathTracing.getStatus().phase)
            ? await pathTracing.snapshotImage().catch(() => null) : null;
        // only the kernel variant with the passes is compiled (the view's first sample too – not the normal one before it)
        pathTracing.holdPassKernel(true);
        pathTracing.holdKernel = true;   // as renderDistributedImage
        try { await ensurePathTracer(); await pathTracerApplied(); } catch (err) { pathTracing.holdKernel = false; pathTracing.holdPassKernel(false); throw err; }
        const renderHere = !distributed || ctx.renderMaster.renderLocal;
        applyExportScale(target);
        let outcome = null, release = null;
        const render = ctx.distRender = { cancelled: false };
        const traced = () => pathTracing.traceSize();
        try {
            loadRender.force = true;
            await nextFrame(); await nextFrame();   // canvas and path tracer at the export size
            const [{ LightMix }, { PASS, MATTE_PASSES, PASS_BYTES_PER_PIXEL }, { getLights }] = await Promise.all([import('../light-mix.js'), import('../light-passes.js'),
                import('three-gpu-pathtracer/src/core/utils/sceneUpdateUtils.js')]);
            const { w, h } = traced();
            // the passes on the GPU (at most PASS.COUNT half-float textures of the picture's size) within the device's budget
            const need = w * h * 8 * (matte ? MATTE_PASSES.length : PASS.COUNT);
            if (need > memoryBudget() / 2) throw new Error(t('lightMix.tooLarge', { size: formatBytes(need, getLocale()) }));
            // a mix still shown ends first – begin() frees its textures, the picture would sample destroyed ones (GPU error)
            pathTracing.setLightMix(null);
            lightMix ??= new LightMix(renderer);
            lightMix.begin(w, h, lightSlotNames(getLights), { layout: matte ? MATTE_PASSES : null });
            // the kernel with the passes compiled first (status "preparing the path tracer") – then the buckets start at once;
            // not when only the clients render (the picture is injected without it)
            if (renderHere) await pathTracing.prepareLightPasses(() => render.cancelled);
            if (render.cancelled) throw new DOMException('Render cancelled', 'AbortError');
            ctx.passMix = lightMix;
            const preview = keep && keep.w === w && keep.h === h ? { data: keep.data, width: keep.w, height: keep.h } : null;
            // on this computer alone: buckets as large as a share of the memory budget allows for the kernel's pass buffer
            // (128–512 px) – small ones left most of the GPU idle (960 × 540, 128 samples: 9.1 s with 128 px, 5.8 s with 512)
            const local = Math.floor(Math.sqrt(memoryBudget() / 32 / PASS_BYTES_PER_PIXEL) / 64) * 64;
            const image = await runDistributedJob(traced, samples, preview, { passes: matte ? 'matte' : true, localOnly: !distributed, frame: exportFrameInfo(),
                ...(distributed ? {} : { bucketSize: Math.min(Math.max(local, 128), 512, pathTracing.localBucketEdge(true)) }) });
            ctx.passMix = null;
            if (render.cancelled) throw new DOMException('Render cancelled', 'AbortError');
            await pathTracing.prepareCaustics({ photons: false });
            await pathTracing.injectImage(image.data, image.width, image.height, samples);
            pathTracing.holdKernel = false;   // as renderDistributedImage
            pathTracing.setLightMix(lightMix);
            release = lightMix.hold();   // the passes stay until the file is written, even when a restart ends the mix
            endDistributedView();
            controls.enabled = false;   // the camera stays until then (a move would end the mix)
            outcome = 'done';
            // the passes denoised (status: purple, "pass n/total"; not waiting for the fade of the picture shown before) –
            // another restart (scene changed) ends the mix: its passes are saved as they are
            while (pathTracing.lightMix === lightMix && !lightMix.complete && pathTracing.getStatus().phase !== 'done') {
                if (render.cancelled) throw new DOMException('Render cancelled', 'AbortError');
                const st = pathTracing.getStatus();
                if (st.phase === 'error') throw new Error(st.error || t('viewer.ki.ptError'));
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            // … and the light beams averaged: they lie over the mix, the file gets them as a layer of their own
            await nextFrame(); await nextFrame();
            while (beamsBusy() && pathTracing.getStatus().phase !== 'error') {
                if (render.cancelled) throw new DOMException('Render cancelled', 'AbortError');
                await nextFrame();
            }
            if (!matte) return await encodeLayered(lightMix, format, (text, p) => {
                if (render.cancelled) throw new DOMException('Render cancelled', 'AbortError');
                render.saving = { text, p };
            });
            render.saving = { text: t('render.saving.compose'), p: 0 };
            const png = await composeMix(lightMix);
            release();
            release = null;
            // the view keeps the render: its picture with the background (denoised as usual) instead of the mix
            await pathTracing.injectImage(image.data, image.width, image.height, samples);
            return png;
        } catch (err) {
            if (!render.cancelled && err?.name !== 'AbortError') throw err;
            if (outcome !== 'done') outcome = 'cancelled';
            throw new DOMException('Render cancelled', 'AbortError');
        } finally {
            pathTracing.holdKernel = false;
            pathTracing.holdPassKernel(false);
            ctx.distRender = null;
            ctx.passMix = null;
            controls.enabled = true;
            release?.();
            if (outcome !== 'done') lightMix?.disposeTextures();
            if (outcome === 'done') holdExportScale();   // the picture stays at the export size (holdExportScale)
            else restoreExportScale();
            loadRender.force = true;
            if (outcome === 'done') holdRenderView(mode);
            else if (mode !== 'hq') setViewMode(mode);
        }
    }
    // the transparent PNG from a matte mix: in front of black (with the image look, and neutral) and in front of grey
    async function composeMix(mix) {
        const { grey, greyY } = matteGrey();
        try {
            mix.setBackground(0);
            pathTracing.showNow();   // no fade between the two backgrounds
            const black = await captureNeutral();
            const color = await exportFrame();
            mix.setBackground(grey);
            pathTracing.showNow();
            const greyShot = await captureNeutral();
            return composeMatte(black, greyShot, greyY, color);
        } finally {
            mix.setBackground(0);
        }
    }
    // names of the light slots (light-passes.js): the path tracer's lights in its order – the library's own getLights
    // (visible ones, by uuid; the kernel's light index) – beyond the last slot they share it
    function lightSlotNames(getLights) {
        const lights = getLights(scene);
        const names = lights.slice(0, 4).map((l, i) => l.name || t('lightMix.light', { n: i + 1 }));
        if (lights.length > 4) names[3] = t('lightMix.moreLights');
        return names;
    }
    // the passes and the helper passes as one file with layers (EXR, PSD), straight into the downloads
    // onStatus(text, 0…1): the step for the status (helper passes, the layer being written)
    // the layered file (EXR/PSD) of the passes – the export dialog saves it
    async function encodeLayered(mix, format, onStatus) {
        const FORMAT = format.toUpperCase();
        onStatus?.(t('render.saving.helpers'), 0);
        const { encodeLightMix } = await import('../light-mix-export.js');
        const helpers = await pathTracing.helperPasses(mix.width, mix.height);
        try {
            return await encodeLightMix(mix, helpers, pathTracing.beamsWanted ? lens.beams : null, renderer, format, (p, step) => onStatus?.(
                step?.name ? t('render.saving.layer', { format: FORMAT, name: step.name, n: step.n, total: step.total })
                    : step?.merged ? t('render.saving.merged', { format: FORMAT }) : t('render.saving.writing', { format: FORMAT }), p),
            () => ctx.showNotice({ id: 'helper-passes', icon: 'warning', title: t('lightMix.helpersLost.title'), message: t('lightMix.helpersLost.message') }));
        } finally {
            helpers.release();
            mix.releaseExportPasses();
        }
    }

    return {
        releaseExportScale, exportImageNow, exportTarget, setMatte, renderDistributedImageNow, renderLightPassesNow,
    };
}
