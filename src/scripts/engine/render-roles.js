// Distributed rendering, this page's part in it: master (hands out the picture's buckets, sends the scene) or render client
// (?render-client – computes what a master sends). The protocol itself: distributed/ (notes/distributed.md).

import { captureState } from '../scene-state.js';
import { t, getLocale } from '../i18n.js';
import { FILM_GAUGE } from '../export-size.js';
import { setFisheye } from '../fisheye.js';
import { IMAGE_EXPORT } from '../config.js';
import { nativeHost } from '../native/host.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createRenderRoles(ctx) {
    const {
        renderer, sceneStateContext, ENGINE_PAGE, setMatte, pathTracing, distChanged, controls, endDistributedView,
        distSettings, hidePreloader, openSceneFile, applyCameraRoll, syncViewDependents, camera, playerEl, clipAnims,
        stopAnimation, settleAnimation, nextFrame, exportImage, sceneFileBlobs, runtimeModels, setViewMode, takeHQ,
        splatVolume, edges, hqPending, updatePathTracingScene, graphApplier,
    } = ctx;

    // the master of distributed rendering: bucket display, the hub of the clients' transports, the job's flow
    function createRenderMaster() {
        ctx.distDisplay = new ctx.dist.BucketDisplay(renderer);
        ctx.distHub = ctx.dist.hubTransport();
        ctx.renderMaster = new ctx.dist.RenderMaster(ctx.distHub, {
            captureScene: async () => {
                const state = captureState(sceneStateContext);
                return { state, files: await jobFiles(state) };
            },
            local: {
                // (as the engine of a remote 3D window: the render computer, seen from the interface)
                name: t(ENGINE_PAGE ? 'setup.distributed.renderComputer' : 'setup.distributed.thisComputer'),
                renderRegion: async (region, samples, options) => {
                    await ensurePathTracer();
                    setMatte(options.matte ?? null);   // set for the whole pass already (renderDistributedImage)
                    return pathTracing.renderRegion(region, samples, options);
                },
            },
            onBucket: (bucket, data, final, passes) => {
                // light passes (light-mix.js) into their textures
                if (passes && ctx.passMix) ctx.passMix.put(bucket, passes);
                ctx.distDisplay.put(bucket, data);
            },
            onChange: () => distChanged(),
            onDone: stats => {
                controls.enabled = true;
                ctx.distJob?.resolve({ data: ctx.distDisplay.data, width: ctx.distDisplay.width, height: ctx.distDisplay.height });
                ctx.distJob = null;
                const names = [...stats.perClient].map(([id, n]) => `${id === ctx.dist.LOCAL_ID ? t(ENGINE_PAGE ? 'setup.distributed.renderComputer' : 'setup.distributed.thisComputer') : ctx.renderMaster.clients.get(id)?.name || id}: ${n}`);
                ctx.distLastResult = ctx.renderMaster.job?.localOnly ? t('setup.distributed.doneLocal', { time: (stats.ms / 1000).toFixed(1), buckets: stats.buckets })
                    : t('setup.distributed.done', { time: (stats.ms / 1000).toFixed(1), buckets: stats.buckets, who: names.join(' · ') });
                distChanged();
            },
            // nobody can render the rest: the render ends with the error (shown by the render window), the view comes back
            onError: (err, job) => {
                endDistributedView();
                ctx.distJob?.reject(job.localOnly ? err : new Error(t('setup.distributed.failed', { name: err.worker || ctx.renderMaster.hooks.local.name, message: err.message })));
                ctx.distJob = null;
            },
        });
        ctx.renderMaster.renderLocal = distSettings.renderLocal;
        // the finished picture stays until the view changes
        controls.addEventListener('change', () => { if (ctx.distDisplay.active && !ctx.renderMaster.running) endDistributedView(); });
    }

    // render client: a tab of this browser (BroadcastChannel) or, opened from the master's pairing link
    // (…?render-client#pair=<offer>), a computer in the network – it shows its answer code until the master connects
    function initRenderClient(param) {
        const id = ctx.dist.newId();
        const name = param || t('distributed.client.defaultName', { id });
        const view = ctx.dist.clientView(name, ctx.dist.gpuName(renderer));
        ctx.clientPage = true;
        hidePreloader();   // the status page is the picture – with the answer code while pairing
        let disconnected = false;
        const hooks = {
            id, name, renderer,
            loadScene: async (state, files, keep = null) => {
                // a client holds exactly the master's current scene: its files replace those of the previous one (appended,
                // every render kept another copy of the model files in memory – ~150 MB each for a large assembly); the
                // master sends only the files this client does not hold yet and names all the scene needs (keep)
                ctx.filePool = keep ? ctx.filePool.filter(f => keep.includes(ctx.dist.fileKey(f))) : [];
                if (!await openSceneFile(state, files, { reload: !ctx.rootGroup })) throw new Error(t('memory.cancelled'));
                await settleMaterials();
                controls.update();
                applyCameraRoll();
                syncViewDependents();
                await ensurePathTracer();
            },
            renderRegion: async (region, samples, options) => {
                await ensurePathTracer();
                // the full image's aspect (not this tab's window): the vignette background is built for it; the picture's
                // frame in the master's view (another aspect: its crop and film width – applyExportScale; none: as the view)
                camera.aspect = region.fullW / region.fullH;
                camera.zoom = options.frame?.zoom ?? 1;
                camera.filmGauge = options.frame?.gauge ?? FILM_GAUGE;
                camera.updateProjectionMatrix();
                syncViewDependents();
                // view angle beyond perspective = fisheye rays – taken over by the render loop, which a client skips
                setFisheye(camera);
                // plain background of a transparent image's pass (black, grey) or the scene's own again
                setMatte(options.matte ?? null);
                return pathTracing.renderRegion(region, samples, options);
            },
            onStatus: status => { if (!disconnected) view.update(status); },
            // a whole picture of the render manager's animation job: the view at the viewer's view size (same framing –
            // the status page stays over it), the animation at the frame's time, rendered and denoised as an export
            renderFrame: async (frame, { signal, onProgress }) => {
                const aborted = () => { if (signal.aborted) throw new DOMException('Render cancelled', 'AbortError'); };
                ctx.frameRendering = true;
                try {
                    if (playerEl && frame.viewWidth && frame.viewHeight) {
                        const w = `${Math.round(frame.viewWidth)}px`, h = `${Math.round(frame.viewHeight)}px`;
                        if (playerEl.style.width !== w || playerEl.style.height !== h) {
                            Object.assign(playerEl.style, { position: 'fixed', inset: 'auto', left: '0', top: '0', width: w, height: h });
                            window.dispatchEvent(new Event('resize'));   // (the app's view follows the window's resize event)
                        }
                        // buckets rendered meanwhile set the projection and background for their picture: this view's again
                        camera.aspect = frame.viewWidth / frame.viewHeight;
                        camera.zoom = 1;
                        camera.filmGauge = FILM_GAUGE;
                        camera.updateProjectionMatrix();
                        syncViewDependents();
                        pathTracing.updateCamera();
                    }
                    setMatte(null);
                    if (frame.time != null && clipAnims().length) {
                        stopAnimation();
                        if (frame.clip != null) clipAnims()[0]?.anim.setClip(frame.clip);
                        clipAnims().forEach(a => a.anim.setTime(frame.time));
                        settleAnimation();
                    }
                    await nextFrame(); await nextFrame();
                    aborted();
                    const transparent = frame.format === 'png' && !!frame.transparent;
                    // the picture's pixels as the viewer asked (not this computer's display scaling) – its frame in this view of
                    // the viewer's view size as there
                    const size = frame.width && frame.height ? { width: frame.width, height: frame.height } : frame.scale || 1;
                    const out = await exportImage(transparent, (text, p) => onProgress?.(p), () => !signal.aborted, size, frame.samples || 0);
                    aborted();
                    if (out instanceof Blob) return out;
                    return await new Promise((resolve, reject) => out.toBlob(b => (b ? resolve(b) : reject(new Error('encode'))),
                        frame.format === 'jpg' ? 'image/jpeg' : 'image/png', IMAGE_EXPORT.jpegQuality));
                } finally {
                    ctx.frameRendering = false;
                }
            },
        };
        // a render node in a window of RINDR-Render.exe (--node): the viewers in the network pair through the programs –
        // offers from its program answered here; one viewer at a time (another one gets "busy" until it disconnects)
        if (new URLSearchParams(location.search).has('node') && nativeHost()) {
            const wv = nativeHost();
            let live = null;
            let pairing = false;   // an offer being answered: the node is taken already (a second viewer gets "busy")
            view.update({ state: 'node' });
            wv.addEventListener('message', async e => {
                const m = e.data;
                if (m?.op !== 'farm.pair') return;
                if (live || pairing) { wv.postMessage({ op: 'farm.answer', id: m.id, error: 'busy' }); return; }
                pairing = true;
                wv.postMessage({ op: 'farm.busy', busy: true });   // (the searches say so at once)
                const free = () => { pairing = false; if (!live) wv.postMessage({ op: 'farm.busy', busy: false }); };
                let answer;
                try {
                    answer = await ctx.dist.answerOffer(m.offer);
                } catch (err) {
                    free();
                    wv.postMessage({ op: 'farm.answer', id: m.id, error: err?.message || String(err) });
                    return;
                }
                wv.postMessage({ op: 'farm.answer', id: m.id, answer: answer.code });
                try {
                    // (a viewer that never takes the answer: the node is free again after a while)
                    const channel = await Promise.race([answer.channel, new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 30000))]);
                    const transport = ctx.dist.channelTransport(channel);
                    live = transport;
                    pairing = false;
                    disconnected = false;
                    transport.onprogress = (got, total) => {
                        if (disconnected) return;
                        const size = `${ctx.dist.formatSize(got, getLocale())} / ${ctx.dist.formatSize(total, getLocale())}`;
                        view.update({ state: 'receiving', progress: got / total, size, done: ctx.renderClient?.done || 0 });
                    };
                    transport.onclose = () => {
                        disconnected = true;
                        live = null;
                        ctx.renderClient?.dispose();
                        ctx.renderClient = null;
                        answer.close();   // (the connection itself – a node pairs once per job: none may stay behind)
                        wv.postMessage({ op: 'farm.busy', busy: false });
                        view.update({ state: 'node' });
                    };
                    ctx.renderClient = new ctx.dist.RenderClient(transport, hooks);
                } catch { answer.close(); free(); }   // (the viewer did not take the answer)
            });
            return;
        }
        const offer = new URLSearchParams(location.hash.slice(1)).get('pair');
        if (offer === null) {
            if ('BroadcastChannel' in window) ctx.renderClient = new ctx.dist.RenderClient(ctx.dist.localTransport(), hooks);
            return;
        }
        window.history.replaceState(null, '', location.pathname + location.search);   // an offer serves one connection (history = undo here)
        view.update({ state: 'pairing' });
        ctx.dist.answerOffer(offer).then(async answer => {
            view.showAnswer(answer.code);
            view.update({ state: 'answer' });
            const transport = ctx.dist.channelTransport(await answer.channel);
            view.showAnswer('');
            transport.onprogress = (got, total) => {
                if (disconnected) return;
                const size = `${ctx.dist.formatSize(got, getLocale())} / ${ctx.dist.formatSize(total, getLocale())}`;
                view.update({ state: 'receiving', progress: got / total, size, done: ctx.renderClient?.done || 0 });
            };
            transport.onclose = () => {
                disconnected = true;
                ctx.renderClient?.dispose();
                view.update({ state: 'disconnected', done: ctx.renderClient?.done || 0 });
            };
            ctx.renderClient = new ctx.dist.RenderClient(transport, hooks);
        }).catch(err => {
            view.showAnswer('');
            const message = err?.message === 'timeout' ? t('distributed.client.timeout') : err?.message === 'invalid code'
                ? t('distributed.client.badCode') : err?.message || String(err);
            view.update({ state: 'pairFailed', message });
        });
    }

    // the files of a job for the clients: the scene's (sceneFiles) and what a package would hold besides (sceneFileBlobs:
    // models loaded from an address with their buffers/images, the HDRI) – a computer in the network reaches neither
    // the page's server nor its folder (the render manager's nodes, a computer paired by link)
    async function jobFiles(state) {
        const files = sceneFiles();
        const have = new Set(files.map(f => f.path));
        for (const [path, blob] of await sceneFileBlobs(state).catch(() => new Map())) if (!have.has(path)) { files.push({ path, file: blob }); have.add(path); }
        return files;
    }
    // model files of the scene for the clients (dropped files; models from the server's folder they fetch themselves)
    function sceneFiles() {
        const out = [], seen = new Set();
        const add = (path, file) => { if (file && !seen.has(file)) { seen.add(file); out.push({ path, file }); } };
        for (const rm of runtimeModels()) {
            const src = rm.source || {};
            add(src.name, src.file || src.main);
            for (const f of src.files || []) add(f.path, f.file);
        }
        for (const f of ctx.filePool) add(f.path, f.file);
        return out;
    }
    // path tracer with its scene, set up the normal way (HQ – the view mode prepares stand-ins, glass shadow … for it); the
    // render loop of a client or of the master showing buckets does not draw it meanwhile
    async function ensurePathTracer() {
        if (ctx.viewMode !== 'hq') setViewMode('hq');
        takeHQ();   // a render of this player: the engine comes to it (several players on the page)
        // splats: their volume baked first (prepareSplatVolume hands the path tracer the scene with it afterwards) – a job
        // started right away rendered the passes without the splats
        if (splatVolume.baking && !splatVolume.ready) await splatVolume.baking;
        // scene data still coming (hqPending: rounded edges) – a bucket or picture rendered before it would lack it; a scene
        // just opened starts its edge builds here (the frame that would scan it may not have run yet)
        edges.update();
        for (let i = 0; hqPending() && i < 12000; i++) await new Promise(resolve => setTimeout(resolve, 50));
        for (let i = 0; !pathTracing.ready; i++) {
            if (pathTracing.error) throw new Error(pathTracing.error);
            if (i > 1200) throw new Error('path tracer did not start');
            if (!pathTracing.building) updatePathTracingScene();
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    }

    // node graphs bake asynchronously after a scene was applied – buckets wait until the materials are complete
    async function settleMaterials() {
        for (let i = 0; i < 100; i++) {
            await new Promise(resolve => setTimeout(resolve, 200));
            await graphApplier.queue;
            if (!graphApplier.pending.size && !graphApplier.waiting.size) return;
        }
    }

    return {
        jobFiles, initRenderClient, createRenderMaster, ensurePathTracer,
    };
}
