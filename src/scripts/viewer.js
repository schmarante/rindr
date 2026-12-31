import { eventTarget, layerFor } from './shadow-dom.js';
import * as THREE from 'three/webgpu';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { ContourPass } from './materials/contour.js';
import { ScreenFade } from './screen-fade.js';
import { HdriRenderService, makeEnvTexture, LatestRender, LIVE_WIDTH } from './hdri/hdri-service.js';
import { studioPreset, cloneHdri, hdriFromFile, normalizeHdri } from './hdri/hdri-model.js';
import { MeshBVH, acceleratedRaycast } from 'three-mesh-bvh';
import { TESS_PRESETS } from './step-shared.js';
import { UvMapper } from './uv-mapping.js';
import { Displacer } from './displacement.js';
import { duplicateNode, removeDuplicate, linkedMembers, familyOf, isLinked, makeUnique } from './duplicate.js';
import { KI, SPLATS, RASTER, SCENE, TRANSITION, LOD, SKELETON, IMAGE_EXPORT } from './config.js';
import { EXPORT_LIMIT } from './export-size.js';
import { MESH_EXTENSIONS } from './mesh-formats.js';
import { MaterialManager, FADE_MASK } from './material-manager.js';
import { BasicView } from './basic-view.js';
import { setPlainView, forgetOverrideGroups } from './materials/override-hide.js';
import { forgetWindows } from './float-window.js';
import { endPicker } from './ui-controls.js';
import { MATERIAL_PRESETS, presetName, loadLibraryPresets } from './material-presets.js';
import { createHostApi, parseBackground } from './player/host-api.js';
import { requestField, clearFields } from './materials/sss-field.js';
import { MATERIAL_MIME } from './material-mime.js';
import { initMaterialTransfer, endMaterialTransfer, materialFromTransfer } from './material-transfer.js';
import * as libraries from './material-libraries.js';
import { uvCheckerTexture } from './uv-checker.js';
import { updateHairLight } from './curves/curve-mesh.js';
import { WoolSystem } from './materials/wool.js';
import { EdgeSystem } from './materials/edges.js';
import { GraphApplier } from './graph-apply.js';
import { uvLengthHistogram, UvMetric } from './uv-metric.js';
import { isUvMode } from './material-graph.js';
import { createStudioEnvironment, renderStudioEnvironment, VignetteBackground, mirroredHdri, releaseEnvironment } from './environment.js';
import { backgroundRamp } from './tone-inverse.js';
import { PathTracingView } from './pathtracer.js';
import { SceneGraph } from './scene-graph.js';
import { Highlighter } from './highlight.js';
import { applyTransform, ensureTransform, restoreTransform, captureTransform } from './transform-state.js';
import { History } from './history.js';
import { DepthOfField } from './dof.js';
import { LensEffects } from './lens-effects.js';
import { t, getLocale, getLanguage, setLanguage } from './i18n.js';
import { imageStage } from './render-progress.js';
import { createHqStatus } from './ui/hq-status.js';
import { createBucketLabels } from './ui/bucket-labels.js';
import { createStatusLine } from './ui/status-line.js';
import { createStatus } from './engine/status.js';
import { createDropArea } from './ui/drop.js';
import { createEnvironment, CUSTOM_HDRI } from './engine/environment.js';
import { createPanelParams } from './engine/panel-params.js';
import { createMaterialPreviews } from './engine/material-previews.js';
import { importMaps } from './engine/import-maps.js';
import { installKeys } from './ui/keys.js';
import { Exploder } from './explode.js';
import { PhysicalCamera } from 'three-gpu-pathtracer/src/objects/PhysicalCamera.js';
import { captureState, matchesModel } from './scene-state.js';
import { LightHelper, CameraMarkers } from './light-helper.js';
import { LIGHT_KINDS, LOCAL_KINDS, IES_PROFILES, lightKind, createLight, placeLight, aimLight, refitLight, setStrength, strengthOf, prepareAreaLights, lightState, applyLightState, setIesProfile, setIesShape, profileValues, planesFromValues } from './scene-lights.js';
import { setFisheye, RasterFisheye, patchRaycaster, fisheyeEnabled, fisheyeProject } from './fisheye.js';
import { Slicer, isClosedGeometry } from './slicer.js';
import { RenderBatcher, BATCH_LAYER } from './render-batcher.js';
import { compileAsync } from './shader-compile.js';
import { ClusterLods } from './lod/lod-store.js';
import { SplatShadow } from './splat/splat-shadow.js';
import { SplatComposite } from './splat/splat-composite.js';
import { SplatOpacity } from './splat/splat-opacity.js';
import { SplatEnvironment } from './splat/splat-environment.js';
import { SplatVolume } from './splat/splat-volume.js';
import { GroundProjection } from './ground.js';
import { BackgroundDome } from './background-dome.js';
import { CodeBackground, CodePass } from './code-look.js';
import { ContactShadow } from './contact-shadow.js';
import { createPlaybar, showPlaybar, clipFps } from './animation.js';
import * as dialogs from './dialog.js';
import { showNotice as showPageNotice } from './notice.js';
import { gpuLabel, looksIntegrated } from './gpu-info.js';
import { deviceMemoryGB, holdMemory, forgetOwner, modelBytes, sizeFor } from './memory-budget.js';
import { crashedLoad, markSafe } from './load-guard.js';
   // patches the path tracer's background lookup – import before it is created
import { ANALYSIS_KEYS } from './analysis-modes.js';
import { SPLAT_EXTENSIONS } from './splat/splat-extensions.js';
import { debugLog } from './log.js';
import { RasterAO } from './ambient-occlusion.js';
import { GlassRefraction } from './glass-refraction.js';
import { GroundCaustics } from './ground-caustics.js';
import { ScreenReflections } from './screen-reflections.js';
import { OcclusionCuller } from './occlusion-culling.js';
import { icon } from './icons.js';
import { getRuntime, claimCanvasTarget, removePlayer, usePlayer, currentPlayer, playerCount, addPlayer, onRendererError, onDeviceLost as onRendererLost, importTurn, importRunning,
    getAccelerator, acceleratorSetting, setAcceleratorSetting } from './runtime.js';
import { resolveFeatures } from './player/features.js';
import { nativeHost } from './native/host.js';
import { Lifetime, releaseGpu } from './lifetime.js';
import { createImportQueue } from './engine/import-queue.js';
import { createCameraFlight } from './engine/camera-flight.js';
import { createRelink } from './engine/relink.js';
import { createSceneFiles } from './engine/scene-files.js';
import { createOpenFiles } from './engine/open-files.js';
import { createBcfScene } from './engine/bcf-scene.js';
import { createPictureExport } from './engine/picture-export.js';
import { createRenderRoles } from './engine/render-roles.js';
import { createImportNotices } from './engine/import-notices.js';
import { createModelBounds } from './engine/model-bounds.js';
import { createImportedScene } from './engine/imported-scene.js';
import { createCadLoading } from './engine/cad-loading.js';
import { createSplatScene } from './engine/splat-scene.js';
import { createModelLoading } from './engine/model-loading.js';
import { loadSplatLoader, loadStepImporter, stepModule } from './importers.js';

// a part of the UI whose module is loaded on first use: get() → Promise of the instance (created once), now → the
// instance if it exists already (calls that only matter for an open window)
function lazy(create) {
    let promise = null, instance = null;
    return {
        get: () => (promise ??= create().then(x => (instance = x)).catch(err => { promise = null; throw err; })),
        get now() { return instance; },
    };
}

// distributed rendering (notes/distributed.md): the app's only – its modules come with the app's start, an embedded player
// never loads them (notes/player.md "lean")
const loadDistributed = () => Promise.all([
    import('./distributed/master.js'), import('./distributed/client.js'), import('./distributed/display.js'),
    import('./distributed/protocol.js'), import('./distributed/rtc.js'), import('./distributed/settings.js'),
    import('./distributed/farm.js'),
]).then(modules => Object.assign({}, ...modules));

// BVH-accelerated raycasting for every mesh (picking, focus, material drops) – once per page
THREE.Mesh.prototype.raycast = acceleratedRaycast;

/**
 * One player (notes/player.md): the viewer on the elements of a <rindr-player> – several per page share the runtime
 * (runtime.js: renderer, render loop, path tracing engine).
 * @param {object} [options]
 * @returns {Promise<object>} the debug/test interface (app.js: globalThis.__viewer with ?debug)
 */
export async function createPlayer(options = {}) {
    const life = new Lifetime();   // the player's end (dispose, bottom): what it registers on the page goes with it
    let disposing = null;            // Promise of dispose() once called
    // where the player's elements are: `dom` holds its fixed elements (index.astro – looked up by id; the page today, a
    // shadow root later), `host` takes the hidden file inputs (notes/player.md)
    const dom = options.dom ?? document;
    const host = options.host ?? document.body;
    // notices and dialogs in this player's layer: ids and the one-dialog rule per player (notice.js, dialog.js) – through
    // toUi (a remote UI shows them and answers the dialogs)
    const showNotice = o => toUi.notice({ anchor: host, ...o });
    const confirmDialog = o => toUi.confirm({ anchor: host, ...o });
    const choiceDialog = o => toUi.choice({ anchor: host, ...o });
    const dialogOpen = () => dialogs.dialogOpen(host);
    // events for the host page (notes/player.md, stage 4): 'rindr-<type>' on the player's element (options.emit from
    // rindr-player.js); the host interface (player/host-api.js) is made before the first model loads
    const emit = options.emit ?? (() => true);
    let hostApi = null;
    const errorLog = { count: 0, last: null };   // errors shown – hostApi.load() rejects with the one of its load
    // loads the host interface waits for before it looks at the parts (the first model, load() calls)
    const opening = new Set();
    function track(promise) {
        const p = Promise.resolve(promise).finally(() => opening.delete(p));
        opening.add(p);
        return promise;
    }
    async function idle() { while (opening.size || imports.loading) await Promise.allSettled([...opening, imports.loading ? imports.done : null]); }
    let lastSelect = 'null';   // the selection last told to the host page (told once per change)
    // a file a scene names, from the host page (element.resolveAsset(name, kind) – notes/player.md stage 4): its URL, Blob or
    // File, or nothing (then the usual places). hostAsset → File, hostAssetUrl → URL (a Blob as an object URL)
    async function hostAssetSource(name, kind) {
        try { return (await options.resolveAsset?.(name, kind)) || null; } catch (err) { console.warn(`[Player] resolveAsset(${name}): ${err.message}`); return null; }
    }
    async function hostAsset(name, kind) {
        const own = await hostAssetSource(name, kind);
        if (!own) return null;
        if (own instanceof Blob) return own instanceof File ? own : new File([own], name);
        const res = await fetch(new URL(String(own), document.baseURI));
        if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
        return new File([await res.blob()], name);
    }
    // the player is the whole page (the RINDR app, app.js): it may reload the page and change its URL (language switch,
    // GPU reset, render client pairing) and offers distributed rendering – an embedded player never touches the page
    const APP_MODE = !!options.appMode;
    // ?engine[=session]: this page is the engine of a remote 3D window (remote/engine-host.js) – the app only
    const ENGINE_PAGE = APP_MODE && new URLSearchParams(location.search).has('engine');
    // the player's own element (<rindr-player>) – keys and file drops count for the whole page with the app (keyScope
    // 'page') or without an element; an embedded player only reacts to events inside it (focus / pointer over it)
    const playerEl = options.element ?? null;
    const pageScope = !playerEl || options.keyScope === 'page';
    const ownsEvent = e => pageScope || e.composedPath().includes(playerEl);
    // the element that takes `ui-hidden` (key U): the page body for the app, an inner root in <rindr-player>
    const uiRoot = options.uiRoot ?? document.body;
    // what fullscreen shows: the whole page for the app, the player's element when embedded
    const fullscreenEl = options.fullscreenElement ?? document.documentElement;
    // size of the view in CSS pixels: the player's view element (for the app as large as the window)
    const viewportEl = dom.getElementById('viewport');
    function viewSize() { return { width: Math.max(1, viewportEl.clientWidth), height: Math.max(1, viewportEl.clientHeight) }; }
    function viewAspect() { const { width, height } = viewSize(); return width / height; }
    // size changes: the window's resize event for the app (timing as before); an embedded player watches its element
    // and applies a new size before its next frame (resizing inside the observer would clear the already drawn canvas –
    // a black frame while dragging)
    // Drawing only while something changes (every player – the app, an embedded one, the engine page; notes/player.md
    // stage 3): a player whose picture is settled (busyReason: nothing loading, fading, moving, animating, the HQ picture
    // done …) stops drawing – its canvas keeps the last frame, no GPU work – until something changes (wake: input in the
    // player, a resize, a load, an export, HQ coming back, a command from a remote UI …); a player out of sight sleeps
    // (unless it loads or exports).
    const rest = { quiet: 0, since: 0, frozen: false, visible: true };
    const QUIET_FRAMES = 60, QUIET_MS = 1500;   // settled this long (frames and time) before it freezes
    function wake(why = 'change') {
        rest.quiet = 0;
        rest.frozen = false;
        rest.why = why;   // (debug: the last reason – getRest)
        rest.woken = true;
    }
    // one more frame of a frozen player, which stays frozen (the remote engine's video: its last picture as a key frame)
    function drawOnce() { rest.once = true; }
    // a frozen player: something changing now (the render loop asks every tick)
    function wakeIfBusy() {
        const why = busyReason();
        // (not `woken`: two HQ players with a picture that always moves would take the engine from each other for good)
        if (why) { const { woken } = rest; wake(why); rest.woken = woken; }
        return !!why;
    }
    // freezing: the last picture stays – the engine of a remote 3D window sends it once more at full quality (toUi.settled)
    // (not an HQ player without the engine: its picture stays – drawn anew it would be the raster view)
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !keepsPicture()) wake('visible'); }, { signal: life.signal });
    const sizeHandlers = [];
    let sizePending = false;
    function onViewSizeChange(fn) {
        if (APP_MODE || !playerEl) window.addEventListener('resize', () => { wake('resize'); fn(); }, { signal: life.signal });
        else sizeHandlers.push(fn);
    }
    const sizeObserver = !APP_MODE && playerEl ? new ResizeObserver(() => { sizePending = true; wake('resize'); }) : null;
    sizeObserver?.observe(viewportEl);   // (a frozen player draws anew)
    life.onEnd(() => sizeObserver?.disconnect());
    function applyPendingSize() {
        if (!sizePending) return;
        sizePending = false;
        for (const fn of sizeHandlers) fn();
    }

    // where the app's files lie (models/, hdr/, oidn/, samplescene/): the page's base path; an embedded player gets its
    // own (notes/player.md)
    const ASSET_BASE = options.assetBase ?? import.meta.env.BASE_URL;
    // model at the start: file name from public/models (app.js: ?model=…) or a URL (<rindr-player src>), otherwise empty
    // scene (open a file via drag & drop)
    const MODEL_FILE = options.model ?? (options.modelUrl ? decodeURIComponent(new URL(options.modelUrl, location.href).pathname.split('/').pop()) : null);
    // the sample scene in public/samplescene at the start (app.js: ?samplescene; openSampleScene)
    const SAMPLE_SCENE = !!options.sampleScene;
    // sub folders allowed (e.g. ?model=folder/scene.gltf – .bin/textures are resolved relative to it)
    const MODEL_URL = options.modelUrl ?? `${ASSET_BASE}models/${(MODEL_FILE || '').split('/').map(encodeURIComponent).join('/')}`;
    // OIDN weights (Apache 2.0, from RenderKit/oidn-weights)
    const DENOISE_WEIGHTS_URL = `${ASSET_BASE}oidn/rt_hdr_alb_nrm.tza`;

    // status text in the middle and progress display at the bottom: what is shown is the engine's (engine/status.js),
    // ui/status-line.js draws it
    const statusLine = createStatusLine(dom, { onOpenFile: () => modelFileInput.click() });
    // engine → UI: what the engine reports to the UI – here direct calls into the panels; a remote engine would send the
    // same messages (notes/render-split.md). More of it further down, where those panels are made.
    // the bar's tools by name (toUi.tool) – filled where each tool is made
    const toolSetters = {};
    let bucketLabels = null;   // (made with the first distributed render)
    const toUi = {
        /** the status line changed (part: 'message' | 'progress' | 'dark') */
        status: (state, part) => statusLine.render(state, part),
        /** a notice card (returns { close() }); dialogs (Promise of the answer) – notice.js, dialog.js */
        notice: o => showPageNotice(o),
        /** the right-click menu at a position (panels with items { label, shortcut, active, disabled, onClick }) */
        quadMenu: (x, y, panels) => quadMenu?.open(x, y, panels),
        /** the IES editor (by the light's key): open it; a light's distribution changed (undo …) – read it again if it is
         *  the one open; the lights now (an editor whose light is gone closes) */
        ies: {
            open: async key => (await iesEditor.get()).open(key),
            reload: key => { if (iesEditor.now?.isOpen && iesEditor.now.lightKey === key) iesEditor.now.load(key); },
            lights: keys => { if (iesEditor.now?.isOpen && !keys.includes(iesEditor.now.lightKey)) iesEditor.now.close(); },
        },
        /** the play bar's state { visible, playing, time, duration, clips, clipIndex } */
        playbar: state => showPlaybar(playbar, state),
        /** the asset window: show/render/refresh (with the rows), hide, drag highlight, the progress of loading textures
         *  from their servers (setRemoteBusy, setRemoteFile, clearRemoteFiles) */
        assets: (method, ...args) => {
            if (['show', 'setRemoteBusy', 'setRemoteFile', 'clearRemoteFiles'].includes(method)) assetsModule.get().then(w => w[method](...(method === 'show' ? [] : args)));
            else assetsModule.now?.[method](...(['render', 'refresh'].includes(method) ? [] : args));
        },
        /** the render clients or the distributed job changed: the list in the settings anew */
        dist: () => distSection?.refresh(),
        /** the node editor: open it on a material (a node shown), follow the material opened in the panel */
        nodes: {
            open: (id, nodeId) => nodeEditor.get().then(editor => {
                editor.open(id);
                if (nodeId) requestAnimationFrame(() => editor.reveal(nodeId));   // laid out first (node sizes)
            }),
            follow: id => { if (nodeEditor.now?.isOpen) nodeEditor.now.open(id); },
        },
        /** the HDRI editor: open it on a description, close it */
        hdri: {
            open: async doc => (await hdriEditor.get()).open(doc),
            close: () => hdriEditor.now?.close(),
        },
        /** a file the engine made (GLB export …): the browser saves it */
        download: file => {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(file);
            a.download = file.name;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        },
        /** a tool's state in the bar (undo/redo: active, title, enabled; explode: active, title) */
        tool: (name, ...args) => toolSetters[name]?.(...args),
        confirm: o => dialogs.confirmDialog(o),
        choice: o => dialogs.choiceDialog(o),
        /** the buckets of a distributed render being worked on (frame, name, progress over the view – ui/bucket-labels.js):
         *  { width, height, pending: [{ x, y, w, h, color, name, progress }] } or null */
        buckets: state => (bucketLabels ??= createBucketLabels(dom.getElementById('viewport'))).draw(state),
        /** the HQ / render status (ui/hq-status.js): path tracing, distributed rendering, values outdated, distributed over */
        hq: {
            pathTracing: data => hqStatus.showPathTracing(data),
            distributed: data => hqStatus.showDistributed(data),
            invalidate: () => hqStatus.invalidate(),
            endDistributed: () => hqStatus.endDistributed(),
        },
        /** the Scene Graph's entries changed (names, flags, the active camera …): its rows are drawn again */
        tree: () => sceneGraph.render(),
        /** the properties panel: the selected entry as plain data (panelItem) or null; then: values of the camera, the
         *  focus, a camera's unsaved state ({ dirty }), the environment preview changed */
        panel: item => properties?.show(item),
        cameraValues: () => properties?.refreshCamera(),
        focusValues: () => properties?.refreshFocus(),
        viewState: state => properties?.refreshViewState(state),
        environmentPreview: () => properties?.refreshEnvironmentPreview(),
        /** the material panel: the selection's materials (ids) – select: the first one opened too (a new selection), else
         *  only marked (after undo/redo); a material opened in a tab */
        selectionMaterials: (ids, { select = true } = {}) => (select ? materialPanel?.setSelection(ids) : materialPanel?.refresh(ids)),
        openMaterial: (id, tab) => materialPanel?.open(id, tab),
    };
    const status = createStatus((state, part) => toUi.status(state, part));
    const showStatus = text => status.show(text);
    const hideStatus = () => status.hide();
    // empty scene: drop hint + "open file" – a player without 'open': no invitation to drop files
    function showDropHint() {
        if (!has('open')) { hideStatus(); return; }
        status.dropHint();
    }
    // the preloader of the page (index.astro): complete the sweep from where its animation stands, fade out, remove
    let preloaderFrames = 0, preloaderStart = null, preloaderGone = false;
    function hidePreloader() {
        const el = options.preloader ?? dom.getElementById('preloader');   // the page's (app) – an embedded player has none
        if (!el || el.dataset.closing) return;
        el.dataset.closing = '1';
        const fill = el.querySelector('[data-fill]');
        fill.style.setProperty('--preloader-sweep', getComputedStyle(fill).getPropertyValue('--preloader-sweep'));   // freeze the sweep where it is
        fill.style.animation = 'none';
        fill.getBoundingClientRect();   // apply before the transition starts
        fill.style.transition = '--preloader-sweep 0.35s ease-out';
        fill.style.setProperty('--preloader-sweep', '100%');
        setTimeout(() => { el.style.opacity = '0'; }, 300);
        setTimeout(() => el.remove(), 900);
    }
    // errors as a notice card at the top (like the other notices) instead of the status line; the empty scene gets its
    // drop hint back once the failed model is cleared away
    function showError(err, { name = '', title = '' } = {}) {
        console.error(err);
        errorLog.count++;
        errorLog.last = err instanceof Error ? err : new Error(String(err));
        emit('error', { message: err?.message || String(err), name: name || null, title: title || null });
        hideStatus();
        showNotice({ id: 'error', icon: 'warning', title: title || (name ? t('status.loadErrorTitle', { name: displayName(name) }) : t('status.errorTitle')), message: err?.message || String(err) });
        setTimeout(() => { if (!rootGroup && !missingModels.length) showDropHint(); });
    }
    // short message, disappears by itself (unless it has been replaced in the meantime)
    const flashStatus = (text, ms) => status.flash(text, ms);

    // Undo/redo (Ctrl+Z / Ctrl+Y), at most 50 steps
    const history = new History({ limit: 50 });
    // a change the user can undo (material, visibility, transform …), its undo/redo: 'rindr-change' { action, label }
    history.addEventListener('change', e => {
        if (!e.detail?.action || e.detail.action === 'clear') return;
        wake('change');   // (a change made without input in the player – the host page's methods, keys – redraws a frozen one)
        emit('change', { ...e.detail });
    });
    // Loading progress (bottom): phase + bar; fraction undefined = indeterminate – shown, and reported to the host page
    function showProgress(text, fraction) {
        wake('progress');   // something is going on: a frozen player draws until it is done
        optimizeWait = null;   // another task takes over the display
        emit('progress', { active: true, text, fraction: status.showProgress(text, fraction) });
    }
    function hideProgress() {
        optimizeWait = null;
        status.hideProgress(() => emit('progress', { active: false, text: null, fraction: null }));
    }
    // a finished task's result in the progress display (full bar) for a moment – unless another task takes it over
    function flashProgress(text, ms = 3000) {
        showProgress(text, 1);
        status.hideProgressLater(text, ms);
    }
    // After loading: the raster view still groups the meshes (render-batcher.js, after the fade-in + 500 ms, then
    // compiles shaders) – "Optimizing display…" stays in the progress display until that is done (render loop)
    let optimizeWait = null;
    function finishProgress() {
        if (!batcher.enabled || viewMode === 'hq') { hideProgress(); return; }
        showProgress(t('status.optimizing'));
        optimizeWait = { rebuilds: batcher.stats.rebuilds, frames: 0, until: performance.now() + 10_000 };
    }
    function checkOptimizeWait() {
        const w = optimizeWait;
        if (!w) return;
        w.frames++;
        const done = batcher.stats.rebuilds > w.rebuilds
            // nothing to group (fade-in over, meshes compared this frame, no change pending)
            || (w.frames > 2 && !fading.size && batcher.synced && !batcher.pending)
            || performance.now() > w.until || viewMode === 'hq' || !batcher.enabled;
        if (done) hideProgress();
    }
    // Lets the browser paint the progress display before a long synchronous step (a hidden tab paints nothing and gets no
    // animation frames – a render client in a background tab, distributed rendering: go on at once)
    const afterPaint = () => (document.hidden ? Promise.resolve() : new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve))));

    // --- Scene, camera, renderer ---
    const scene = new THREE.Scene();

    // PhysicalCamera (PerspectiveCamera + aperture/focus plane) for depth of field in the path tracer
    const DEFAULT_VIEW_ANGLE = 45;   // the start camera's field of view (key P returns to it)
    const camera = new PhysicalCamera(DEFAULT_VIEW_ANGLE, viewAspect(), 0.01, 1000);
    const dof = new DepthOfField(camera);
    // camera position is computed automatically after loading

    // GPU adapter, device and WebGPU renderer (falls back to WebGL2 without WebGPU – then without path tracing): once per
    // page (runtime.js). Waiting for the GPU after a reset is shown here.
    const distributedLoading = APP_MODE ? loadDistributed() : null;
    // the interface parts this player has (player/features.js; the app: all): their modules load alongside the GPU start
    // and are built at the same spot as before – the order of listeners, toolbar buttons and elements stays
    // the engine of a remote 3D window has no panels – only what acts in the 3D view (gizmo, explosion, section plane,
    // cameras, animation, opening/saving/exporting); its UI page has the panels (&panels keeps them: tests compare them)
    const ENGINE_FEATURES = 'transform explode section views animation open save export render';
    const features = resolveFeatures(ENGINE_PAGE && !new URLSearchParams(location.search).has('panels') ? ENGINE_FEATURES : options.features ?? (playerEl ? '' : 'all'));
    const has = f => features.has(f);
    // derived: undo/redo/reset with any editing part, the hide-UI key/button with any panel, the toolbar with any of its tools
    const editing = ['properties', 'materials', 'transform', 'explode', 'section', 'views'].some(has);
    const panels = ['scene-graph', 'properties', 'materials', 'view-cube', 'setup'].some(has);
    // selecting parts by click (and Ctrl+A, the highlight) – with a part that works on the selection
    const selecting = ['scene-graph', 'properties', 'transform', 'materials'].some(has);
    const toolbarWanted = !(ENGINE_PAGE && !has('view-modes')) && (APP_MODE || editing || panels || ['view-modes', 'render', 'ki', 'save', 'open', 'export', 'setup', 'fullscreen'].some(has));
    const uiLoading = Promise.all([
        has('properties') ? import('./properties.js') : null,
        has('materials') ? Promise.all([import('./material-panel.js'), import('./material-thumbs.js')]) : null,
        // material previews: an engine part (also for the engine of a remote 3D window, which has no panels)
        has('materials') || ENGINE_PAGE ? import('./material-thumbs.js') : null,
        has('setup') ? Promise.all([import('./setup-menu.js'), import('./about.js'), import('./ki-gemini.js'), import('./float-window.js'), import('./ui/setup-gui.js')]).then(m => Object.assign({}, ...m)) : null,
        toolbarWanted ? import('./view-mode.js') : null,
        has('view-cube') ? import('./view-cube.js') : null,
        has('transform') ? Promise.all([import('./transform.js'), import('./quad-menu.js')]).then(m => Object.assign({}, ...m)) : null,
    ]).then(([propertiesModule, materialModules, thumbsModule, setupModules, toolbarModule, viewCubeModule, transformModules]) => ({ propertiesModule, materialModules, thumbsModule, setupModules, toolbarModule, viewCubeModule, transformModules }));
    let runtime;
    try {
        runtime = await getRuntime({
            onWaiting: () => { hidePreloader(); showStatus(t('gpu.waiting')); },
            onWaitEnd: () => hideStatus(),
        });
    } catch (err) {
        // neither WebGPU nor WebGL2 (e.g. no GPU and no software renderer in the browser): say so instead of a blank page
        console.error(err);
        hidePreloader();
        showStatus(t('status.noRenderer'));
        throw err;
    }
    // webgpuBlocked: WebGPU present but no adapter – usually the browser withholds the GPU after a reset (until it is
    // restarted completely), otherwise graphics card/driver are not supported; gpuRecovering: a GPU reset in this tab before
    const { adapter, renderer, webgpuBlocked, gpuRecovering } = runtime;
    // this player's canvas: the first player of the page takes the renderer's own; without WebGPU (WebGL2) the renderer
    // draws only into that one – every later player says so instead (notes/player.md, stage 3)
    const ownCanvas = claimCanvasTarget(renderer);
    if (!ownCanvas && !renderer.backend?.isWebGPUBackend) {
        hidePreloader();
        showStatus(t('status.onlyFirstPlayer'));
        throw new Error('without WebGPU only the first player of a page renders');
    }
    // distributed rendering: the app's from the start, a player's with its first render over the render manager
    // (ensureRenderMaster)
    let dist = distributedLoading ? await distributedLoading : null;
    const uiModules = await uiLoading;
    // default tone curve Neutral (user, Oct. 2026): material colours come out as set up – ACES bent mid tones and hues (a
    // 25 % black floor needed the lights at 0.55 to read right); ACES, AgX & co. stay selectable in the camera panel
    const DEFAULT_TONE_MAPPING = THREE.NeutralToneMapping;
    // this player's tone curve and exposure (camera panel, scene, views, splats): kept here and on the shared renderer only
    // while this player is the current one (runtime.js usePlayer → enter) – same names as on the renderer
    const tone = {
        curve: DEFAULT_TONE_MAPPING, exposure: 1.0,
        get toneMapping() { return this.curve; },
        set toneMapping(v) { this.curve = v; if (currentPlayer() === player) renderer.toneMapping = v; },
        get toneMappingExposure() { return this.exposure; },
        set toneMappingExposure(v) { this.exposure = v; if (currentPlayer() === player) renderer.toneMappingExposure = v; },
    };
    // this player on the page's renderer (runtime.js): its canvas – the first player takes the renderer's own, every later
    // one a canvas target of its own – and its state on the renderer, applied when it becomes the current player. Calls
    // that act on the canvas outside the render loop (size, pixel ratio) make it the current one first (usePlayer).
    const canvasTarget = ownCanvas ?? new THREE.CanvasTarget(THREE.createCanvasElement());
    const canvasEl = canvasTarget.domElement;
    const player = {
        renderer, ct: canvasTarget, frame: null,
        enter() { renderer.toneMapping = tone.curve; renderer.toneMappingExposure = tone.exposure; this.refreshMedia?.(); },
        refreshMedia: null,   // its path tracer media (clouds, grid volumes, splats) – set once those systems exist
        // drawn while its element is in the page (taken out by the page's framework: no frames until it is back), in sight
        // and not frozen – a load or an export draws anyway (imports stream through the render loop)
        // – a frozen one wakes by itself as soon as something registers as changing (busyReason: a flight, an explosion, an
        // animation, a bake, HQ restarting … started from anywhere – keys, the host page, a timer)
        awake: () => (!options.element || options.element.isConnected)
            && ((rest.visible && (!rest.frozen || rest.once || wakeIfBusy())) || imports.loading || !!exportRequest || !!captureRequest),
    };
    usePlayer(player);
    // the canvas' pixels per CSS pixel: the screen's, unless the view is larger than the GPU's biggest texture (a very tall
    // embedded player – its box is the page's business) – then less, instead of a validation error and no picture
    const maxTextureSize = () => renderer.backend?.device?.limits?.maxTextureDimension2D || 8192;
    // pixel ratio: the screen's – or, as the engine of a remote 3D window, the one the UI asks for (remote/engine-host.js)
    let pixelRatioOverride = null;
    const bufferRatio = () => { const { width, height } = viewSize(); return Math.min(pixelRatioOverride ?? (window.devicePixelRatio || 1), maxTextureSize() / Math.max(width, height)); };
    renderer.setSize(viewSize().width, viewSize().height);
    renderer.setPixelRatio(bufferRatio());
    // ambient occlusion of the raster view: its hook into the materials' lighting goes in before any shader is built
    const rasterAO = new RasterAO(renderer);
    rasterAO.install();
    // glass of the raster view: the real path through the object (glass-refraction.js), with the opaque depth of rasterAO
    const glassRefraction = new GlassRefraction(renderer, rasterAO);
    const groundCaustics = new GroundCaustics(renderer);
    groundCaustics.onReady = () => wake('caustics');
    const reflections = new ScreenReflections(renderer, rasterAO);   // nearby parts in polished metal
    reflections.probe.onDue = () => wake('reflections');
    // Basic view: each model material drawn as a plain twin with its base colour (basic-view.js, swapped while drawing)
    const basicView = new BasicView(renderer, scene);
    life.onEnd(setPlainView(s => basicView.active && s === scene));   // helper groups (wool fibres) out of Basic
    // tone mapping curves selectable in the camera panel ("Image"); key = stored value. "none" = linear: the exposure times
    // the value, clipped – as a render's plain image (pbrt). three's NoToneMapping skips the exposure (the slider did
    // nothing with this curve), so it is LinearToneMapping; splat scenes still switch to NoToneMapping themselves (their
    // colours are display values) – shown as "none" too.
    const TONE_MAPPINGS = {
        aces: THREE.ACESFilmicToneMapping, agx: THREE.AgXToneMapping, neutral: THREE.NeutralToneMapping,
        reinhard: THREE.ReinhardToneMapping, cineon: THREE.CineonToneMapping, none: THREE.LinearToneMapping,
    };
    const toneMappingKey = () => (tone.toneMapping === THREE.NoToneMapping ? 'none'
        : Object.keys(TONE_MAPPINGS).find(k => TONE_MAPPINGS[k] === tone.toneMapping) || 'neutral');
    // Bloom / chromatic aberration (camera panel): the image then goes through an HDR target
    const lens = new LensEffects(renderer);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFShadowMap; // PCFSoftShadowMap does not exist under WebGPU
    dom.getElementById('viewport').appendChild(canvasEl);
    // an embedded player takes keys while focused: a click into the view focuses it (the app: keys for the whole page)
    if (!pageScope) canvasEl.addEventListener('pointerdown', () => playerEl.focus({ preventScroll: true }), { signal: life.signal });

    const controls = new OrbitControls(camera, canvasEl);
    controls.enableDamping = false;

    // Environment shared by rasterizer and path tracer
    scene.environment = createStudioEnvironment();
    scene.environmentIntensity = 0.8;

    // --- Lighting (in one group -> can be toggled together in the Scene Graph) ---
    const lightsGroup = new THREE.Group();
    lightsGroup.name = t('sceneEntries.lights');
    scene.add(lightsGroup);

    // default lights white and calibrated with the Neutral curve: a lit 25 % black floor reads ~192 (sample scene)
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.25);
    ambientLight.name = t('sceneEntries.ambientLight');
    lightsGroup.add(ambientLight);

    const dirLight1 = new THREE.DirectionalLight(0xffffff, 1.875);
    dirLight1.position.set(5, 10, 7);
    dirLight1.castShadow = true;
    dirLight1.shadow.mapSize.width = 2048;
    dirLight1.shadow.mapSize.height = 2048;
    dirLight1.shadow.bias = -0.0005;
    dirLight1.name = t('sceneEntries.mainLight');
    lightsGroup.add(dirLight1);

    const dirLight2 = new THREE.DirectionalLight(0xffffff, 0.94);
    dirLight2.position.set(-8, 5, -5);
    dirLight2.castShadow = true;
    dirLight2.shadow.mapSize.width = 2048;
    dirLight2.shadow.mapSize.height = 2048;
    dirLight2.shadow.bias = -0.0005;
    dirLight2.name = t('sceneEntries.fillLight');
    lightsGroup.add(dirLight2);
    // lights of the scene (scene-lights.js): the ambient light plus any number of others ("+ Light"); main and fill light
    // are the defaults of a new scene, ordinary lights otherwise. Keys of the Scene Graph: the first three as before
    // (saved selections / hidden states), new ones by a counter
    [ambientLight, dirLight1, dirLight2].forEach((light, i) => {
        light.userData.key = 'light-' + i;
        light.userData.rindr = { kind: lightKind(light), strength: light.intensity, size: 1 };
    });
    let lightSeq = 2;
    const lightRefs = new Map();   // Scene Graph key → WeakRef(light) (lightByKey)
    const sceneLights = () => lightsGroup.children.filter(l => l.isLight);
    // lights with a raster shadow map (one pass each; point lights: six)
    const shadowLights = () => sceneLights().filter(l => l.shadow);
    const directionalLights = () => sceneLights().filter(l => l.isDirectionalLight);
    // the main light of the splat passes (shadow of models on the scan, opacity map, relit splats): the first shown
    // directional light
    const mainLight = () => directionalLights().find(l => shownInScene(l)) ?? directionalLights()[0] ?? null;

    // --- Section plane: the model hangs in its ClippingGroup ---
    const slicer = new Slicer();
    scene.add(slicer.group, slicer.object);

    // Raster: meshes with the same geometry + material drawn as one InstancedMesh (render-batcher.js) – the
    // individual meshes stay for everything else; picking raycasters therefore also test BATCH_LAYER.
    // Large models: distant instances with fewer triangles (cluster LOD, lod/lod-store.js – built in the background)
    const lodParam = new URLSearchParams(location.search).get('lod');
    const batcher = new RenderBatcher({
        renderer, scene, parent: slicer.group,
        roots: () => [rootGroup, ...extraModels.map(x => x.root)],
        lods: lodParam === '0' || (lodParam === null && !LOD.enabled) ? null : new ClusterLods(),
        lodCamera: () => camera,
        lodAllVisible: () => fisheyeEnabled(),   // the fisheye shows more than the camera frustum
        // occlusion culling (occlusion-culling.js) – not while another view draws the batches: shadow maps due (they see
        // the whole model), section plane (opens what was inside), splat scenes (their passes draw the models from other
        // views)
        occlusion: new OcclusionCuller(renderer),
        occlusionAllowed: () => !slicer.enabled && !splatMesh
            && !shadowLights().some(l => l.castShadow && (l.shadow.needsUpdate || l.shadow.autoUpdate)),
    });
    if (Number(lodParam) > 0) batcher.lod.threshold = Number(lodParam);
    const batchingParam = new URLSearchParams(location.search).get('batching');
    batcher.setEnabled(batchingParam !== null ? batchingParam !== '0' : RASTER.batching);
    slicer.capBatches = () => batcher.meshes;
    // shadow of models added to a splat scene on the splats (splat-shadow.js) – drawn after a frame when something changed
    const splatShadow = new SplatShadow();
    // shadow of the splats on the models (through the main light's shadow) and the relit splats' own shadow
    const splatOpacity = new SplatOpacity(SPLATS.opacitySize);
    // (attached to the main light – moves along when another becomes the main light, syncSplatLight)
    let splatLight = dirLight1;
    splatOpacity.attachTo(dirLight1);
    function syncSplatLight() {
        const main = mainLight();
        if (!main || main === splatLight) return;
        if (splatLight) splatLight.shadow.shadowNode = null;
        splatOpacity.attachTo(main);
        splatLight = main;
        splatOpacity.markDirty();
    }
    // scan as the models' environment: reflections + image-based light (splat-environment.js)
    const splatEnv = new SplatEnvironment(renderer, SPLATS.environment.size);
    // splats in HQ: baked into a density + colour grid, traced as a volume like the clouds (splat-volume.js)
    const splatVolume = new SplatVolume();
    // splats in the volumetric light shafts: opacity map along the shafts' sun (the HDRI's brightest point – a stand-in
    // light outside the scene gives its direction) – shadow wedges of a smoke splat in the beams (volume-shafts.js)
    const shaftOpacity = new SplatOpacity(512);
    const shaftSun = new THREE.DirectionalLight();
    shaftSun.visible = true;
    let shaftOpacitySig = '';
    // bounds of the models added to a splat scene (AO radius, environment probe) – recomputed after changes
    const splatModels = { box: new THREE.Box3(), dirty: true };
    function splatModelsBox() {
        if (splatModels.dirty) {
            splatModels.dirty = false;
            splatModels.box.makeEmpty();
            for (const x of extraModels) if (x.holder.visible) splatModels.box.union(new THREE.Box3().setFromObject(x.holder));
        }
        return splatModels.box;
    }

    // Light shadow maps only when something changed (two passes over the whole model, large assembly: ~16 ms CPU per
    // frame). The lights stand still relative to the scene – orbiting the camera changes nothing. Redrawn when:
    // the batcher's per-frame comparison reports a change (matrix, shown/hidden, geometry, material, new/removed
    // mesh, skinning/morphs), a light or its shadow camera/the section plane changed (shadowInputs), a material
    // was edited, parts are fading in. Without the batcher (?batching=0): every frame as before.
    let shadowInputs = '';
    let shadowsOn = true;   // false in Basic (setViewMode) – own flag: material events can fire before viewMode exists
    const shadowsWanted = () => shadowsOn;
    // During an import the light shadows and the ground shadow are redrawn at most every IMPORT_SHADOW_MS: parts stream in
    // and fade in all the time, every frame redrew both – as much main-thread time as the picture itself (large assembly
    // ~30 of 60 ms per frame, the frames came that much more rarely: IMPORT_RENDER_WAIT). A pending update is kept and
    // drawn with the next due frame; after the import every frame again.
    const IMPORT_SHADOW_MS = 1000;
    const importShadows = { pending: false, last: 0, contactPending: false, contactLast: 0 };
    function markShadowsDirty() {
        wake('shadows');
        lens.volume.markDirty();   // volumetric light shafts: sun depth map (also in Basic)
        splatShadow.markDirty();   // models on a splat scene
        splatOpacity.markDirty();  // splats on the models
        splatEnv.markDirty();      // scan as the models' environment (captured once they rest)
        splatModels.dirty = true;
        rasterAO.markDirty();      // raster ambient occlusion: new snapshot
        reflections.probe.markDirty();   // the metal's surroundings
        if (!shadowsWanted()) return;
        if (loadRender.active) { importShadows.pending = true; return; }
        for (const light of shadowLights()) light.shadow.needsUpdate = true;
    }
    // light shadows that waited during an import: due now? (updateShadowMaps, every drawn frame)
    function flushImportShadows(now) {
        if (!importShadows.pending || (loadRender.active && now - importShadows.last < IMPORT_SHADOW_MS)) return;
        importShadows.pending = false;
        importShadows.last = now;
        if (shadowsWanted()) for (const light of shadowLights()) light.shadow.needsUpdate = true;
    }
    batcher.onChange = markShadowsDirty;
    // the AO pre-pass's variants of new batches compile with them (otherwise its first draw builds them synchronously)
    batcher.compilePasses.push(compile => rasterAO.compile(scene, slicer.group, compile));
    function updateShadowMaps() {
        const live = !batcher.enabled && shadowsWanted();
        for (const light of shadowLights()) light.shadow.autoUpdate = live;
        if (live || !shadowsWanted()) return;
        const sig = shadowLights().map(l => {
            const c = l.shadow.camera;
            return [l.uuid, l.visible, l.castShadow, ...l.position.toArray(), ...l.quaternion.toArray(), ...(l.target?.position.toArray() ?? []),
                l.angle ?? '', l.penumbra ?? '', c.left, c.right, c.top, c.bottom, c.near, c.far, l.shadow.mapSize.x, l.shadow.mapSize.y, l.shadow.bias, l.shadow.normalBias, l.shadow.radius].join();
        }).join('|') + `|${lightsGroup.visible}|${slicer.group.enabled}|${slicer.plane.normal.toArray()}|${slicer.plane.constant}`;
        if (sig !== shadowInputs || fading.size) { shadowInputs = sig; markShadowsDirty(); }
        flushImportShadows(performance.now());
    }

    // Directional lights: keep the direction, adapt distance and shadow camera to the model size
    // (the default shadow camera of ±5 units would be far too small for models in mm). The direction is taken from the
    // centre the lights aim at (lightCenter) – from the origin it drifted with every refit when the centre was elsewhere;
    // a light moved by hand or restored from a scene keeps its new direction (rememberLightDirection)
    const LIGHT_DIRECTIONS = new Map();
    const lightCenter = new THREE.Vector3();
    function rememberLightDirection(light) {
        LIGHT_DIRECTIONS.set(light, light.position.clone().sub(lightCenter).normalize());
    }
    function fitShadows(size, center = new THREE.Vector3()) {
        for (const light of lightsGroup.children) {
            // point / spot / area lights: keep their place relative to the model, strength → intensity (scene-lights.js)
            if (LOCAL_KINDS.has(lightKind(light))) {
                refitLight(light, { fromCenter: lightCenter, toCenter: center, size });
                if (light.shadow) fitLocalShadow(light, size);
                continue;
            }
            if (!light.isDirectionalLight) continue;
            if (!LIGHT_DIRECTIONS.has(light)) rememberLightDirection(light);
            const before = light.position.clone();
            light.position.copy(LIGHT_DIRECTIONS.get(light)).multiplyScalar(size * 2).add(center);
            debugLog(`[Lights] fit ${light.name}: ${before.toArray().map(v => v.toFixed(0))} → ${light.position.toArray().map(v => v.toFixed(0))} (size ${size.toFixed(0)})`);
            light.target.position.copy(center);
            light.target.updateMatrixWorld();
            const cam = light.shadow.camera;
            const extent = size * 1.5;   // model + shadow cast onto the ground
            cam.left = -extent; cam.right = extent; cam.top = extent; cam.bottom = -extent;
            cam.near = size * 0.01;
            cam.far = size * 5;
            cam.updateProjectionMatrix();
            light.shadow.bias = -0.0005;
            light.shadow.normalBias = size * 0.002;
            light.updateMatrixWorld();
        }
        lightCenter.copy(center);
        lightSize = size;
    }
    let lightSize = 1;   // scene size the lights were last fitted to (new lights, strength of local lights)
    // shadow camera of a spot / point light: near/far from the scene size (three.js sets the spot's angle itself)
    function fitLocalShadow(light, size) {
        const cam = light.shadow.camera;
        cam.near = size * 0.01;
        cam.far = size * 20;
        cam.updateProjectionMatrix();
        light.shadow.bias = -0.0005;
        light.shadow.normalBias = size * 0.002;
    }

    // --- Pathtracing (three-gpu-pathtracer, WebGPU) ---
    const pathTracing = new PathTracingView(renderer, { denoiseWeightsUrl: DENOISE_WEIGHTS_URL });
    // the page's path tracing engine came back from another player (pathtracer.js claim): this player's scene into it again
    pathTracing.onAttach = () => { wake('attach'); prepareSplatVolume(); updatePathTracingScene(); };
    // an HQ player without the engine: its last picture stays on the canvas (or the raster view until it gets the engine)
    function keepsPicture() { return viewMode === 'hq' && pathTracing.enabled && !pathTracing.owner; }
    // it draws again after all (a change, input, a method of the host page): raster view for now, HQ waits its turn again
    function requeueHQ() {
        if (!keepsPicture()) return;
        pathTracing.finished = null;
        if (!rest.woken || imports.loading) return;   // (loading: takes the scene over at its end)
        rest.woken = false;
        if (playerCount() > 1 && !pathTracing.queued) updatePathTracingScene();
    }
    // the engine went to another player: this one keeps its HQ picture on the canvas (frozen) until it is worked with
    pathTracing.onDetach = () => { if (playerCount() > 1) rest.frozen = true; };
    pathTracing.onBeams = () => { wake('beams'); loadRender.force = true; };
    pathTracing.onDenoiseFailed = () => {
        wake('denoise');
        showNotice({ id: 'denoise-failed', icon: 'warning', title: t('pathtracing.denoiseFailed.title'), message: t('pathtracing.denoiseFailed.message'), timeout: 15000 });
    };
    pathTracing.element = playerEl;   // several HQ players wait for the engine in the order of the page
    pathTracing.onUse = () => usePlayer(player);   // its work outside the render loop (buckets, passes) on this player
    // HQ belongs to the player the user works with (several players on a page): pressing, scrolling or a key in this
    // player while it shows HQ takes the engine from another one (that one's picture waits until this one is done)
    const takeHQ = () => {
        if (playerCount() < 2 || viewMode !== 'hq' || !pathTracing.enabled || pathTracing.owner) return;
        if (pathTracing.claim({ force: true })) updatePathTracingScene();
    };
    for (const type of ['pointerdown', 'wheel']) canvasEl.addEventListener(type, takeHQ, { passive: true, signal: life.signal });
    window.addEventListener('keydown', e => { if (ownsEvent(e)) takeHQ(); }, { signal: life.signal });
    // path tracer modules: not in the start bundle – loaded when the browser is idle after the start, so
    // switching to HQ later does not wait for the download (setScene() waits for it if HQ comes earlier). An embedded
    // player in the Default view leaves them out (~420 KB): HQ (key 3) then loads them first (notes/player.md "lean")
    if (APP_MODE || !playerEl || options.mode === 'hq') (window.requestIdleCallback || (fn => setTimeout(fn, 1500)))(() => {
        if (!life.ended) pathTracing.load().catch(err => console.warn('[Pathtracer] preload failed:', err));
    }, { timeout: 4000 });

    // GPU errors (e.g. model too large for the buffer limits): switch path tracing off instead of
    // flooding the console with follow-up errors. Print each message only once.
    const loggedGpuErrors = new Set();
    life.onEnd(onRendererError(renderer, info => {
        if (!info.message?.includes('due to a previous error') && !loggedGpuErrors.has(info.message)) {
            loggedGpuErrors.add(info.message);
            console.error(`WebGPU ${info.type}: ${info.message}`);
        }
        // only buffer/memory errors concern the path tracer (model too large) – not raster errors that merely mention a
        // buffer ("Vertex buffer slot 0 … was not set" of an overlay pass switched HQ off)
        const message = info.message || '';
        if (pathTracing.ready && /buffer|binding size|out of memory/i.test(message) && !/vertex buffer slot|index buffer/i.test(message)) pathTracing.fail(message);
    }));
    // During movement (mouse pressed, zoom) rasterizer, afterwards path tracing again
    controls.addEventListener('start', () => { releaseExportScale(); releaseRenderView(); pathTracing.beginInteraction(); });
    // near plane of a file camera's clip start (flyToView) – given up when the user moves the camera
    let clipNear = null;
    controls.addEventListener('start', () => { if (clipNear) { clipNear = null; camera.near = Math.min(camera.near, camera.position.distanceTo(controls.target) * 0.001); camera.updateProjectionMatrix(); } });
    controls.addEventListener('end', () => pathTracing.endInteraction());
    controls.addEventListener('change', () => pathTracing.updateCamera());
    if (!pathTracing.supported) console.warn('WebGPU not available – path tracing disabled.');

    // --- Environment: HDRI as light, optionally as background and as ground projection with shadows ---
    let studioTexture = scene.environment;   // built-in studio: small at first, replaced by the 4k version (upgradeStudio)
    const vignette = new VignetteBackground();   // default background when the HDRI is not shown
    scene.background = vignette.texture;
    vignette.update(camera, scene);
    pathTracing.backgroundFollowsCamera = true;
    const ground = new GroundProjection();
    if (groundCaustics.enabled) ground.leaveOut(groundCaustics.cover);
    ground.setEnvironment(studioTexture);
    const dome = new BackgroundDome();   // HDRI background as a finite dome (perspective when zooming)
    const codeBackground = new CodeBackground();   // style "Code in space": the background as glyph rain (code-look.js)
    // Contact shadow under the model in the raster preview (with "ground shadow"); recomputed when parts move
    // or change visibility (updateTransforms), continuously while editing (gizmo, explode) or loading
    const contactShadow = new ContactShadow();
    let contactLive = false;
    {
        const { updateTransforms, pauseForEdit, resumeAfterEdit } = pathTracing;
        pathTracing.updateTransforms = function (...a) { contactShadow.markDirty(); return updateTransforms.apply(this, a); };
        pathTracing.pauseForEdit = function (...a) { contactLive = true; return pauseForEdit.apply(this, a); };
        pathTracing.resumeAfterEdit = function (...a) { contactLive = false; contactShadow.markDirty(); return resumeAfterEdit.apply(this, a); };
    }
    scene.add(ground.mesh);
    slicer.capExclude.push(ground.mesh);
    // closed cut surfaces only for closed bodies: STEP solids (not surface models), other meshes checked
    slicer.capRoot = () => rootGroup;
    slicer.isClosed = mesh => {
        if (mesh.userData.cadAnnotation) return false;   // lines/texts of drawings (not drawn by the raster camera anyway)
        if (mesh.userData.closedSolid !== undefined) return mesh.userData.closedSolid;   // additional STEP model
        const inst = model?.type === 'step' && currentPlan ? currentPlan.instances[mesh.userData.instance] : null;
        if (inst) return !currentPlan.solids[inst.solid]?.surface;
        return isClosedGeometry(mesh.geometry);
    };
    // Special systems that only matter when the scene uses them – cloud and grass materials, voxel volumes: loaded with
    // the first such material or volume (notes/player.md "lean"). Until then a stand-in answers the same calls with
    // nothing; each keeps its place in the scene (an empty group now, the real system's group hangs in it later – the
    // drawing order stays as it was).
    const modelRoots = () => [rootGroup, ...extraModels.map(x => x.root)];
    let specialScan = false;   // a material changed: look whether a stand-in's system is needed now (render loop)
    const cloudsSlot = new THREE.Group(), gridSlot = new THREE.Group();
    cloudsSlot.name = 'clouds slot'; gridSlot.name = 'grid volumes slot';
    scene.add(cloudsSlot);
    // cloud material (clouds.js): one volume per cloud material over the meshes that carry it (before the environment:
    // apply() hands it the light)
    let cloudLight = null;   // the environment handed to the stand-in (setEnvironment), passed on to the real system
    let clouds = {
        stub: true, volumes: [], group: cloudsSlot,
        update() {}, invalidate() { specialScan = true; }, previewFor: () => null,
        setEnvironment(...args) { cloudLight = args; },
    };
    let cloudsLoading = null;
    const ensureClouds = () => (cloudsLoading ??= import('./materials/clouds.js').then(({ CloudSystem }) => {
        const system = new CloudSystem(cloudsSlot, modelRoots, () => (ground.enabled ? ground.groundY : null), () => lightsGroup.children);
        system.onChange = () => { pathTracing.updateTransforms(); pathTracing.updateMaterials(); markShadowsDirty(); };
        // override passes (contour, contact shadow, …) leave the boxes out; Basic keeps them
        system.attach(renderer);
        if (cloudLight) system.setEnvironment(...cloudLight);
        clouds = system;
        clouds.invalidate();
        loadRender.force = true;
        // its proxy boxes are new meshes of the scene: a path tracing scene built before has none of them (the cloud was
        // missing in HQ when the system came after the scene – it loads with the first cloud material)
        invalidatePathTracing();
        updatePathTracingScene();
    }));
    // grid volumes (smoke, clouds, fire from voxel grids – VDB files, pbrt media; volumes/grid-volumes.js): proxies in the
    // scene, media for the path tracer's volume walk – the system comes with the first model that has volumes
    scene.add(gridSlot);
    let gridVolumes = { stub: true, active: false, set() {}, volumesOf: () => [], outline() {}, clear() {}, restyle() {}, update() {} };
    // the volumes of a loaded model: each on its own Scene Graph node (volume.node – shown, hidden, selected, moved like any
    // object; counted as one part there, otherwise the tree leaves the row out), its box for pivot, size and framing
    // (userData.volumeBox – transform.js meshBox, frameFit, modelBox)
    // hair (curves/curve-mesh.js) in the scene – its raster lines need the key light every frame (meshes of removed models
    // drop out: no longer under the scene)
    const hairMeshes = new Set();
    const hairShown = () => {
        for (const m of hairMeshes) {
            let o = m;
            while (o.parent) o = o.parent;
            if (o !== scene) hairMeshes.delete(m);
        }
        return hairMeshes.size > 0;
    };
    // their look (density, colour, anisotropy, glow – Properties panel): volume-look.js, loaded with the first volume panel
    let volumeLookApi = null;
    const loadVolumeLook = async () => (volumeLookApi ??= await import('./volumes/volume-look.js'));
    function setVolumeLook(volume, patch, { mergeKey, record = true } = {}) {
        if (!volumeLookApi) return;
        const before = { ...volume.look }, after = { ...before, ...patch };
        if (JSON.stringify(after) === JSON.stringify(before)) return;   // nothing changed: no undo step
        const apply = (look, refresh) => {
            volume.look = { ...look };
            volumeLookApi.applyLook(volume);
            gridVolumes.restyle();
            pathTracing.reset();
            loadRender.force = true;
            if (refresh && selection) showProperties();
        };
        apply(after, false);
        if (record) history.record({ label: t('properties.volume.undo'), mergeKey, undo: () => apply(before, true), redo: () => apply(after, true) });
    }
    // a saved scene: the looks of a model's volumes in their order (volume-look.js loaded on demand)
    async function setVolumeLooks(rm, looks) {
        const volumes = gridVolumes.volumesOf(rm.root);
        if (!looks?.length || !volumes.length) return;
        await loadVolumeLook();
        volumes.forEach((v, i) => { if (looks[i]) setVolumeLook(v, looks[i], { record: false }); });
    }
    // wool material (wool.js): fibre shells over the meshes that carry it; the path tracer intersects the same fibres
    // (wool-pt.js) from the material's stand-in – a new fibre length = new material data, maybe new BVH bounds
    const wool = new WoolSystem(scene, () => [rootGroup, ...extraModels.map(x => x.root)], () => environment?.modelSize ?? 1);
    wool.onChange = () => { pathTracing.updateMaterials(); pathTracing.reset(); };
    wool.onBounds = () => { invalidatePathTracing(); updatePathTracingScene(); };   // BVH bounds over the fibres (wool-bounds.js)
    wool.attach(renderer);
    // grass material (grass.js): real blades over the meshes that carry it – raster and path tracer draw the same geometry;
    // new blades = new path tracer scene, moved/hidden ones = its transforms (system with the first grass material)
    const grassSlot = new THREE.Group();
    grassSlot.name = 'grass slot';
    scene.add(grassSlot);
    let grass = { stub: true, group: grassSlot, fading: false, update() {}, invalidate() { specialScan = true; }, previewFor: () => null };
    let grassLoading = null;
    const ensureGrass = () => (grassLoading ??= import('./materials/grass.js').then(({ GrassSystem }) => {
        const system = new GrassSystem(grassSlot, modelRoots, () => environment?.modelSize ?? 1);
        system.onChange = () => { pathTracing.updateMaterials(); pathTracing.reset(); };
        system.onMove = () => { pathTracing.updateTransforms(); markShadowsDirty(); };
        system.onGeometry = () => { invalidatePathTracing(); updatePathTracingScene(); markShadowsDirty(); };
        // the blades block the sun in the light shafts' depth passes (volume-shafts.js) like any mesh
        system.attach(renderer, () => { try { return [lens.volume.sunDepthMaterial, lens.volume.camDepthMaterial]; } catch { return null; } });
        system.onProgress = grassProgressHook;
        grass = system;
        grass.invalidate();
        loadRender.force = true;
    }));
    // hair material (materials/hair.js): real fibres filling the shape or growing from the surface – the path tracer traces
    // them with the hair model, the raster draws lines (curves/curve-mesh.js); system with the first hair material
    const hairSlot = new THREE.Group();
    hairSlot.name = 'hair slot';
    scene.add(hairSlot);
    let hair = { stub: true, group: hairSlot, update() {}, invalidate() { specialScan = true; }, previewFor: () => null };
    let hairLoading = null;
    const ensureHair = () => (hairLoading ??= import('./materials/hair.js').then(({ HairSystem }) => {
        const system = new HairSystem(hairSlot, modelRoots);
        system.onChange = () => { pathTracing.updateMaterials(); pathTracing.reset(); };
        system.onMove = () => { pathTracing.updateTransforms(); markShadowsDirty(); };
        system.onGeometry = () => { invalidatePathTracing(); updatePathTracingScene(); markShadowsDirty(); loadRender.dirty = true; };
        system.onMesh = mesh => hairMeshes.add(mesh);   // the raster lines' light (hairShown)
        system.attach(renderer);
        system.onProgress = hairProgressHook;
        hair = system;
        hair.invalidate();
        loadRender.force = true;
    }));
    // a stand-in's system needed now? (cloud/grass/hair material on a model – checked in the render loop after a change)
    function checkSpecialSystems() {
        if (!specialScan) return;
        specialScan = false;
        let cloud = !clouds.stub, grassy = !grass.stub, hairy = !hair.stub;
        if (cloud && grassy && hairy) return;
        for (const root of modelRoots()) root?.traverse(o => {
            const m = o.isMesh && !Array.isArray(o.material) ? o.material : null;
            if (!m) return;
            cloud ||= !!m.userData?.cloud;
            grassy ||= !!m.userData?.grass;
            hairy ||= !!m.userData?.hair;
        });
        if (cloud && clouds.stub) ensureClouds();
        if (grassy && grass.stub) ensureGrass();
        if (hairy && hair.stub) ensureHair();
    }
    // a material preview (material-thumbs.js) of a cloud/grass/hair material: its system first
    async function specialPreview(material, radius) {
        if (material.userData?.cloud && clouds.stub) await ensureClouds();
        if (material.userData?.grass && grass.stub) await ensureGrass();
        if (material.userData?.hair && hair.stub) await ensureHair();
        return clouds.previewFor(material, radius) ?? wool.previewFor(material, radius) ?? grass.previewFor(material, radius) ?? hair.previewFor(material, radius);
    }
    // rounded edges (edges.js): per-geometry edge data (worker) for materials with an edge radius – new data = new
    // material buffers; rotated triangle corners (first build of a geometry) = new path tracer scene
    const edges = new EdgeSystem(() => [rootGroup, ...extraModels.map(x => x.root)], () => renderer?.backend?.device?.limits?.maxStorageBufferBindingSize);
    edges.onChange = rebuild => {
        wake('edges');   // (its worker's result)
        if (rebuild) { invalidatePathTracing(); updatePathTracingScene(); }
        else { pathTracing.updateMaterials(); pathTracing.reset(); }
    };
    // Scene data that arrives after the load and changes the HQ picture (it restarts then): until it is there an HQ picture
    // with all its samples is not "done" – the status says what it waits for, exports, KI, render nodes wait (waitForImage,
    // ensurePathTracer). Without it HQ started right after loading a large studio file finished without the rounded edges,
    // a few seconds later the edges came and the picture changed (a cooler's fin block: metal 96 → 119 against 114 in the
    // reference) – a picture taken at "done" depended on when HQ was started. Only what surely ends belongs here.
    const hqPending = () => (edges.busy ? 'edges' : null);
    pathTracing.pendingData = hqPending;
    // growing fibres (worker): progress bottom left, as the grass
    let hairProgress = false;
    function hairProgressHook(fraction) {
        const label = t('status.growingHair');
        if (fraction !== null && (status.progressVisible() && status.progressLabel() !== label)) return;
        if (fraction !== null) { hairProgress = true; showProgress(label, fraction); }
        else if (hairProgress) { hairProgress = false; if (status.progressLabel() === label) hideProgress(); }
    }
    // growing blades (worker): progress bottom left – unless a load or another task already shows its own
    let grassProgress = false;
    function grassProgressHook(fraction) {
        const label = t('status.growingGrass');
        if (fraction !== null && (status.progressVisible() && status.progressLabel() !== label)) return;
        if (fraction !== null) { grassProgress = true; showProgress(label, fraction); }
        else if (grassProgress) { grassProgress = false; if (status.progressLabel() === label) hideProgress(); }
    }

    // HDRI editor (hdri/, notes/hdri-editor.md): own procedural HDRIs, rendered in a worker
    const hdriService = new HdriRenderService();
    // the environment (engine/environment.js): HDRI, background, ground disc – applied to the scene and the path tracer
    const environment = createEnvironment({
        scene, camera, ground, dome, vignette, contactShadow, splatOpacity, pathTracing, hdriService, assetBase: ASSET_BASE,
        studio: () => studioTexture,
        clouds: () => clouds,
        isLoading: () => imports.loading,
        upgradeStudio: () => upgradeStudio(),
        smoothChange: () => smoothChange(),
        showProgress: (text, fraction) => showProgress(text, fraction),
        hideProgress: () => hideProgress(),
        usePlayer: () => usePlayer(player),
        wake: why => wake(why),
        sceneHasModels: () => sceneHasModels(),
        backdropLook: () => backdropLook(),
        onBackdrop: dark => status.setDark(dark),
    });
    // The picked background (environment.backdrop): its colours look exactly as picked with the tone curve and exposure of
    // the moment they were picked (backdrop.look – tone-inverse.js turns them into scene values along the gradient); after
    // that they are part of the scene like the model: another curve or exposure changes the background too (user, Nov. 2026:
    // "wenn ich anderes tonemapping will soll sich auch der hintergrund anpassen")
    const currentLook = () => ({ curve: toneMappingKey(), exposure: tone.exposure });
    let backdropCache = { key: null, look: null };
    function backdropLook() {
        const b = environment.backdrop;
        if (!b) return null;
        const look = b.look ?? { curve: 'aces', exposure: 1 };
        const key = `${b.type}|${b.colors.join(',')}|${look.curve}|${look.exposure}`;
        if (backdropCache.key !== key) {
            const ramp = backgroundRamp(b.type === 'solid' ? b.colors.slice(0, 1) : b.colors, TONE_MAPPINGS[look.curve] ?? tone.curve, look.exposure);
            backdropCache = { key, look: { type: b.type, key, ramp } };
        }
        return backdropCache.look;
    }
    // Built-in studio in full resolution (4k – sharp as a visible background and in reflections): rendered in a worker
    // after the start, then swapped in (only while it is chosen, otherwise once it is chosen)
    let studioUpgrade = null;
    function upgradeStudio() {
        studioUpgrade ??= renderStudioEnvironment().then(async texture => {
            await pathTracing.prepareEnvironment(texture);
            if (life.ended) { releaseEnvironment(texture); return; }
            const previous = studioTexture;
            studioTexture = texture;
            if (environment.texture === previous) environment.useTexture(texture);   // releases the small one
            else releaseEnvironment(previous);
        }).catch(err => console.warn(`Studio environment: ${err.message}`));
        return studioUpgrade;
    }
    (window.requestIdleCallback || (fn => setTimeout(fn, 500)))(() => { if (!environment.hdri && !life.ended) upgradeStudio(); }, { timeout: 1500 });

    // HDRI at the start: file from public/hdr (app.js: ?hdr=…)
    // or a URL (<rindr-player hdr>): known to the environment by its file name
    const HDR_PARAM = options.hdrUrl ? decodeURIComponent(new URL(options.hdrUrl).pathname.split('/').pop()) : options.hdr ?? null;
    if (options.hdrUrl && HDR_PARAM) environment.hdriUrls[HDR_PARAM] = options.hdrUrl;
    const selectHdrParam = () => environment.select(HDR_PARAM).catch(e => console.error(`HDRI ${HDR_PARAM}: ${e.message}`));
    let hdrAfterScene = false;   // the scene file of <rindr-player scene> is restored first (afterRestore applies it)
    // <rindr-player background>: at the start, and again over a scene's own (afterRestore)
    let backgroundAfterScene = !!options.background && !!options.sceneUrl;
    // the background: { hdri, backdrop } (host-api.js parseBackground) – one undo step, the panel follows
    function applyBackground(parsed, { record = true } = {}) {
        if (!parsed) return;
        const before = { background: environment.background, backdrop: environment.backdrop };
        // (a frame right away – also while a model imports, when the loop draws only for new parts)
        const set = v => { environment.background = v.background; environment.backdrop = v.backdrop; environment.apply(); loadRender.force = true; if (selection?.kind === 'environment') showProperties(); };
        const after = { background: parsed.hdri, backdrop: parsed.backdrop && { ...parsed.backdrop, look: parsed.backdrop.look ?? currentLook() } };
        if (JSON.stringify(before) === JSON.stringify(after)) return;
        set(after);
        if (record) history.record({ label: t('properties.environment.undo.background'), undo: () => set(before), redo: () => set(after) });
    }
    // with a scene file (<rindr-player scene>) after it – the attribute wins over the scene's own HDRI
    if (HDR_PARAM && !options.sceneUrl) selectHdrParam();

    // --- Scene Graph ---
    const sceneEntries = [
        {
            key: 'environment', get name() { return t('sceneEntries.environment'); }, kind: 'environment',
            toggle: {
                get: () => environment.on,
                set: v => { environment.on = v; environment.apply(); },
            },
        },
        {
            key: 'lights', get name() { return t('sceneEntries.lights'); }, kind: 'folder', object: lightsGroup,
            get children() { return sceneLights().map(lightEntry); },
        },
        {
            key: 'camera', get name() { return t('sceneEntries.camera'); }, kind: 'camera', object: camera,
            get children() { return [FREE_CAMERA, ...cameraViews].map(viewEntry); },   // free camera + own cameras
        },
        {
            key: 'slicer', get name() { return t('sceneEntries.slicer'); }, kind: 'slicer', object: slicer.object,
            toggle: {
                get: () => slicer.enabled,
                set: v => { slicer.enabled = v; pathTracing.setSuspended(v); updateSlicerHelper(); },
            },
        },
    ];
    // show the plane outline only while it is selected
    const updateSlicerHelper = () => { slicer.helper.visible = selection?.kind === 'slicer'; };

    const highlighter = new Highlighter(renderer, scene, camera);
    // contour lines of toon/outline materials (contour.js) – over raster and path-traced image, part of exports
    // lines, fills and texts of drawings (cad/annotations.js, created with the first drawing) – over raster and HQ like the contours
    let annotationPass = null;
    const contours = new ContourPass(renderer, scene, camera, {
        roots: () => [rootGroup, ...extraModels.map(x => x.root)],
        hide: () => [ground.mesh],
        depthScale: () => camera.position.distanceTo(controls.target),
    });
    // Soft transitions of the whole picture (screen-fade.js) on every change: undo steps (= every recorded change –
    // properties, environment/HDRI, lens effects, depth of field, materials, visibility …), switches/dropdowns of the
    // setup menu, view mode. Not while dragging (sliders, gizmo, orbiting apply live).
    const screenFade = new ScreenFade(renderer, TRANSITION);
    const smoothChange = () => { if (!pathTracing._dragging && !pathTracing.interacting) screenFade.begin(); };
    pathTracing.onRestart = () => { releaseExportScale(); releaseRenderView(); if (viewMode === 'hq') smoothChange(); };
    for (const name of ['record', 'undo', 'redo']) {
        const f = history[name].bind(history);
        history[name] = (...args) => { smoothChange(); return f(...args); };
    }
    // fisheye in the raster views (cube map like drei); picking and gizmo get fisheye rays
    const rasterFisheye = new RasterFisheye();
    highlighter.fisheye = rasterFisheye;

    // Move/rotate objects (gizmo in its own overlay scene) + properties panel
    // overlay drawn over the picture: gizmo, section plane handle, light helper, camera markers, skeleton
    const overlayScene = new THREE.Scene();
    // gizmo for move/rotate/scale (feature 'transform') – without it null: every call below is optional
    const transformer = uiModules.transformModules && new uiModules.transformModules.ObjectTransformer(camera, canvasEl, overlayScene);
    if (transformer) patchRaycaster(transformer.controls.getRaycaster());
    transformer?.addEventListener('dragstart', () => { controls.enabled = false; pathTracing.pauseForEdit(); });
    let fieldDragging = false;   // a number field of the panel is being dragged (properties.js draggable)
    transformer?.addEventListener('dragend', e => { controls.enabled = true; pathTracing.resumeAfterEdit(e.detail.kind); });
    overlayScene.add(slicer.helper);
    // the selected directional light: its rays through the scene (light-helper.js)
    const lightHelper = new LightHelper();
    overlayScene.add(lightHelper.object);
    // own cameras other than the active one, while the camera or a camera is selected: a frustum where each stands
    const cameraMarkers = new CameraMarkers();
    overlayScene.add(cameraMarkers.object);
    // skeleton of an animated/skinned model (skeleton-view.js): joints clickable, own gizmo; dragging shows the puppet live
    // (GPU skinning), release bakes the pose (like scrubbing) + one undo step per drag
    // – loaded with the first skeleton shown (until then a stand-in: nothing selected, nothing visible)
    let skeletonView = {
        stub: true, selected: -1, selectedBone: null, visible: false, anim: null, busy: false, mode: null,
        update() {}, hide() {}, select() {}, setMode() {}, pick: () => -1,
        show(anim) { ensureSkeletonView().then(() => { skeletonView.show(anim); loadRender.dirty = true; refreshSceneGraph(); }); },
    };
    let skeletonLoading = null;
    // the gizmos a remote UI draws (remote-gizmo.js): the objects', the joints' once the skeleton view exists
    const remoteGizmos = { object: transformer?.remote ?? null, joint: null };
    const remoteGizmoListeners = [];
    const ensureSkeletonView = () => (skeletonLoading ??= import('./skeleton-view.js').then(({ SkeletonView, setBoneState }) => {
        const view = new SkeletonView(camera, canvasEl, overlayScene);
        remoteGizmos.joint = view.remote;
        remoteGizmoListeners.forEach(fn => fn('joint', view.remote));
        patchRaycaster(view.controls.getRaycaster());
        view.addEventListener('dragstart', e => {
            finishPoseBlend();
            controls.enabled = false;
            if (animPlaying) setAnimPlaying(false);
            pathTracing.pauseForEdit();
            goLive(e.detail.anim);
        });
        view.addEventListener('change', () => { loadRender.dirty = true; });
        view.addEventListener('dragend', e => {
            controls.enabled = true;
            settleAnimation([{ anim: e.detail.anim }]);
            loadRender.dirty = true;
            showProperties();   // "reset pose" appears
        });
        view.addEventListener('edit', e => {
            const { anim, bone, before, after } = e.detail;
            anim.handPosed = true;
            anim.activePose = null;
            const set = state => { stopAnimation(); setBoneState(bone, state); settleAnimation([{ anim }]); loadRender.dirty = true; };
            history.record({ label: t('viewer.undo.bone', { name: bone.name }), undo: () => set(before), redo: () => set(after) });
        });
        skeletonView = view;
    }));
    transformer?.addEventListener('change', e => {
        if (e.detail.kind === 'slicer') { slicer.update(); return; }   // also live while dragging
        if (e.detail.kind === 'light') aimLight(e.detail.object);   // spot / area light: on its target, also live
        if (transformer?.dragging || fieldDragging) return;   // while dragging (gizmo or number field), update only at the end
        if (e.detail.kind === 'light') { rememberLightDirection(e.detail.object); pathTracing.updateLights(); }
        else pathTracing.updateTransforms();
    });
    // completed move/rotation (gizmo or panel) -> undo
    transformer?.addEventListener('edit', e => {
        const { object, kind, before, after } = e.detail;
        if (pendingInstances) { recordInstances(pendingInstances, after); pendingInstances = null; return; }
        if (kind === 'light') { aimLight(object); rememberLightDirection(object); }   // a refit (model size) keeps the new direction
        const resolve = objectResolver(object, kind);
        const set = state => {
            const o = resolve();
            if (!o) return;
            restoreTransform(o, kind, state);
            if (kind === 'slicer') slicer.update();
            else if (kind === 'light') { aimLight(o); rememberLightDirection(o); pathTracing.updateLights(); if (ground.enabled) environment.apply({ params: true }); }
            else pathTracing.updateTransforms();
        };
        history.record({ label: t(kind === 'light' ? 'viewer.undo.moveLight' : kind === 'selection' ? 'viewer.undo.transformSelection' : 'viewer.undo.transform'), undo: () => set(before), redo: () => set(after) });
    });
    // Gizmo target: multi-selection only of whole parts (not a material selection of single face groups)
    // hidden (itself or a parent group) -> not editable, no gizmo
    const shownInScene = o => { for (; o; o = o.parent) if (!o.visible) return false; return true; };
    const isHiddenEntry = e => (!e ? false
        : e.kind === 'selection' ? !e.object.members.every(shownInScene)
        : e.kind === 'node' || e.kind === 'model' || e.kind === 'light' ? !shownInScene(e.object)
        : false);
    // Gaussian splats: gizmo and transform like any model (a scan aligned to the models, an object splat placed among
    // them); no explosion (one cloud without parts). A scan around the camera (room, outdoor capture) is not selected by
    // clicking into the viewport (pickSelectable) – the gizmo in its middle was in the way of double clicking into it
    const holdsSplat = o => { let found = false; o?.traverse?.(c => { if (c.isSplat) found = true; }); return found; };
    // locked parts (scene-graph.js setLocked): no gizmo, no materials dropped onto them – the nearest node group (or the
    // model root) carries the state as userData.locked
    const meshLocked = mesh => { for (let o = mesh; o; o = o.parent) if (o.userData.locked !== undefined) return o.userData.locked; return false; };
    const isLockedEntry = e => (!e ? false
        : e.kind === 'selection' ? e.object.members.some(m => (m.isMesh ? meshLocked(m) : !!m.userData.locked))
        : e.kind === 'node' || e.kind === 'model' ? !!e.object?.userData.locked
        : false);
    // every mesh below the entry locked: a material cannot be dropped onto it
    const fullyLocked = entry => {
        let meshes = 0, locked = 0;
        entry?.object?.traverse?.(c => { if (c.isMesh) { meshes++; if (meshLocked(c)) locked++; } });
        return meshes > 0 && locked === meshes;
    };
    // lock / unlock a part and everything below it (properties panel) – one undo step
    function setEntryLocked(entry, locked) {
        const before = sceneGraph.setLocked(entry, locked);
        if (!before.size) return;
        const after = new Map([...before.keys()].map(k => [k, locked]));
        const apply = states => { sceneGraph.applyLocks(states); afterLockChange(); };
        afterLockChange();
        history.record({ label: t(locked ? 'viewer.undo.lock' : 'viewer.undo.unlock'), undo: () => apply(before), redo: () => apply(after) });
    }
    function afterLockChange() {
        if (selection && selection.kind !== 'slicer') transformer?.attach(gizmoTarget(selection), selection.kind);
        showProperties();
    }
    const gizmoTarget = entry => (isHiddenEntry(entry) || isLockedEntry(entry) ? null
        : entry?.kind === 'selection'
        ? (entry.object.members.every(m => !m.isMesh) ? entry.object : null)
        : entry?.kind === 'surface' ? null   // a sub-surface belongs to the solid, cannot be moved on its own
        : entry?.object ?? null);

    // Find the object again for undo: model nodes are replaced on re-tessellation (same order)
    // Undo target of a gizmo edit. Main model: by node index (its groups are rebuilt on re-tessellation);
    // additional models are never rebuilt → the object itself (previously their root/parts resolved to the
    // main model – undo moved the wrong model).
    function objectResolver(object, kind) {
        const resolveOne = o => {
            if (o === rootGroup) return () => rootGroup;
            const i = currentNodeGroups.indexOf(o);
            return i >= 0 ? () => currentNodeGroups[i] : () => o;
        };
        if (kind === 'selection') {
            const members = object.members.map(resolveOne);
            return () => ({ members: members.map(r => r()).filter(Boolean) });
        }
        if (kind === 'model' || kind === 'node') return resolveOne(object);
        return () => object;
    }
    // an HDRI that could not be loaded (panel choice, undo/redo of a dropped one): a message
    function hdriError(name, err) {
        console.error(`HDRI ${name}: ${err.message}`);
        flashStatus(t('sceneState.hdriError', { name: environment.customName(name) ?? name, message: err.message }), 6000);
    }
    // values of the properties panel as plain data (engine/panel-params.js): lights, environment, camera, depth of field,
    // look, lens, section plane, explosion, transform
    const panelParams = createPanelParams({
        scene, camera, environment, dof, lens, slicer, transformer,
        record: step => history.record(step),
        onHdriError: (name, err) => hdriError(name, err),
        exploder: () => exploder,   // defined further down
        lightByKey: key => lightByKey(key),
        entryByKey: key => panelEntry(key),
        get lights() { return lightApi; },
        onLightChange: () => { pathTracing.updateLights(); if (ground.enabled) environment.apply({ params: true }); pathTracing.updateCamera(); },
        onEnvironmentChange: opts => { environment.apply(opts); if (opts?.params) pathTracing.updateCamera(); },
        onCameraChange: () => pathTracing.updateCamera(),
        onDofChange: () => { dof.apply(); pathTracing.updateCamera(); },
        onSlicerChange: () => {},
        // camera position/rotation from the panel (orbit camera: the target moves along)
        setCameraPose: ({ position, rotation }) => {
            cancelFlight();
            streamFit.active = false;
            if (position) {
                const shift = new THREE.Vector3().fromArray(position).sub(camera.position);
                camera.position.add(shift);
                controls.target.add(shift);
            }
            if (rotation) {
                const distance = camera.position.distanceTo(controls.target);
                const euler = new THREE.Euler(...rotation.slice(0, 2).map(THREE.MathUtils.degToRad), 0, 'YXZ');
                const forward = new THREE.Vector3(0, 0, -1).applyEuler(euler);
                controls.target.copy(camera.position).addScaledVector(forward, distance);
                if (rotation[2] !== undefined) setCameraRoll(rotation[2]);
            }
            controls.update();
            pathTracing.updateCamera();
            toUi.cameraValues();
        },
        // image look: exposure (EV, renderer) and tone mapping curve; white balance etc. live in lens.look
        look: {
            toneMappings: Object.keys(TONE_MAPPINGS),
            get exposure() { return Math.log2(tone.toneMappingExposure); },
            set exposure(ev) { tone.toneMappingExposure = 2 ** ev; },
            get toneMapping() { return toneMappingKey(); },
            set toneMapping(key) { tone.toneMapping = TONE_MAPPINGS[key] ?? DEFAULT_TONE_MAPPING; },
        },
    });
    // the properties panel names entries by their Scene Graph key (the multi-selection and several cameras: the selection)
    const panelEntry = key => (selection?.key === key ? selection : sceneGraph.byKey.get(key)) ?? null;
    // an interface whose methods take an entry first, for the panel by key (api() – defined further down)
    // (an entry no longer there – undo after the scene changed: nothing)
    const byKey = (api, methods) => Object.fromEntries(methods.map(m => [m, (key, ...args) => { const entry = panelEntry(key); return entry ? api()[m](entry, ...args) : null; }]));
    // properties panel (feature 'properties') – without it null: every call below is optional
    // what the properties panel works with (engine side – also without the panel: a remote UI's panel asks it)
    const panelCtx = {
        params: panelParams,
        item: key => { const entry = panelEntry(key); return entry && panelItem(entry); },   // an entry anew (rebuilding)
        splats: key => (key != null ? !!splatMesh && holdsSplat(panelEntry(key)?.object) : !!splatMesh),
        // relighting / override material of the splats (entry holds the splat)
        splatLook: {
            get: () => splatMesh?.look,
            set: (next, options) => setSplatLook(next, options),
        },
        // IFC element: its properties from the web-ifc worker of the owning model (cached per element)
        bim: key => {
            const entry = panelEntry(key);
            const ifc = entry?.object?.userData?.ifc;
            if (!ifc?.id) return null;
            let root = entry.object;
            while (root && !root.userData.modelRoot) root = root.parent;
            const bim = root?.userData.bim;
            if (!bim) return null;
            bim.cache ??= new Map();
            bim.openSections ??= new Set();
            return { openSections: bim.openSections, load: () => { if (!bim.cache.has(ifc.id)) bim.cache.set(ifc.id, bim.properties(ifc.id).catch(err => { bim.cache.delete(ifc.id); throw err; })); return bim.cache.get(ifc.id); } };
        },
        currentLook: () => currentLook(),   // the tone curve + exposure a picked background colour is made for
        // slider being dragged (environment, light): reduced path tracing like when orbiting the camera
        onSliderDrag: active => {
            sliderDragging = active;
            if (active) pathTracing.beginInteraction();
            else pathTracing.endInteraction();
            // UV mapping dragged: the path tracer scene once at the end (raster preview meanwhile)
            if (!active && ptAfterDrag) { ptAfterDrag = false; updatePathTracingScene(); }
        },
        // dragging a number field: transforms like the gizmo (raster preview, path tracing scene once at the end),
        // camera fields like orbiting (reduced path tracing)
        onFieldDrag: (key, active) => {
            if (key === 'cp' || key === 'cr') { if (active) pathTracing.beginInteraction(); else pathTracing.endInteraction(); return; }
            fieldDragging = active;
            if (active) { transformer?.beginFieldEdit(); pathTracing.pauseForEdit(); }
            else { transformer?.endFieldEdit(); pathTracing.resumeAfterEdit(transformer?.kind); }
        },
        sceneSize: () => environment.modelSize || 1000,
        // cameras by their id (defined further down)
        cameraViews: {
            save: () => cameraViewApi.save(),
            ...Object.fromEntries(['rename', 'overwrite', 'reset', 'remove'].map(m => [m, (id, ...args) => { const view = cameraViewById(id); if (view) cameraViewApi[m](view, ...args); }])),
            removeMany: ids => cameraViewApi.removeMany(ids.map(cameraViewById).filter(Boolean)),
        },
        get lights() { return panelLights; },   // lights by their key – defined further down
        morphs: byKey(() => morphApi, ['list', 'get', 'set', 'end', 'reset']),
        skeleton: {
            ...byKey(() => skeletonApi, ['available', 'shown', 'show', 'posed', 'reset', 'poses', 'apply', 'save', 'rename', 'remove']),
            joint: () => skeletonApi.joint(),
        },
        get hdriEditor() { return hdriApi; },   // defined further down
        onHdriError: (name, err) => hdriError(name, err),
        missingModels: { relink: () => assetsWindow.show(), remove: key => removeMissingModel(panelEntry(key)) },
        isHidden: key => isHiddenEntry(panelEntry(key)),
        lock: { isLocked: key => sceneGraph.isLocked(panelEntry(key)), set: (key, locked) => setEntryLocked(panelEntry(key), locked) },
        // dragging the explode slider: raster preview, update the path tracing scene once on release
        onExplodeDrag: active => { explodeDragging = active; if (active) pathTracing.pauseForEdit(); else pathTracing.resumeAfterEdit('node'); },
        focusRange: () => Math.ceil(Math.max(camera.position.distanceTo(controls.target) * 3, dof.focusDistance * 1.5, 1)),
        focusOnTarget: ({ record = true } = {}) => setFocus(dof.depthOf(controls.target), { label: t('viewer.undo.focusOnPivot'), record }),
        onPickFocus: () => startFocusPick(),
        // dragging the focus slider: raster preview with tinted focus plane, then path tracing restarts
        onFocusEdit: active => (active ? pathTracing.pauseForEdit() : pathTracing.resumeAfterEdit('camera')),
        // quality per part (STEP only)
        partQuality: {
            presets: Object.keys(TESS_PRESETS),
            ...byKey(() => partQuality, ['available', 'get', 'inherited', 'set']),
        },
        uvMapping: {
            ...byKey(() => uvMappingApi, ['available', 'get']),
            // a change with its undo step: the mappings of the node and those below before and after (the node by its key
            // when undone)
            set(key, mapping, { undo } = {}) {
                const snapshot = () => JSON.stringify(uvMappingApi.snapshot(panelEntry(key)));
                const restore = json => { const entry = panelEntry(key); if (entry) uvMappingApi.restore(entry, JSON.parse(json)); };
                const before = undo && snapshot();
                uvMappingApi.set(panelEntry(key), mapping);
                if (!undo) return;
                const after = snapshot();
                if (before !== after) history.record({ label: undo.label, mergeKey: undo.mergeKey || undefined, undo: () => restore(before), redo: () => restore(after) });
            },
        },
        instances: byKey(() => ({ info: entry => instanceInfo(entry), makeUnique: entry => makeInstanceUnique(entry) }), ['info', 'makeUnique']),
        // grid volumes of a model (smoke, clouds, fire – VDB files, pbrt media): their look (volumes/volume-look.js) as
        // [{ name, look (null until the look module is loaded) }]
        volumes: {
            list: key => volumesOf(panelEntry(key)).map(v => { const look = volumeLookApi?.effectiveLook(v); return { name: v.name, look: look ? { ...look } : null }; }),
            // nothing but volumes below (a VDB file): no explosion
            only: key => { const entry = panelEntry(key); let mesh = false; entry?.object?.traverse(o => { mesh ||= !!o.isMesh; }); return !mesh && volumesOf(entry).length > 0; },
            load: () => loadVolumeLook(),
            set: (key, index, patch, options) => setVolumeLook(volumesOf(panelEntry(key))[index], patch, options),
        },
    };
    const properties = uiModules.propertiesModule && new uiModules.propertiesModule.PropertiesPanel(dom.getElementById('properties'), panelCtx);
    /** the properties panel shows the selection: its entry as plain data (properties.js show) */
    function showProperties() {
        toUi.panel(selection && panelItem(selection));
    }
    function panelItem(entry) {
        const view = entry.view && { id: entry.view.id, name: entry.view.name, free: !!entry.view.free, dirty: !!entry.view.dirty };
        return { key: entry.key, kind: entry.kind, name: entry.name, owner: entry.kind === 'surface' ? entry.parent?.name : undefined,
            parts: entry.parts, groups: entry.groups, sized: !!entry.object, view, viewIds: entry.entries?.map(e => e.view.id) };
    }
    const cameraViewById = id => (id === FREE_CAMERA.id ? FREE_CAMERA : cameraViews.find(v => v.id === id));
    const volumesOf = entry => (entry?.kind === 'model' || entry?.kind === 'node' ? gridVolumes.volumesOf(entry.object) : []);
    // quality per part (STEP only)
    const partQuality = {
        available: entry => model?.type === 'step' && !!currentPlan && entry.kind === 'node' && entry.extra === undefined,
        get: entry => settings.partQuality[nodeOf(entry)] || '',
        inherited: entry => nodeQuality(currentPlan.nodes, currentPlan.nodes[nodeOf(entry)]?.parent ?? -1) || settings.meshQuality,
        set: (entry, q) => setPartQuality(nodeOf(entry), q),
    };
    // UV mapping per object (uv-mapping.js): own and inherited mapping of a model/assembly/part
    const uvMappingApi = {
        available: entry => (entry.kind === 'node' || entry.kind === 'model') && UvMapper.meshesBelow(entry.object).length > 0,
        get: entry => {
            const own = uvMapper.get(entry.object);
            const from = own ? null : uvMapper.effective(entry.object.parent);
            // name of the node it comes from: model roots by their file (like the Scene Graph)
            const rootName = root => displayName(runtimeModels().find(rm => rm.root === root)?.file.name) || t('sceneGraph.model');
            return { own, inherited: from?.mapping || null, from: from?.owner ? (from.owner.userData.modelRoot ? rootName(from.owner) : from.owner.name || t('sceneGraph.unnamed')) : null,
                below: uvMapper.ownBelow(entry.object) };
        },
        // instances (duplicate.js): the linked groups of the family follow
        set: (entry, mapping) => linkedGroups(entry.object).forEach(g => uvMapper.set(g, mapping)),
        snapshot: entry => uvMapper.snapshot(entry.object),
        restore: (entry, list) => linkedGroups(entry.object).forEach(g => uvMapper.restore(g, list)),
    };
    // environment changed (HDRI, HDRI editor rendering, intensity, light boost, rotation): preview in the panel
    environment.onChange = () => toUi.environmentPreview();
    const nodeOf = entry => Number(entry.key.slice(1));   // Scene Graph key 'n<index>'

    // --- Depth of field: set the focus plane (pivot, click into the model, autofocus) ---
    function setFocus(distance, { label = t('viewer.undo.setFocus'), record = true } = {}) {
        const before = dof.focusDistance;
        const apply = v => {
            dof.focusDistance = v;
            dof.focusSet = true;
            dof.apply();
            pathTracing.updateCamera();
            toUi.focusValues();
        };
        apply(distance);
        if (record && before !== distance) history.record({ label, undo: () => apply(before), redo: () => apply(distance) });
    }
    let focusPick = false;   // next click into the 3D view sets the focus plane
    function startFocusPick() {
        focusPick = true;
        canvasEl.style.cursor = 'crosshair';
        showStatus(t('status.focusPick'));
    }
    function endFocusPick() {
        focusPick = false;
        canvasEl.style.cursor = '';
        hideStatus();
    }
    // a light of the HDRI editor set by a click on the model (hdri-editor.js "+ cube", notes/hdri-editor.md): the next click
    // into the 3D view gives the direction the environment has to shine from – onHit({ azimuth, elevation, mode }) in the
    // description's frame; Esc, a second click on the button or another pick ends it (onEnd)
    let lightPick = null;   // { onHit, onEnd }
    function startLightPick(hooks) {
        endLightPick();
        if (focusPick) endFocusPick();
        lightPick = hooks;
        canvasEl.style.cursor = 'crosshair';
        showStatus(t('status.lightPick'));
        return () => endLightPick();
    }
    function endLightPick(hit = null) {
        if (!lightPick) return;
        const { onHit, onEnd } = lightPick;
        lightPick = null;
        canvasEl.style.cursor = '';
        hideStatus();
        if (hit) onHit(hit); else onEnd?.();
    }
    /**
     * Where a light of the environment must sit for a clicked point (pickHit): highlight – the view ray mirrored at the
     * surface (the light shows in the reflection right there, seen from this camera); alongNormal (Shift) – along the
     * surface normal (lights the spot head-on). Into the HDRI's own frame: world = environmentRotation · texture
     * direction (three.js), a mirrored HDRI (u → 1 − u) mirrored back – azimuth/elevation as in hdri-model.js direction()
     */
    function environmentLightFor(hit, alongNormal) {
        const o = hit.object, local = hit.normal ?? hit.face?.normal;
        if (!local) return null;
        const m = o.matrixWorld.clone();
        if (o.isInstancedMesh && hit.instanceId != null) { const im = new THREE.Matrix4(); o.getMatrixAt(hit.instanceId, im); m.multiply(im); }
        const n = local.clone().applyMatrix3(new THREE.Matrix3().getNormalMatrix(m)).normalize();
        const view = raycaster.ray.direction.clone().normalize();   // (pickHit set it from the camera)
        if (n.dot(view) > 0) n.negate();   // the side facing the camera
        const d = alongNormal ? n : view.sub(n.clone().multiplyScalar(2 * view.dot(n)));
        d.applyQuaternion(new THREE.Quaternion().setFromEuler(scene.environmentRotation).invert()).normalize();
        let azimuth = THREE.MathUtils.radToDeg(Math.atan2(d.z, d.x));
        if (environment.mirror) azimuth = -azimuth;
        return { azimuth, elevation: THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(d.y, -1, 1))), mode: alongNormal ? 'normal' : 'highlight' };
    }
    controls.addEventListener('change', () => {
        if (cameraSelected()) toUi.cameraValues();   // live position/rotation in the panel
        if (!dof.enabled || !dof.autoFocus) return;
        dof.focusDistance = dof.depthOf(controls.target);
        dof.apply();
        toUi.focusValues();
    });
    // keyboard shortcuts (ui/keys.js maps keys to these commands; each checks here whether it applies)
    const keyCommands = {
        undo: () => undoRedo(false),
        redo: () => undoRedo(true),
        selectAll: () => { if (rootGroup) sceneGraph.selectAllParts(); },
        viewModeKey: k => {
            if (splatMesh) return;
            if (k === '1') setViewMode(ANALYSIS_KEYS[(ANALYSIS_KEYS.indexOf(viewMode) + 1) % ANALYSIS_KEYS.length]);
            else setViewMode(k === '2' ? 'default' : 'hq');
        },
        toggleUi: () => toggleUi(),
        // the next saved camera view (file cameras included) – like clicking it in the Scene Graph
        nextView: () => {
            if (!cameraViews.length || !has('views')) return;
            const at = selection?.kind === 'view' ? cameraViews.indexOf(selection.view) : -1;
            sceneGraph.select(viewEntry(cameraViews[(at + 1) % cameraViews.length]));
        },
        // back to the perspective of 45°, the whole model framed from the current direction (user: after T the camera stayed
        // far away – only the angle changed; now like a double click on the model) – the angle blends, a file camera's clip
        // start ends
        perspective: () => {
            const fit = rootGroup && frameFit(extraModels.length ? slicer.group : rootGroup, DEFAULT_VIEW_ANGLE);
            flyToView({ position: (fit ? fit.position : camera.position).toArray(), target: (fit ? fit.target : controls.target).toArray(), fov: DEFAULT_VIEW_ANGLE, roll: 0 });
            if (fit && flight) flight.fit = fit;   // clipping planes for the framed model once there (the far plane of the
                                                   // far-away top view stayed otherwise – poor depth precision)
        },
        // gizmo mode (feature 'transform'); a selected joint (skeleton view) gets its own for move/rotate
        gizmo: mode => {
            if (!has('transform')) return;
            if (mode !== 'scale' && skeletonView.selected >= 0) skeletonView.setMode(mode);
            else { transformer?.setMode(mode); showProperties(); }
        },
        flyTo: dir => flyToDirection(new THREE.Vector3(...dir)),
        explode: () => { if (!splatMesh && has('explode')) toggleExplode(); },
        escape: () => {
            if (skeletonView.selected >= 0) selectBone(-1);
            if (lightPick) endLightPick();
            else if (focusPick) endFocusPick();
            else if (nodeEditor.now?.isOpen) nodeEditor.now.close(); else sceneGraph.select(null);
        },
        frameSelection: () => { if (isModelEntry(selection)) frameObject(selection.object); },
        frameAll: () => { if (rootGroup) frameObject(extraModels.length ? slicer.group : rootGroup); },
        hideSelection: () => { if (isModelEntry(selection) && has('transform')) hideSelection(); },
        playPause: () => {
            if (!clipAnims().length || !has('animation')) return false;
            setAnimPlaying(!animPlaying);
            return true;
        },
        delete: () => {
            if (selection?.kind === 'light') lightApi.remove(selection.object);
            else if (selection?.kind === 'view') cameraViewApi.remove(selection.view);
            else if (selection?.kind === 'views') cameraViewApi.removeMany(selection.entries.map(v => v.view));
            else if (isModelEntry(selection)) deleteSelection();
            else if (selection?.kind === 'missing') removeMissingModel(selection);
        },
    };
    // (keys reach the page's window, not the player element: a command wakes it – selection, gizmo mode …)
    installKeys({ signal: life.signal, owns: ownsEvent, targetOf: eventTarget, editing, selecting, panels, run: (name, arg) => { wake('key'); return keyCommands[name](arg); } });

    // --- Scenes with several models + asset tracking (scene-state.js, assets.js) ---
    // All loaded models in one list (main model first); sceneIndex = position in the opened scene file
    function runtimeModels() {
        const list = [];
        if (rootGroup && model) list.push({ main: true, root: rootGroup, nodeGroups: currentNodeGroups, meshes: currentMeshes, prefix: '',
            importNodes: primaryContent?.root === rootGroup ? primaryContent.importNodes : null,   // node names (paths – stage 4)
            file: { name: model.name, type: model.type, size: model.size ?? null, ...cadSpaceOf(model), ...shapesOf(model) }, holder: null, sceneIndex: mainSceneIndex, source: model,
            morphs: animations.find(a => a.owner === 'main')?.anim.morphValues(), animation: animState('main'), pose: poseState('main'), poses: poseListState('main'),
            // Gaussian splats: their look (light, override material) – saved with the scene
            splatLook: splatMesh ? { mode: splatMesh.look.mode, material: splatMesh.look.material && { ...splatMesh.look.material } } : null,
            volumeLooks: volumeLooksOf(rootGroup) });
        for (const x of extraModels) list.push({ main: false, id: x.id, root: x.root, nodeGroups: x.nodeGroups, meshes: x.meshes, prefix: `x${x.id}:`, importNodes: x.content?.importNodes ?? null,
            file: { name: x.source.name, type: x.source.type, size: x.size ?? null, ...cadSpaceOf(x.source), ...shapesOf(x.source) }, holder: x.holder, sceneIndex: x.sceneIndex, source: x.source,
            morphs: animations.find(a => a.owner === x.id)?.anim.morphValues(), animation: animState(x.id), pose: poseState(x.id), poses: poseListState(x.id),
            volumeLooks: volumeLooksOf(x.root) });
        return list;
    }
    // looks of a model's grid volumes (only changed ones count – saved with the scene)
    function volumeLooksOf(root) {
        const looks = gridVolumes.volumesOf(root).map(v => ({ ...v.look }));
        return looks.some(l => l.density !== 1 || l.emission !== 1 || l.color != null || l.anisotropy != null || l.temperature != null) ? looks : null;
    }
    const sameFile = (a, b) => !!a && !!b && a.name === b.name && (a.size == null || b.size == null || a.size === b.size)
        && (!a.shapes || !b.shapes || a.shapes === b.shapes || JSON.stringify(a.shapes) === JSON.stringify(b.shapes));
    // a drawing: the space it shows (a layout) belongs to the saved model; a scene restores it without asking
    const cadSpaceOf = src => (src?.cadSpace && src.cadSpace !== 'model' ? { space: src.cadSpace } : {});
    // base geometry (shapes/): the description is the model – it goes into the saved scene
    const shapesOf = src => (src?.shapes ? { shapes: src.shapes } : {});
    const baseName = path => path.split(/[\\/]/).pop().toLowerCase();
    let filePool = [];   // files handed in for relinking (models, textures, HDRIs) – kept for later relinks

    /**
     * Where is the file of a saved model? 1. an already loaded model with the same file (its textures + the
     * pool are passed along), 2. a handed-in file (drop, asset window), 3. the server (public/models).
     */
    // a .ply without splat properties: plain mesh (mesh-importer.js)
    const meshSourceOf = src => ({ name: src.name, type: 'mesh', main: src.main || null, url: src.url, files: src.files || [], ...(src.url && !src.main ? { baseUrl: src.url } : {}) });
    async function classifyModel(src) {
        return src?.type === 'splat' && !(await (await loadSplatLoader()).isSplatSource(src)) ? meshSourceOf(src) : src;
    }

    /**
     * Open a scene file: find every saved model, load the found ones (first = main model, the others with
     * their saved placement), then apply the state. Missing ones stay as placeholders (⚠ in the Scene Graph,
     * asset window). files: handed in together with the scene (drop) – go into the pool.
     */
    // the host page hears 'rindr-load' once the scene is complete (models loaded and the state applied), not per model
    let sceneOpening = 0;
    function emitLoaded() {
        if (rootGroup || missingModels.length) emit('load', { models: runtimeModels().map(rm => rm.file?.name ?? null), missing: missingModels.map(m => m.name), parts: hostApi?.partCount() ?? 0 });
    }
    async function openSceneFile(...args) {
        sceneOpening++;
        const errorsBefore = errorLog.count;
        let opened = true;
        try { return opened = await openSceneFileNow(...args) !== false; } finally { if (!--sceneOpening && opened && errorLog.count === errorsBefore) emitLoaded(); }
    }
    // Scene opened or relinked: build the path tracing scene once from scratch with the final state (camera
    // incl. depth of field, lens, environment, materials) – the incremental updates while loading/restoring
    // did not always reach it (e.g. depth of field). In Default it is rebuilt on the next switch to HQ.
    function rebuildPathTracing() {
        pathTracing.invalidate();
        updatePathTracingScene();
    }
    let openedScene = null;
    // a scene saved without models (a studio: environment, lamps, cameras, picture) was opened: the next model dropped in
    // gets it – lamps stay (studio lamps, not those of a model file), framed from the active camera's direction
    let studioScene = false;
    let sceneChunks = [];     // models of the scene being opened (an incomplete one keeps its saved state)   // last opened scene (relinking reopens it with the new files)
    let missingHdri = null;
    let remoteAbort = null;

    // --- Delete (Del key, quad menu) ---
    // Parts/assemblies/surface groups: invisible and out of the Scene Graph (sceneGraph.deleted, saved in the
    // scene state, survives re-tessellation), one undo step; "reset" brings them back. A whole model is
    // removed (after a question – not undoable).
    async function deleteSelection() {
        if (!isModelEntry(selection)) return;
        const entries = selection.kind === 'selection' ? [...sceneGraph.marked] : [selection];
        // whole models (all of them – previously only the first): additional ones first, the main model last
        // (its successor is then chosen among the remaining models)
        const models = entries.filter(e => e.kind === 'model');
        if (models.length) {
            const question = models.length === 1
                ? t('viewer.confirmRemoveModel', { name: models[0].name })
                : t('viewer.confirmRemoveModels', { count: models.length, names: models.map(m => m.name).join(', ') });
            if (!await confirmDialog({ title: t('viewer.removeModelTitle', { count: models.length }), message: question, confirmLabel: t('viewer.removeModelConfirm'), danger: true })) return;
            for (const m of models) if (m.extra !== undefined) removeExtraModels(m.extra);
            if (models.some(m => m.extra === undefined)) removeMainModel();
            return;
        }
        const keys = entries.filter(e => e.kind === 'node' || e.kind === 'surface').map(e => e.key);
        if (!keys.length) return;
        const apply = del => {
            keys.forEach(k => (del ? sceneGraph.deleted.add(k) : sceneGraph.deleted.delete(k)));
            sceneGraph.select(null);
            refreshSceneGraph();
            pathTracing.updateTransforms();
            materialManager.dispatchEvent(new CustomEvent('change'));   // usage counts in the material list
        };
        apply(true);
        history.record({ label: t('viewer.undo.delete', { count: keys.length }), undo: () => apply(false), redo: () => apply(true) });
    }

    // --- Show/hide (key H, quad menu) – one undo step each ---
    function hideSelection() {
        if (!isModelEntry(selection)) return;
        sceneGraph.setVisible(selection.kind === 'selection' ? [...sceneGraph.marked] : selection, false);
    }
    function showAll() {
        const models = sceneGraph.tree.filter(e => e.kind === 'model');
        if (models.length) sceneGraph.setVisible(models, true);
    }
    // hide everything except the selection; parent assemblies of the selection stay visible
    function hideUnselected() {
        if (!isModelEntry(selection)) return;
        const selected = selection.kind === 'selection' ? selection.object.members : [selection.object];
        const within = (a, b) => { for (let o = b; o; o = o.parent) if (o === a) return true; return false; };   // b in a
        const hide = [];
        const walk = entry => {
            for (const c of entry.children) {
                if (!c.object || (c.kind !== 'node' && c.kind !== 'surface')) continue;
                if (selected.some(sel => within(sel, c.object))) continue;          // belongs to the selection
                if (selected.some(sel => within(c.object, sel))) walk(c);           // contains selected items
                else hide.push(c);
            }
        };
        const modelEntry = sceneGraph.tree.find(e => e.kind === 'model');
        if (modelEntry) walk(modelEntry);
        if (hide.length) sceneGraph.setVisible(hide, false);
    }

    // --- Quad menu (right click without movement, like MAX) ---
    // quad menu (right click; feature 'transform': show/hide and the gizmo modes)
    const quadMenu = uiModules.transformModules && new uiModules.transformModules.QuadMenu(layerFor(dom.getElementById('viewport')));
    function openQuadMenu(x, y) {
        if (!quadMenu) return;
        if (!rootGroup) return;
        const hasSel = isModelEntry(selection);   // without a selection: only "Show all"
        // a selected joint (skeleton view): the transform panel switches its gizmo – move/rotate, no scaling
        const joint = skeletonView.selectedBone;
        const canTransform = joint ? true : hasSel && !!gizmoTarget(selection);
        const mode = m => joint ? {
            label: t(`quadMenu.${m}`),
            shortcut: { translate: 'W', rotate: 'E', scale: 'S' }[m],
            active: m !== 'scale' && skeletonView.mode === m,
            disabled: m === 'scale',
            onClick: () => { skeletonView.setMode(m); loadRender.dirty = true; },
        } : {
            label: t(`quadMenu.${m}`),
            shortcut: { translate: 'W', rotate: 'E', scale: 'S' }[m],
            active: canTransform && transformer?.mode === m,
            disabled: !canTransform,
            onClick: () => { transformer?.setMode(m); showProperties(); },
        };
        toUi.quadMenu(x, y, [
            {
                title: t('quadMenu.display'), quadrant: 'tr', items: [
                    { label: t('quadMenu.showAll'), onClick: showAll },
                    { label: t('quadMenu.hideUnselected'), disabled: !hasSel, onClick: hideUnselected },
                    { label: t('quadMenu.hideSelection'), shortcut: 'H', disabled: !hasSel, onClick: hideSelection },
                ],
            },
            { title: joint ? t('quadMenu.joint', { name: joint.name }) : t('quadMenu.transform'), quadrant: 'br', items: [mode('translate'), mode('rotate'), mode('scale')] },
        ]);
    }
    let rightDown = null;
    canvasEl.addEventListener('contextmenu', e => e.preventDefault(), { signal: life.signal });
    canvasEl.addEventListener('pointerdown', e => { if (e.button === 2) rightDown = { x: e.clientX, y: e.clientY }; }, { signal: life.signal });
    canvasEl.addEventListener('pointerup', e => {
        if (e.button !== 2 || !rightDown) return;
        const moved = Math.hypot(e.clientX - rightDown.x, e.clientY - rightDown.y);
        rightDown = null;
        if (moved > 4) return;   // right-dragged = camera panned
        // skeleton shown: a joint under the pointer is selected first (the menu then works on it)
        if (skeletonView.visible) {
            const joint = skeletonView.pick(e.clientX, e.clientY);
            if (joint >= 0 && joint !== skeletonView.selected) selectBone(joint);
        }
        // without a selection: select the object under the pointer (empty space: menu without selection)
        if (!isModelEntry(selection) && skeletonView.selected < 0) {
            const mesh = pickSelectable(e);
            const entry = mesh ? sceneGraph.entryForObject(mesh) : null;
            if (entry) sceneGraph.select(entry);
        }
        openQuadMenu(e.clientX, e.clientY);
    }, { signal: life.signal });
    // Scene Graph: right click on a row selects it (unless already part of the selection) and opens the menu
    dom.querySelector('#scene-graph [data-tree-list]').addEventListener('contextmenu', e => {
        if (treeContextMenu(sceneGraph.entryAt(e.target), e.clientX, e.clientY)) e.preventDefault();
    }, { signal: life.signal });
    // the menu of a Scene Graph row (also for a remote UI, by key) – true when there is one
    function treeContextMenu(entry, x, y) {
        if (entry?.kind === 'missing') {
            sceneGraph.select(entry, { reveal: false });
            toUi.quadMenu(x, y, [{ title: t('quadMenu.display'), quadrant: 'tr', items: [
                { label: t('properties.missing.relink'), onClick: () => assetsWindow.show() },
                { label: t('quadMenu.delete'), shortcut: t('quadMenu.deleteKey'), onClick: () => removeMissingModel(entry) },
            ] }]);
            return true;
        }
        if (!isModelEntry(entry)) return false;
        if (entry !== selection && !sceneGraph.inSelection(entry)) sceneGraph.select(entry, { reveal: false });
        openQuadMenu(x, y);
        return true;
    }
    const updateHighlight = () => {
        highlighter.set(selection?.object, hovered?.object);
        gridVolumes.outline(selection?.object, hovered?.object);   // volumes have no meshes: their box is outlined
    };

    // --- Materials ---
    const materialManager = new MaterialManager();
    // this player as a source of dragged materials (another tab or player of the page creates them from the description)
    const transferId = initMaterialTransfer(materialManager);
    life.onEnd(() => endMaterialTransfer(materialManager));
    materialManager.scene = scene;
    materialManager.history = history;
    // Node graphs: constants directly, textures are baked (then update the path tracer)
    const graphApplier = new GraphApplier(renderer, {
        onBaked: entry => {
            wake('bake');
            pathTracing.updateMaterials();
            // the means of the new maps: the locked value fields of the material panel and the output node show them
            materialPanel?.refreshValues?.(entry.def.id);
            nodeEditor?.now?.refreshValues?.(entry.def.id);
            grass?.invalidate?.();   // grass reads the colour and its masks at the blades' roots
        },
        uvDomain: material => uvDomainOf(material),
        uvMetric: material => uvMetricOf(material),
    });
    // surface length (mm) of one UV unit on the meshes using a material – the relief of a picture from the file (bump map)
    // gets its slopes from it (graph-apply.js reliefSlopes); the lengths per geometry are cached
    function uvMetricOf(material) {
        const metric = new UvMetric();
        for (const root of [rootGroup, ...extraModels.map(x => x.root)]) {
            root?.traverse(o => {
                if (!o.isMesh || o.material !== material) return;
                const g = o.geometry;
                const hist = g.userData.uvLengths ??= uvLengthHistogram(flatAttribute(g.getAttribute('position'), 3), flatAttribute(g.getAttribute('uv'), 2), g.index?.array ?? null);
                if (o.isInstancedMesh) metric.addCopies(hist, o.matrixWorld.elements, o.instanceMatrix.array, o.count);
                else metric.add(hist, o.matrixWorld.elements);
            });
        }
        return metric.length;
    }
    // attribute values as a plain array (interleaved or normalised attributes copied)
    function flatAttribute(a, size) {
        if (!a) return null;
        if (!a.isInterleavedBufferAttribute && !a.normalized && a.itemSize === size && a.array.length === a.count * size) return a.array;
        const out = new Float32Array(a.count * size);
        for (let i = 0; i < a.count; i++) for (let k = 0; k < size; k++) out[i * size + k] = a.getComponent(i, k);
        return out;
    }
    // UV range of the meshes using a material – a material with a decal (non-repeating picture) is baked over it once
    // (graph-apply.js); the box per geometry is cached
    function uvDomainOf(material) {
        const min = [Infinity, Infinity], max = [-Infinity, -Infinity];
        for (const root of [rootGroup, ...extraModels.map(x => x.root)]) {
            root?.traverse(o => {
                if (!o.isMesh || o.material !== material) return;
                const box = o.geometry.userData.uvBox ??= uvBoxOf(o.geometry);
                if (!box) return;
                for (let i = 0; i < 2; i++) { min[i] = Math.min(min[i], box.min[i]); max[i] = Math.max(max[i], box.max[i]); }
            });
        }
        return Number.isFinite(min[0]) ? { min, max } : null;
    }
    function uvBoxOf(geometry) {
        const a = geometry.getAttribute('uv');
        if (!a) return null;
        const min = [Infinity, Infinity], max = [-Infinity, -Infinity];
        for (let i = 0; i < a.count; i++) {
            const u = a.getX(i), v = a.getY(i);
            if (u < min[0]) min[0] = u; if (u > max[0]) max[0] = u;
            if (v < min[1]) min[1] = v; if (v > max[1]) max[1] = v;
        }
        return { min, max };
    }
    // assignments changed: decal materials bake over a different UV range (re-baked only if it really changed)
    materialManager.addEventListener('change', () => {
        for (const entry of materialManager.list) if (isUvMode(entry.def.graph)) graphApplier.apply(entry);
    });
    materialManager.onApply = entry => graphApplier.apply(entry);
    materialManager.addEventListener('change', () => { wake('material'); pathTracing.updateMaterials(); });   // (also from the library, a transfer)
    materialManager.addEventListener('update', () => pathTracing.updateMaterials());
    materialManager.addEventListener('change', () => { clouds.invalidate(); wool.invalidate(); grass.invalidate(); hair.invalidate(); edges.invalidate(); });
    materialManager.addEventListener('update', () => { clouds.invalidate(); wool.invalidate(); grass.invalidate(); hair.invalidate(); edges.invalidate(); });
    // edited material (alpha map, side …) can change the shadow; assignments are seen by the batcher's comparison
    materialManager.addEventListener('update', () => markShadowsDirty());
    // UV mapping per object: new geometries in place of the import ones (BVH + tangents in the import workers)
    const uvMapper = new UvMapper({
        // tile size of the material on a mesh in mm (node graph output; without a graph the import tile)
        tileOf: material => materialManager.get(material?.userData?.materialId)?.def.graph?.nodes?.find(n => n.type === 'output')?.params?.size ?? 100,
        build: async geometries => (stepModule ?? await loadStepImporter()).buildGeometryBVHs(geometries),
        makeGeometry,
        release: mesh => displacer.release(mesh),
        onApplied: () => {
            displacer.refresh();   // displaced meshes: moved again on their new geometry
            invalidatePathTracing();
            edges.invalidate();
            markShadowsDirty();
            contactShadow.markDirty();
            // decal materials bake over the UV range of their meshes
            for (const entry of materialManager.list) if (isUvMode(entry.def.graph)) graphApplier.apply(entry);
            updateHighlight();
            loadRender.force = true;
            if (sliderDragging) ptAfterDrag = true;
            else updatePathTracingScene();
        },
    });
    let sliderDragging = false, ptAfterDrag = false;
    // displacement (displacement.js): meshes whose material's relief has a displacement height get moved geometry
    const displacer = new Displacer({
        meshes: () => {
            const out = [];
            scene.traverse(o => { if (o.isMesh && o.material?.userData?.materialId) out.push(o); });
            return out;
        },
        build: async geometries => (stepModule ?? await loadStepImporter()).buildGeometryBVHs(geometries),
        makeGeometry,
        onApplied: () => {
            invalidatePathTracing();
            edges.invalidate();
            markShadowsDirty();
            contactShadow.markDirty();
            updateHighlight();
            loadRender.force = true;
            if (sliderDragging) ptAfterDrag = true;
            else updatePathTracingScene();
        },
    });
    graphApplier.onDisplacement = () => displacer.refresh();
    materialManager.addEventListener('change', () => displacer.refresh());
    // cylinder/sphere: the repeats around follow the material's tile size
    materialManager.addEventListener('change', () => uvMapper.refreshMaterials());
    materialManager.addEventListener('update', () => uvMapper.refreshMaterials());
    // subsurface scattering: distance field per geometry with an SSS material (sss-field.js; built on the GPU by sss-sdf.js,
    // loaded on demand – WebGPU only). Checked after material changes and loading (next frame, one pass over the meshes)
    let sssCheck = true;
    materialManager.addEventListener('change', () => { sssCheck = true; });
    materialManager.addEventListener('update', () => { sssCheck = true; });
    let sssBuilder = null;
    let sssBlock = false;   // ?debug test hook (sssClearFields): constant approximation for a comparison
    function syncSssFields() {
        sssCheck = false;
        if (!renderer.backend?.isWebGPUBackend) return;
        const jobs = [];
        for (const mesh of allModelMeshes()) if (mesh.material?.subsurface) { const job = requestField(mesh); if (job) jobs.push(job); }
        if (!jobs.length) return;
        sssBuilder ??= import('./materials/sss-sdf.js');
        sssBuilder.then(async ({ buildField }) => {
            for (const job of jobs) await buildField(renderer, job);
            loadRender.force = true;
            wake('sss');   // (the fields came after the frame that asked – a frozen view draws them now)
        }).catch(err => console.error('[SSS] distance field failed', err));
    }
    const isModelEntry = e => e && (e.kind === 'node' || e.kind === 'model' || e.kind === 'surface' || e.kind === 'selection');
    // material previews (feature 'materials'): rendered under the current environment, as bright as in the scene
    // (switched off: the studio)
    const materialThumbs = uiModules.thumbsModule && new uiModules.thumbsModule.MaterialThumbs(renderer, () => {
        const e = environment.on
            ? { texture: environment.texture, intensity: environment.intensity * environment.lightBoost, rotation: scene.environmentRotation.y }
            : { texture: studioTexture, intensity: 0.8, rotation: 0 };
        // name + resolution (the small studio of the start is not the 4k one) + brightness + rotation
        const name = environment.on ? environment.hdri || 'studio' : 'off';
        return { ...e, id: `${name}|${e.texture?.image?.width ?? 0}|${e.intensity.toFixed(3)}|${e.rotation.toFixed(3)}` };
    },
    // the cloud material has no surface: its preview is a cloud volume around the sphere; wool: the sphere with fibres
    specialPreview,
    // previews wait for the HDRI being loaded / the 4k studio (the small one of the start lit them differently)
    () => Promise.all([environment.pending, environment.on && environment.hdri ? null : upgradeStudio()]));
    const materialPreviews = materialThumbs && createMaterialPreviews(materialThumbs, materialManager, graphApplier);
    // material list, library and editor (feature 'materials') – without it null: every call below is optional
    // ids of the selected part's materials (the material panel marks them)
    const selectionMaterials = () => (isModelEntry(selection) ? materialManager.materialsOf(selection.object) : []);
    // what the material panel works with (engine side – also without the panel: a remote UI's panel calls it)
    const materialHooks = {
        signal: life.signal,
        editing: has('material-editor'),   // parameters, node editor, new/copy (player feature)
        hasSelection: () => isModelEntry(selection),
        onAssignToSelection: id => {
            if (!isModelEntry(selection)) return;
            assignMaterial(selection.object, id);
            toUi.selectionMaterials(selectionMaterials());
        },
        onOpenNodeEditor: (id, nodeId) => openNodeEditor?.(id, nodeId),
        // an open node editor follows the material opened in the panel
        onCurrentChange: id => followNodeEditor(id),
        onMergeDuplicates: () => mergeDuplicateMaterials(),
        // MaterialX (notes/material-format.md): a material as a package, .mtlx / packages into the scene
        onExportMaterial: id => exportMaterialX(id),
        onImportMaterials: () => materialFileInput.click(),
        // own libraries (material-libraries.js, notes/material-library.md "Own libraries")
        onLoadLibrary: () => libraryFileInput.click(),
        onExportLibrary: () => exportSceneLibrary(),
        onLibraryShown: () => { if (APP_MODE) libraries.loadStoredLibraries(); },
        onLibraryAction: (action, id) => libraryAction(action, id),
        thumbs: materialPreviews,   // sphere images by description (engine/material-previews.js)
        // select all meshes with this material (multi-selection, "assign" replaces it on all of them)
        onSelectUsers: id => {
            const entry = materialManager.get(id);
            if (!entry || !rootGroup) return;
            const meshes = [];
            rootGroup.traverse(c => { if (c.isMesh && c.material === entry.material) meshes.push(c); });
            if (meshes.length) sceneGraph.selectMeshes(meshes, t('viewer.objectsWithMaterial', { name: entry.def.name }));
        },
    };
    const materialPanel = uiModules.materialModules && new uiModules.materialModules[0].MaterialPanel(dom.getElementById('materials'), materialManager, materialHooks);
    // HQ pauses (shows its picture, traces nothing) while material previews or node graph bakes use the GPU – their
    // readbacks waited behind the samples (user: "pathtracer anhalten wenn sich materials aktualisieren")
    pathTracing.yieldTo = () => materialThumbs?.busy || graphApplier.baking.size > 0 || graphApplier.previewing > 0;
    // node previews: one output baked small in the bake queue; output node = the material's sphere from the panel.
    // Loaded with its first opening (lazy).
    // what the node editor works with (also the editor of a remote UI)
    const nodeHooks = {
        signal: life.signal,
        preview: (def, nodeId, port, size) => graphApplier.previewNode(def, nodeId, port, size),
        // the pictures from the model file as plain data: texture id + preview image per map key (engine/import-maps.js)
        importMaps: (id, slots) => importMaps(materialManager, id, slots),
        // the material list the editor window must not cover when it opens (float-window.js clearOf)
        clearOf: () => dom.getElementById('materials'),
        materialThumb: (id, size) => materialPanel?.thumbUrl(id, size),
        onThumbReady: cb => materialPanel?.thumbs?.addEventListener('ready', cb),
        // an image from the file that is missing: from its server (on click, like the asset window) or a chosen file
        downloadTexture: url => loadRemoteTextures([url]),
        linkFiles: files => relinkFiles(files),
        replaceImportMap: (materialId, key, file) => replaceImportImage(materialId, key, file),
    };
    const nodeEditor = lazy(async () => new (await import('./node-editor.js')).NodeEditor(dom.getElementById('node-editor'), materialManager, nodeHooks));
    function openNodeEditor(id, nodeId) { toUi.nodes.open(id, nodeId); }
    function followNodeEditor(id) { toUi.nodes.follow(id); }

    // --- HDRI editor (hdri/hdri-editor.js): own procedural HDRIs, free window – loaded with its first opening ---
    // what the HDRI editor works with (also the editor of a remote UI – it sends descriptions, rendered here)
    const hdriHooks = {
        signal: life.signal,
        service: hdriService,
        // rendered image of a description (RGBA half float pixels): shown if that HDRI is (still) the environment
        onApply: ({ half, width, height }, { final, id }) => {
            if (environment.hdri !== CUSTOM_HDRI + id) return;
            let texture = makeEnvTexture(half, width, height);
            // mirrored like on choosing it (environment.select) – edits showed the HDRI unmirrored until it was chosen again
            if (environment.mirror) { const rendered = texture; texture = mirroredHdri(rendered); releaseEnvironment(rendered); }
            environment.useTexture(texture);
            if (!final) pathTracing.updateCamera();   // while dragging: reduced path tracing like orbiting
        },
        onSave: doc => {
            environment.custom.set(doc.id, doc);
            if (selection?.kind === 'environment') showProperties();
        },
        onDuplicate: doc => {
            const copy = cloneHdri(doc);
            copy.name = t('hdriEditor.copyName', { name: doc.name });
            editCustomHdri(copy, { add: true });
        },
        onDelete: async doc => {
            const ok = await confirmDialog({ title: t('hdriEditor.deleteTitle'), message: t('hdriEditor.deleteMessage', { name: doc.name }), confirmLabel: t('hdriEditor.delete'), danger: true });
            if (!ok) return;
            toUi.hdri.close();
            environment.custom.delete(doc.id);
            if (environment.hdri === CUSTOM_HDRI + doc.id) await environment.select('');
            if (selection?.kind === 'environment') showProperties();
        },
        onDrag: active => (active ? pathTracing.beginInteraction() : pathTracing.endInteraction()),
        onImport: () => pickHdriFile(),
        // "+ cube": a light set by a click on the model – only with a model in the scene
        pickLight: hooks => (rootGroup || extraModels.length ? startLightPick(hooks) : (flashStatus(t('status.loadModelFirst')), null)),
        record: step => history.record(step),
        onClose: () => { if (selection?.kind === 'environment') showProperties(); },   // pencil no longer active
    };
    const hdriEditor = lazy(async () => new (await import('./hdri/hdri-editor.js')).HdriEditor(dom.getElementById('hdri-editor'), hdriHooks));
    /** open the HDRI editor for a description (add: new one) – it becomes the environment */
    async function editCustomHdri(doc, { add = false } = {}) {
        if (add) environment.custom.set(doc.id, doc);
        await toUi.hdri.open(doc);
        if (environment.hdri !== CUSTOM_HDRI + doc.id) {
            const before = environment.hdri;
            await environment.select(CUSTOM_HDRI + doc.id);
            history.record({ label: t('properties.environment.undo.hdri'), undo: () => environment.select(before), redo: () => environment.select(CUSTOM_HDRI + doc.id) });
        }
        if (selection?.kind === 'environment') showProperties();
    }
    // an HDRI editor file (.hdri.json – exported in this or another scene, hdri-model.js hdriToFile): a new own HDRI that
    // becomes the environment, open in the editor. Lossless: the description as it was (name, pins, sky, resolution);
    // its id taken by a different HDRI of this scene → a new id, the same one → that one is shown
    async function importCustomHdri(file) {
        let doc;
        try {
            doc = hdriFromFile(await file.text());
        } catch (err) {
            showNotice({ id: 'hdri-import', icon: 'warning', title: t('hdriEditor.importErrorTitle'),
                message: t(`hdriEditor.importError.${['bad-json', 'not-hdri', 'newer'].includes(err.code) ? err.code : 'bad-json'}`, { name: file.name, message: err.message }) });
            return null;
        }
        const own = environment.custom.get(doc.id);
        const same = own && JSON.stringify(normalizeHdri(own)) === JSON.stringify(doc);
        if (own && !same) doc = cloneHdri(doc);
        await editCustomHdri(same ? own : doc, { add: !same });
        flashStatus(t('hdriEditor.imported', { name: doc.name }), 3000);
        return same ? own : doc;
    }
    function pickHdriFile() {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.onchange = () => { if (input.files[0]) importCustomHdri(input.files[0]); };
        input.click();
    }
    const hdriApi = {
        prefix: CUSTOM_HDRI,
        list: () => [...environment.custom.values()],
        // new HDRI from the studio template
        create: () => editCustomHdri(studioPreset(t('hdriEditor.newName', { n: environment.custom.size + 1 })), { add: true }),
        // load an HDRI editor file (file dialog) – a new own HDRI
        load: () => pickHdriFile(),
        edit: id => { const doc = environment.custom.get(id); if (doc) editCustomHdri(doc); },
        isOpen: id => !!hdriEditor.now?.isOpen && hdriEditor.now.docId === id,
    };

    let selection = null;   // selected Scene Graph entry
    let hovered = null;     // entry under the mouse in the Scene Graph
    // the scene's objects – selection, hidden/locked/deleted parts – always (scene files, picking); its panel only with the
    // feature 'scene-graph' (stays hidden otherwise)
    if (!has('scene-graph')) dom.getElementById('scene-graph').style.display = 'none';
    const sceneGraph = new SceneGraph(dom.getElementById('scene-graph'), {
        onVisibility: changed => {
            const kinds = new Set(changed.map(e => e.kind));
            if (kinds.has('node') || kinds.has('model')) pathTracing.updateTransforms();
            if (kinds.has('light') || kinds.has('folder')) { pathTracing.updateLights(); if (ground.enabled) environment.apply({ params: true }); }
            if (kinds.has('slicer') && selection?.kind === 'slicer') showProperties();
            // selection hidden or shown again: remove or restore the gizmo, update the panel
            if (selection && selection.kind !== 'slicer') {
                const target = gizmoTarget(selection);
                if (target !== transformer?.object) transformer?.attach(target, selection.kind);
                showProperties();
            }
            updateHighlight();
        },
        onSelect: entry => {
            wake('select');   // (also from keys, the host page, a remote UI: highlight and gizmo)
            if (entry?.kind === 'view') activateCamera(entry.view);   // click on a camera: it becomes the active one
            selection = entry;
            if (skeletonView.selected >= 0) skeletonView.select(-1);
            transformer?.attach(gizmoTarget(entry), entry?.kind ?? null);
            showProperties();
            updateSlicerHelper();
            toUi.selectionMaterials(selectionMaterials());
            updateHighlight();
            const told = hostApi?.describeSelection(entry) ?? null;   // the host page: { kind, name, path }
            if (JSON.stringify(told) !== lastSelect) { lastSelect = JSON.stringify(told); emit('select', told); }
        },
        onWarn: () => assetsWindow.show(),
        // skeleton marker of a model: select it and show/hide its bones
        onSkeleton: entry => {
            if (selection !== entry) sceneGraph.select(entry);
            skeletonApi.show(entry, !skeletonApi.shown(entry));
            showProperties();
        },
        onHover: entry => { hovered = entry; updateHighlight(); },
        onActivate: entry => { if (isModelEntry(entry)) frameObject(entry.object); },
        onVisibilityEdit: (before, after) => history.record({
            label: t([...after.values()][0] ? 'viewer.undo.show' : 'viewer.undo.hide'),
            undo: () => sceneGraph.applyVisibility(before),
            redo: () => sceneGraph.applyVisibility(after),
        }),
    });
    // --- Cameras (entries below "Camera" in the Scene Graph; user: "there is always the free camera, it cannot be deleted,
    // and then the actual cameras – turning a selected one marks it 'Camera XY (not saved)', saved with a button") ---
    // The free camera is the working view. Own cameras (cameraViews, formerly "saved views"): position, orbit target,
    // field of view, roll and depth of field; a click makes one active and flies there. Orbiting, zooming or changing the
    // lens while one is active changes it unsaved – its entry says so (cameraDirty), "Save" stores the view, "Reset" flies
    // back. Leaving a camera with unsaved changes drops them – a camera is always its saved state (user); one undo step
    // brings the camera back with them. The scene file stores the saved states. The free camera has no saved state: its
    // view is kept when one leaves it (freePose).
    // Adding/renaming/saving/deleting can be undone.
    const cameraViews = [];   // [{ id, name, position, target, fov, roll, dof, exposure?, toneMapping?, lens?, near?, dirty? }]
    let cameraViewSeq = 0;
    const FREE_CAMERA = { id: 0, free: true, get name() { return t('cameraViews.free'); } };
    let activeView = FREE_CAMERA;   // the camera looked through
    // the camera settings are in the panel (a camera or the free camera selected – the focus plane shows then)
    const cameraSelected = () => selection?.kind === 'view' || selection?.kind === 'camera';
    let freePose = null;            // the free camera's view when it was left
    function lightEntry(light) {
        if (!light.userData.entry) {
            const key = light.userData.key ??= 'light-' + (++lightSeq);
            lightRefs.set(key, new WeakRef(light));
            light.userData.entry = { key, kind: 'light', object: light, get name() { return light.name; } };
        }
        return light.userData.entry;
    }
    // a light by its Scene Graph key (properties panel) – also one removed from the scene while the undo history still
    // holds it (undo brings the object back)
    const lightByKey = key => sceneLights().find(l => l.userData.key === key) ?? lightRefs.get(key)?.deref() ?? null;
    // Lights (scene-lights.js): add, copy, rename, delete – each one undo step. The light objects themselves come back on
    // undo (references in the undo history of moves and panel edits stay valid).
    function lightsChanged() {
        refreshSceneGraph();
        markShadowsDirty();
        pathTracing.updateLights();
        if (ground.enabled) environment.apply({ params: true });   // shadow catcher weights
        pathTracing.updateCamera();
        loadRender.force = true;
    }
    function setSceneLights(list) {
        for (const l of sceneLights()) if (!list.includes(l)) lightsGroup.remove(l);
        for (const l of list) if (l.parent !== lightsGroup) lightsGroup.add(l);   // (a spot's target: aimLight keeps its matrix)
        // order as in the list (the path tracer's light order: light passes, shadow catcher)
        lightsGroup.children.sort((a, b) => (list.indexOf(a) + 1 || 1e9) - (list.indexOf(b) + 1 || 1e9));
        if (selection?.kind === 'light' && !list.includes(selection.object)) sceneGraph.select(null);
        toUi.ies.lights(list.map(l => l.userData.key));   // an IES editor whose light was deleted closes
        lightsChanged();
    }
    const lightNameOf = kind => {
        const base = t(`sceneEntries.lightKinds.${kind}`);
        let n = 1;
        while (sceneLights().some(l => l.name === (n === 1 ? base : `${base} ${n}`))) n++;
        return n === 1 ? base : `${base} ${n}`;
    };
    const lightApi = {
        kinds: LIGHT_KINDS,
        async add(kind, ies = null) {
            if (kind === 'rect' || kind === 'disc') await prepareAreaLights();
            const light = createLight(kind, ies?.name ? ies.name.replace(/\.ies$/i, '') : lightNameOf(kind));
            if (kind === 'ies') await setIesProfile(light, ies ?? { id: 'wide' });
            placeLight(light, { center: lightCenter, size: lightSize, eye: camera.position });
            if (light.shadow) {
                if (kind === 'directional') { rememberLightDirection(light); fitShadows(lightSize, lightCenter.clone()); }
                else fitLocalShadow(light, lightSize);
                light.shadow.intensity = shadowsOn ? 1 : 0;
            }
            this._commit(light, t('viewer.undo.addLight', { name: light.name }));
        },
        async duplicate(light) {
            const kind = lightKind(light);
            if (kind === 'rect' || kind === 'disc') await prepareAreaLights();
            const copy = createLight(kind, lightNameOf(kind));
            await applyLightState(copy, { ...lightState(light), name: copy.name }, lightSize);
            // a little to the side, so it can be told apart and grabbed
            if (kind !== 'directional') copy.position.addScaledVector(new THREE.Vector3(1, 0, 0), lightSize * 0.1);
            aimLight(copy);
            if (kind === 'directional') { rememberLightDirection(copy); fitShadows(lightSize, lightCenter.clone()); }
            else if (copy.shadow) fitLocalShadow(copy, lightSize);
            this._commit(copy, t('viewer.undo.copyLight', { name: copy.name }));
        },
        _commit(light, label) {
            const before = sceneLights(), after = [...before, light];
            setSceneLights(after);
            history.record({ label, undo: () => setSceneLights(before), redo: () => setSceneLights(after) });
            sceneGraph.select(lightEntry(light));
        },
        remove(light) {
            if (light.isAmbientLight) return;   // the ambient light stays (one per scene)
            const before = sceneLights(), after = before.filter(l => l !== light);
            setSceneLights(after);
            history.record({ label: t('viewer.undo.deleteLight', { name: light.name }), undo: () => setSceneLights(before), redo: () => setSceneLights(after) });
        },
        rename(light, name) {
            const before = light.name;
            if (!name || name === before) return;
            const apply = n => { light.name = n; toUi.tree(); showProperties(); };
            apply(name);
            history.record({ label: t('viewer.undo.renameLight'), undo: () => apply(before), redo: () => apply(name) });
        },
        strengthOf,
        setStrength: (light, v) => setStrength(light, v, light.userData.rindr?.size || lightSize),
        // IES lights: own profiles, the profile of a light, set one (undo step), load an .ies file (onto `light` or a new one)
        iesProfiles: Object.keys(IES_PROFILES),
        iesOf: light => light.userData.rindr?.ies ?? { id: 'wide' },
        async setIes(light, ies) {
            const before = { ...this.iesOf(light) };
            const apply = async v => {
                await setIesProfile(light, v);
                fitLocalShadow(light, lightSize);
                lightsChanged();
                if (selection?.kind === 'light' && selection.object === light) showProperties();
                toUi.ies.reload(light.userData.key);
            };
            try { await apply(ies); } catch (err) {
                showError(err, { title: t('status.iesFailed', { name: ies.name ?? '' }) });
                return;
            }
            history.record({ label: t('viewer.undo.iesProfile'), undo: () => apply(before), redo: () => apply(ies) });
        },
        async openIes(file, light = null) {
            const text = await file.text();
            const ies = { name: file.name, text };
            if (light) return this.setIes(light, ies);
            try { await this.add('ies', ies); } catch (err) { showError(err, { title: t('status.iesFailed', { name: file.name }) }); }
        },
        // IES editor (ies-editor.js): light distribution of this light – edited live, one undo step per change
        async editIes(light) {
            toUi.ies.open(lightEntry(light).key);
        },
        // file picker for an .ies file
        pickIes(light = null) {
            const input = document.createElement('input');
            input.type = 'file';
            input.accept = '.ies,.IES';
            input.onchange = () => { if (input.files[0]) this.openIes(input.files[0], light); };
            input.click();
        },
        aim: light => aimLight(light),
        fitShadow: light => (light.isDirectionalLight ? fitShadows(lightSize, lightCenter.clone()) : fitLocalShadow(light, lightSize)),
    };
    // the light commands of the properties panel: lights by their key
    const panelLights = {
        kinds: lightApi.kinds,
        iesProfiles: lightApi.iesProfiles,
        add: kind => lightApi.add(kind),
        rename: (key, name) => lightApi.rename(lightByKey(key), name),
        duplicate: key => lightApi.duplicate(lightByKey(key)),
        remove: key => lightApi.remove(lightByKey(key)),
        setIes: (key, ies) => lightApi.setIes(lightByKey(key), ies),
        pickIes: key => lightApi.pickIes(lightByKey(key)),
        editIes: key => lightApi.editIes(lightByKey(key)),
    };

    // lights of a scene file (scene-state.js): by name and kind, otherwise the next unused light of that kind; missing ones
    // created, the rest removed (the ambient light stays). Older files (no kind – only the fixed lights back then): the
    // existing lights are adjusted and all of them kept. No undo step (loading a scene).
    async function restoreLights(items, warnings) {
        const existing = sceneLights(), used = new Set(), list = [];
        const full = items.some(s => s.kind);
        for (const s of items) {
            const kind = s.kind ?? (s.type === 'AmbientLight' ? 'ambient' : s.type === 'DirectionalLight' ? 'directional' : null);
            if (!kind) { warnings.push(t('sceneState.lightNotFound', { name: s.name })); continue; }
            let light = existing.find(l => !used.has(l) && lightKind(l) === kind && l.name === s.name)
                ?? existing.find(l => !used.has(l) && lightKind(l) === kind);
            if (!light && kind !== 'ambient' && full) {
                if (kind === 'rect' || kind === 'disc') await prepareAreaLights();
                light = createLight(kind, s.name);
            }
            if (!light) { warnings.push(t('sceneState.lightNotFound', { name: s.name })); continue; }
            used.add(light);
            list.push(light);
            await applyLightState(light, s, lightSize);
            debugLog(`[Lights] restore ${s.name} (${kind}): ${s.position.map(v => Math.round(v))}`);
            if (light.isDirectionalLight) rememberLightDirection(light);
            else if (light.shadow) fitLocalShadow(light, lightSize);
            if (light.shadow) light.shadow.intensity = shadowsOn ? 1 : 0;
        }
        const keep = existing.filter(l => !used.has(l) && (!full || l.isAmbientLight));
        setSceneLights([...keep.filter(l => l.isAmbientLight), ...list, ...keep.filter(l => !l.isAmbientLight)]);
        fitShadows(lightSize, lightCenter.clone());   // targets + shadow cameras of directional lights created here
    }

    // IES editor window (loaded on first use)
    // what the IES editor works with (by the light's key – also for the editor of a remote UI)
    const iesHooks = {
        // the light by its Scene Graph key (lightByKey)
        name: key => lightByKey(key)?.name ?? '',
        profile: key => profileValues(lightByKey(key)),
        // the light's edited shape, or its profile as editable planes (own profile, file: symmetric → one curve, asymmetric
        // → four planes)
        shape: key => {
            const light = lightByKey(key);
            const ies = light.userData.rindr?.ies;
            if (ies?.curve) return { mode: 'rot', planes: [ies.curve, ies.curve, ies.curve, ies.curve] };
            if (ies?.planes) return { mode: ies.mode ?? 'free', planes: ies.planes };
            const { rows, values } = profileValues(light);
            return { mode: rows === 1 ? 'rot' : 'free', planes: planesFromValues(values, rows) };
        },
        presets: Object.keys(IES_PROFILES),
        onPreview: (key, shape) => {
            const light = lightByKey(key);
            setIesShape(light, shape);
            markShadowsDirty();
            loadRender.force = true;
        },
        // dragging a point: reduced path tracing like a slider, the lights anew on release
        onDrag: active => {
            if (active) pathTracing.beginInteraction();
            else { pathTracing.endInteraction(); pathTracing.updateLights(); }
        },
        onCommit: (key, before, after) => {
            const light = lightByKey(key);
            const apply = shape => {
                setIesShape(light, shape);
                fitLocalShadow(light, lightSize);
                lightsChanged();
                toUi.ies.reload(light.userData.key);
                if (selection?.kind === 'light' && selection.object === light) showProperties();
            };
            apply(after);
            history.record({ label: t('viewer.undo.iesProfile'), undo: () => apply(before), redo: () => apply(after) });
        },
        onPreset: (key, id) => lightApi.setIes(lightByKey(key), { id }),
        onExport: (key, text) => {
            const light = lightByKey(key);
            toUi.download(new File([text], `${light.name.replace(/[\\/:*?"<>|]+/g, '_') || 'rindr'}.ies`, { type: 'text/plain' }));
        },
    };
    const iesEditor = lazy(async () => new (await import('./ies-editor.js')).IesEditor(dom.getElementById('ies-editor'), iesHooks));

    function viewEntry(view) {
        return (view.entry ??= { key: 'view-' + view.id, kind: 'view', view, children: [], get name() { return view.name; },
            get active() { return activeView === view; }, get unsaved() { return !!view.dirty; } });
    }
    // Animated camera of a file (MAX – view.track: times in s, position / target in mm, roll per sample): while it is the active
    // camera, it follows the time of the animation (playing, scrubbing, a scene state) – its saved pose becomes the one at
    // that time, so it stays "saved"; orbiting away is free until the time changes again
    let trackShown = null;   // { view, time } applied last
    // the picture settings of a camera state (cameras saved before had none: the current ones stay)
    function applyViewLook(view) {
        if (view.exposure != null) tone.toneMappingExposure = view.exposure;
        if (view.toneMapping) tone.toneMapping = TONE_MAPPINGS[view.toneMapping] ?? tone.toneMapping;
        if (view.lens) { lens.fromJSON(view.lens); lens.apply(); }
    }

    // Cameras of an imported file (MAX, .fbx, glTF – importedCamera in mesh-importer.js; user: "recognise the cameras … and
    // create them as new cameras") → saved views, appended. They are in the model's space: through its root (centred,
    // placed) into the scene; boxCenter = centre of the model in the root's space (a camera without target orbits the point
    // of its view ray nearest to it – also one whose target is implausibly close: some exporters put the point looked at
    // 1 unit ahead). Field of view: the file's frame (fovAxis, aspect = its render size) fits into the
    // window – the vertical angle shows its whole height and width. Loaded twice: no second copy.
    const roundMm = v => Math.round(v * 1e3) / 1e3;
    const cameraViewApi = {
        get active() { return activeView; },
        // "+ Camera": the current view as a new camera, which becomes the active one
        save() {
            const view = { id: ++cameraViewSeq, name: t('cameraViews.name', { n: cameraViewSeq }), ...captureView() };
            const before = [...cameraViews], after = [...cameraViews, view];
            if (activeView.free) freePose = captureView();
            else activeView.dirty = false;   // its unsaved changes went into the new camera
            activeView = view;
            setCameraViews(after, { select: view });
            history.record({ label: t('viewer.undo.saveView'), undo: () => setCameraViews(before), redo: () => setCameraViews(after) });
            flashStatus(t('status.viewSaved', { name: view.name }));
        },
        fly: view => flyToView(view),
        rename(view, name) {
            const before = view.name;
            if (name === before) return;
            const apply = n => { view.name = n; toUi.tree(); showProperties(); };
            apply(name);
            history.record({ label: t('viewer.undo.renameView'), undo: () => apply(before), redo: () => apply(name) });
        },
        // "Save": the current view into the active camera (or a chosen one)
        overwrite(view) {
            const keys = ['position', 'target', 'fov', 'roll', 'dof', 'exposure', 'toneMapping', 'lens'];
            const before = Object.fromEntries(keys.map(k => [k, view[k]]));
            const after = captureView();
            const apply = state => {
                Object.assign(view, state);
                view.dirty = view === activeView ? !samePose(captureView(), view) : false;
                toUi.tree();
                if (selection?.kind === 'view' && selection.view === view) showProperties();
            };
            apply(after);
            history.record({ label: t('viewer.undo.overwriteView'), undo: () => apply(before), redo: () => apply(after) });
            flashStatus(t('status.viewOverwritten', { name: view.name }));
        },
        // "Reset": back to the saved state (unsaved changes dropped)
        reset(view) {
            if (view !== activeView) { activateCamera(view); return; }
            flyToView(view);
        },
        remove(view) {
            this.removeMany([view]);
        },
        // several views at once (multi-selection) – one undo step
        removeMany(views) {
            views = views.filter(v => !v.free);
            const before = [...cameraViews], after = cameraViews.filter(v => !views.includes(v));
            if (after.length === before.length) return;
            if (selection?.kind === 'views') sceneGraph.select(null);
            setCameraViews(after);
            history.record({ label: t('viewer.undo.deleteView', { count: views.length }), undo: () => setCameraViews(before), redo: () => setCameraViews(after) });
        },
    };

    // --- Animation (animated glTF/.fbx, animation.js): play bar above the toolbar ---
    // All animated models share one timeline. While playing/scrubbing only the raster view runs
    // (pauseForEdit); afterwards the path tracer gets the current frame.
    const animations = [];   // [{ anim: ModelAnimation, owner: 'main' | extra id }]
    let animPlaying = false, animScrubbing = false, animLast = 0;
    let hqBeforePlay = false;   // HQ was on when playing started (restored on pause)
    // play bar (feature 'animation'): what it asks for (also from a remote UI) and the bar itself
    const playbarHooks = {
        onPlay: play => setAnimPlaying(play),
        onScrub: time => {
            if (!animScrubbing) {
                finishPoseBlend();
                animScrubbing = true;
                setAnimPlaying(false);
                pathTracing.pauseForEdit();
                clipAnims().forEach(a => goLive(a.anim));   // GPU skinning while scrubbing
            }
            clipAnims().forEach(a => a.anim.setTime(time));
            loadRender.dirty = true;
            updatePlaybar();
        },
        onScrubEnd: () => { animScrubbing = false; settleAnimation(); },
        onClip: index => { clipAnims()[0]?.anim.setClip(index); settleAnimation(); updatePlaybar(); },
    };
    const playbar = has('animation') ? createPlaybar(dom.getElementById('playbar'), playbarHooks, { t }) : null;
    // models with animation clips (the play bar); models with morph targets only are in `animations` too
    const clipAnims = () => animations.filter(a => a.anim.clips.length);
    // the play bar's state (toUi.playbar): shown with clips, playing, time and length, the clips of the first model
    function updatePlaybar() {
        const list = clipAnims();
        const first = list[0]?.anim;
        toUi.playbar(first ? { visible: true, playing: animPlaying, time: first.time, duration: Math.max(...list.map(a => a.anim.duration)),
            fps: clipFps(first.clips[first.clipIndex]), clips: first.clips.map(c => c.name), clipIndex: first.clipIndex } : { visible: false });
    }
    // pause playing/scrubbing: pose into our meshes, puppet out of the scene
    function stopAnimation() {
        if (animPlaying) setAnimPlaying(false);
        else if (animScrubbing) { animScrubbing = false; settleAnimation(); }
    }
    function setAnimPlaying(play) {
        if (play === animPlaying || (play && !clipAnims().length)) return;
        animPlaying = play;
        // playing = raster only: in HQ switch to Default for the time being (otherwise zooming/orbiting resumed
        // the path tracer, which does not show the running animation) – back to HQ on pause
        if (play && viewMode === 'hq') { setViewMode('default'); hqBeforePlay = true; }
        if (play) finishPoseBlend();
        if (play) { animLast = performance.now(); pathTracing.pauseForEdit(); clipAnims().forEach(a => goLive(a.anim)); }
        else settleAnimation();
        if (!play && hqBeforePlay) { hqBeforePlay = false; setViewMode('hq'); }
        updatePlaybar();
    }
    // Show a model's deformed parts live (play, scrub, joint drag, pose blend, morph slider). The first time with these
    // materials (and view mode / lens target) the puppet's skinned meshes need new shader variants (vertex shader with the
    // bone matrices): built in the first live frame, three.js creates their pipelines synchronously – the GPU process
    // blocked and the page froze (.fbx figure with 5 maps: 1.1 s with a warm shader cache, much longer without; playing
    // again was smooth). Instead the next frame only compiles them like the first Basic/Default (announcePrepare):
    // compileLive – the puppet alone, in the raster context and for the AO pre-pass, pipelines asynchronous; the canvas
    // keeps the previous image, the animation clock and a pose blend wait.
    function goLive(anim) {
        anim.startLive();
        if (!anim.isLive) return;   // node animation only: nothing skinned
        const key = liveCompileKey(anim);
        if (anim.compiledKey !== key) {
            anim.compiledKey = key;
            prepare.live.add(anim);
            prepare.shown = true;
        } else if (anim.compiling) {   // precompileLive still running: wait for it the same way
            prepare.jobs++;
            prepare.shown = true;
            anim.compiling.finally(() => { prepare.jobs--; loadRender.force = true; });
        }
    }
    const liveCompileKey = anim => `${anim.liveKey()}|${viewMode === 'hq' ? 'default' : viewMode}|${lens.active ? 1 : 0}`;

    // paused: the path tracer renders the current frame (deformed meshes: new BVHs + scene)
    function settleAnimation(list = clipAnims(), options) {
        list.forEach(a => a.anim.settle(options));
        grass.invalidate();   // deformed meshes: blades for the new pose
        hair.invalidate();
        pathTracing.resumeAfterEdit('node');
        contactShadow.markDirty();
        if (list.some(a => a.anim.deforms)) { pathTracing.invalidate(); updatePathTracingScene(); }
    }

    // --- Morph targets (blend shapes): sliders in the properties of a model/part with such meshes ---
    // Dragging: the puppet's mesh shows the mix live (GPU), release: baked once into our meshes (path tracer,
    // picking, section) + one undo step per slider move (same slider within 1 s = one step).
    const animOf = entry => animations.find(a => a.owner === (extraOf(entry) ?? 'main'))?.anim;
    // our meshes below a Scene Graph entry (model: all of it)
    const meshesOf = entry => { const set = new Set(); entry?.object?.traverse?.(o => { if (o.isMesh) set.add(o); }); return set; };
    let morphEditing = null;   // anim being dragged live
    function settleMorphs(anim) {
        morphEditing = null;
        if (animPlaying || animScrubbing) return;   // the animation settles itself on pause
        settleAnimation([{ anim }], { morphsOnly: true });
        loadRender.dirty = true;
    }
    function setMorphValue(anim, name, value) {
        anim.setMorph(name, value);
        settleMorphs(anim);
        showProperties();
    }
    const morphApi = {
        list(entry) {
            const anim = animOf(entry);
            if (!anim?.morphs.size) return [];
            return anim.morphNames(entry.kind === 'model' ? null : meshesOf(entry)).map(name => ({ name, value: anim.getMorph(name) }));
        },
        get: (entry, name) => animOf(entry)?.getMorph(name) ?? 0,
        set(entry, name, value) {
            const anim = animOf(entry);
            if (!anim) return;
            if (morphEditing !== anim) { morphEditing = anim; pathTracing.pauseForEdit(); goLive(anim); }
            anim.setMorph(name, value);
            loadRender.dirty = true;
        },
        end(entry, name, before) {
            const anim = animOf(entry);
            if (!anim) return;
            const after = anim.getMorph(name);
            settleMorphs(anim);
            if (after === before) return;
            history.record({
                label: t('viewer.undo.morph', { name }), mergeKey: 'morph:' + name,
                undo: () => setMorphValue(anim, name, before),
                redo: () => setMorphValue(anim, name, after),
            });
        },
        reset(entry) {
            const anim = animOf(entry);
            if (!anim) return;
            const names = anim.morphNames(entry.kind === 'model' ? null : meshesOf(entry));
            const before = Object.fromEntries(names.map(n => [n, anim.getMorph(n)]));
            if (!names.some(n => before[n])) return;
            const apply = values => { names.forEach(n => anim.setMorph(n, values[n] ?? 0)); settleMorphs(anim); showProperties(); };
            apply({});
            history.record({ label: t('viewer.undo.morphReset'), undo: () => apply(before), redo: () => apply({}) });
        },
    };
    // --- Skeleton (skinned models): bones + joints shown on top, a clicked joint gets its own gizmo (skeleton-view.js) ---
    function selectBone(index) {
        skeletonView.select(index);
        // the model gizmo makes room for the joint's
        if (index >= 0) transformer?.attach(null, null);
        else transformer?.attach(gizmoTarget(selection), selection?.kind ?? null);
        showProperties();
        loadRender.dirty = true;
    }
    function hideSkeleton() {
        if (skeletonView.selected >= 0) selectBone(-1);
        skeletonView.hide();
        loadRender.dirty = true;
    }
    // pose of the bones (all others back to the pose at import); a model with clips keeps its clip pose without one
    function applyPose(anim, values, { partial = false } = {}) {
        stopAnimation();
        anim.setPose(values, { partial });
        anim.handPosed = Object.keys(values).length > 0;
        anim.activePose = null;
        if (!Object.keys(values).length && anim.clips.length) anim.setTime(anim.time);
        settleAnimation([{ anim }]);
        loadRender.dirty = true;
    }
    // soft transition into a pose (pose list, undo/redo, reset): the bones run from the current posture to the target
    // (positions linear, rotations slerp, smoothstep over SKELETON.poseBlendMs) – the puppet live meanwhile, at the end the
    // exact pose baked (applyPose). Time counted per frame, at most 50 ms each: the first live frame compiles the skinning
    // shaders (a stall) – by wall clock the blend had jumped half-way. Playing, scrubbing or dragging a joint finishes a
    // running blend first.
    let poseBlend = null;
    const _qa = new THREE.Quaternion(), _qb = new THREE.Quaternion();
    function blendPose(anim, values, { partial = false, onDone } = {}) {
        finishPoseBlend();
        stopAnimation();
        const ms = SKELETON.poseBlendMs;
        if (!(ms > 0)) { applyPose(anim, values, { partial }); onDone?.(); return; }
        const from = anim.bones.map(b => [...b.position.toArray(), ...b.quaternion.toArray()]);
        pathTracing.pauseForEdit();
        goLive(anim);
        let to = anim.poseTargets(values, { partial });
        if (!Object.keys(values).length && anim.clips.length) {
            // back to the clip's pose at the current time: computed on the puppet, then the start posture again
            anim.setPose({});
            anim.setTime(anim.time);
            to = anim.bones.map(b => [...b.position.toArray(), ...b.quaternion.toArray()]);
            anim.bones.forEach((b, i) => { b.position.fromArray(from[i], 0); b.quaternion.fromArray(from[i], 3); });
        }
        poseBlend = { anim, values, partial, from, to, elapsed: 0, last: null, ms, onDone };
        loadRender.dirty = true;
    }
    function stepPoseBlend(now) {
        if (!poseBlend) return;
        const { anim, from, to, ms } = poseBlend;
        if (preparing()) { poseBlend.last = now; return; }   // waits for the puppet's shaders (goLive)
        if (poseBlend.last !== null) poseBlend.elapsed += Math.min(now - poseBlend.last, 50);
        poseBlend.last = now;
        const t = Math.min(poseBlend.elapsed / ms, 1), e = t * t * (3 - 2 * t);
        anim.bones.forEach((b, i) => {
            const a = from[i], z = to[i];
            if (!z) return;
            b.position.set(a[0] + (z[0] - a[0]) * e, a[1] + (z[1] - a[1]) * e, a[2] + (z[2] - a[2]) * e);
            b.quaternion.slerpQuaternions(_qa.fromArray(a, 3), _qb.fromArray(z, 3), e);
        });
        loadRender.dirty = true;
        if (t >= 1) finishPoseBlend();
    }
    function finishPoseBlend() {
        if (!poseBlend) return;
        const { anim, values, partial, onDone } = poseBlend;
        poseBlend = null;
        applyPose(anim, values, { partial });   // exact target, baked (its settle resumes the path tracer paused above)
        onDone?.();
    }
    const skeletonApi = {
        available: entry => entry?.kind === 'model' && !!animOf(entry)?.bones.length,
        shown: entry => !!animOf(entry) && skeletonView.anim === animOf(entry),
        show(entry, on) {
            const anim = animOf(entry);
            if (!anim) return;
            if (on) { if (skeletonView.selected >= 0) selectBone(-1); skeletonView.show(anim); loadRender.dirty = true; refreshSceneGraph(); }
            else if (skeletonView.anim === anim) { hideSkeleton(); refreshSceneGraph(); }
        },
        joint: () => skeletonView.selectedBone?.name ?? null,
        // with clips the bones are away from the import pose anyway – only a hand-made pose counts
        posed: entry => { const anim = animOf(entry); return !!anim && (anim.clips.length ? !!anim.handPosed : Object.keys(anim.poseValues()).length > 0); },
        reset(entry) {
            const anim = animOf(entry);
            if (!anim) return;
            const before = anim.poseValues({ round: false });
            if (!Object.keys(before).length) return;
            const apply = values => blendPose(anim, values, { onDone: () => showProperties() });
            apply({});
            history.record({ label: t('viewer.undo.poseReset'), undo: () => apply(before), redo: () => apply({}) });
        },
    };
    // pose list of the skeleton section: poses of the file + own ones ({ name, values }); applying, saving, renaming and
    // deleting are undo steps
    const poseOf = (anim, id) => [...anim.filePoses, ...anim.userPoses].find(p => p.id === id);
    let poseSeq = 0;
    // apply a pose of the list; `before` = the pose to undo to (all bones away from the import pose)
    function usePose(anim, pose) {
        const before = anim.poseValues({ round: false }), beforeActive = anim.activePose;
        const apply = () => blendPose(anim, pose.values, { partial: !!pose.partial, onDone: () => { anim.activePose = pose.id; showProperties(); } });
        apply();
        history.record({
            label: t('viewer.undo.poseApply', { name: pose.name }),
            undo: () => blendPose(anim, before, { onDone: () => { anim.activePose = beforeActive; showProperties(); } }),
            redo: apply,
        });
    }
    function setUserPoses(anim, list) {
        anim.userPoses = list;
        showProperties();
    }
    Object.assign(skeletonApi, {
        poses(entry) {
            const anim = animOf(entry);
            if (!anim) return [];
            return [...anim.filePoses.map(p => ({ id: p.id, name: p.name, user: false })), ...anim.userPoses.map(p => ({ id: p.id, name: p.name, user: true }))]
                .map(p => ({ ...p, active: anim.activePose === p.id }));
        },
        apply(entry, id) {
            const anim = animOf(entry), pose = anim && poseOf(anim, id);
            if (pose) usePose(anim, pose);
        },
        // the current pose (also a point in time of a clip) under a new name
        save(entry) {
            const anim = animOf(entry);
            if (!anim) return;
            const before = anim.userPoses;
            const pose = { id: `user:${++poseSeq}`, name: t('properties.skeleton.poseName', { n: before.length + 1 }), values: anim.poseValues({ round: false }) };
            const after = [...before, pose];
            setUserPoses(anim, after);
            anim.activePose = pose.id;
            showProperties();
            history.record({ label: t('viewer.undo.poseSave'), undo: () => setUserPoses(anim, before), redo: () => setUserPoses(anim, after) });
            return pose.id;
        },
        rename(entry, id, name) {
            const anim = animOf(entry);
            const pose = anim?.userPoses.find(p => p.id === id);
            name = name.trim();
            if (!pose || !name || name === pose.name) return;
            const before = anim.userPoses, after = before.map(p => (p === pose ? { ...p, name } : p));
            setUserPoses(anim, after);
            history.record({ label: t('viewer.undo.poseRename'), undo: () => setUserPoses(anim, before), redo: () => setUserPoses(anim, after) });
        },
        remove(entry, id) {
            const anim = animOf(entry);
            if (!anim?.userPoses.some(p => p.id === id)) return;
            const before = anim.userPoses, after = before.filter(p => p.id !== id);
            setUserPoses(anim, after);
            history.record({ label: t('viewer.undo.poseDelete'), undo: () => setUserPoses(anim, before), redo: () => setUserPoses(anim, after) });
        },
    });
    // scene state: own poses of a model (the file's come with the file)
    function poseListState(owner) {
        const anim = animations.find(a => a.owner === owner)?.anim;
        const round = values => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.map(x => +x.toPrecision(7))]));
        return anim?.userPoses.length ? anim.userPoses.map(p => ({ name: p.name, values: round(p.values) })) : undefined;
    }
    function setModelPoses(rm, list) {
        const anim = animations.find(a => a.owner === (rm.main ? 'main' : rm.id))?.anim;
        if (!anim?.bones.length) return;
        anim.userPoses = list.map(p => ({ id: `user:${++poseSeq}`, name: String(p.name || ''), values: p.values || {} }));
    }
    // scene state: hand-made pose of a model with a skeleton (bones away from the pose at import)
    function setModelPose(rm, values) {
        const anim = animations.find(a => a.owner === (rm.main ? 'main' : rm.id))?.anim;
        if (anim?.bones.length) applyPose(anim, values);
    }
    // scene state: clip + point in time of an animated model
    function poseState(owner) {
        const anim = animations.find(a => a.owner === owner)?.anim;
        return anim?.bones.length ? anim.poseValues() : undefined;
    }
    function animState(owner) {
        const anim = animations.find(a => a.owner === owner)?.anim;
        return anim?.clips.length ? { clip: anim.clipIndex, time: +anim.time.toFixed(3) } : undefined;
    }
    function setModelAnimation(rm, { clip = 0, time = 0 } = {}) {
        const anim = animations.find(a => a.owner === (rm.main ? 'main' : rm.id))?.anim;
        if (!anim?.clips.length) return;
        stopAnimation();
        if (clip !== anim.clipIndex) anim.setClip(clip);
        anim.setTime(time);
        settleAnimation([{ anim }]);
        updatePlaybar();
    }
    // scene state: morph values of a model (all others 0)
    function setModelMorphs(rm, values) {
        const anim = animations.find(a => a.owner === (rm.main ? 'main' : rm.id))?.anim;
        if (anim?.morphs.size && anim.setMorphs(values)) settleMorphs(anim);
    }
    let animUiLast = 0;
    function stepAnimation(now) {
        if (!animPlaying) return;
        if (preparing()) { animLast = now; return; }   // the puppet's shaders compile (goLive): the clock waits
        const dt = Math.min((now - animLast) / 1000, 0.5);   // real time; at most 0.5 s per frame (inactive tab)
        animLast = now;
        clipAnims().forEach(a => a.anim.update(dt));
        loadRender.dirty = true;
        // time display and contact shadow ~10× per second (both cost every frame otherwise)
        if (now - animUiLast > 100) { animUiLast = now; updatePlaybar(); contactShadow.markDirty(); }
    }

    // Scene Graph content: main model (primaryContent) + additionally loaded models (extraModels)
    let primaryContent = null;
    let missingModels = [];     // models of an opened scene whose files were not found: [{ sceneIndex, name, chunk }]
    let assetsWindow = null;    // asset window (created further down)
    let updateAssetsTool = null;
    let mainSceneIndex = 0;     // position of the main model in the opened scene file
    const extraModels = [];   // [{ id, name, root, meshes, nodeGroups, content }]
    // BCF button visibility (set once the toolbar button exists – refreshSceneGraph already runs at startup)
    const bcfUi = { update: () => {} };
    let splatMesh = null;   // Gaussian splat scene (SplatMesh) – the main model; PBR models can be added (declared before the first refreshSceneGraph)
    function refreshSceneGraph() {
        sssCheck = true;   // new or changed meshes: SSS distance fields (syncSssFields)
        if (primaryContent) primaryContent.warn = model?.missingTextures?.length || 0;
        // morph target marker (icon in the Scene Graph)
        const morphCount = owner => animations.find(a => a.owner === owner)?.anim.morphs.size || 0;
        if (primaryContent) primaryContent.morphs = morphCount('main');
        for (const x of extraModels) if (x.content) x.content.morphs = morphCount(x.id);
        // skeleton marker: number of bones, lit while the skeleton view shows that model
        const skeleton = (content, owner) => {
            const anim = animations.find(a => a.owner === owner)?.anim;
            content.bones = anim?.bones.length || 0;
            content.skeletonShown = !!anim && skeletonView.anim === anim;
        };
        if (primaryContent) skeleton(primaryContent, 'main');
        for (const x of extraModels) if (x.content) skeleton(x.content, x.id);
        const entries = sceneEntries;
        bcfUi.update();
        sceneGraph.setContent(entries, primaryContent, extraModels.map(x => x.content), missingModels.map(m => m.name));
        assetsWindow?.refresh();
        updateAssetsTool?.();
    }
    refreshSceneGraph();

    // --- Assign material via drag & drop (3D view or Scene Graph) ---
    function materialFromDrop(e) {
        try {
            const data = JSON.parse(e.dataTransfer.getData(MATERIAL_MIME));
            // from another RINDR tab or player: created from its description (textures follow – material-transfer.js)
            if (data.tab && data.tab !== transferId) return materialFromTransfer(data, materialManager);
            if (data.id) return materialManager.get(data.id);
            if (data.libraryId) return materialManager.fromLibrary(data.libraryId, data.preset);
        } catch { /* no material data */ }
        return null;
    }
    // override material of a splat from a dropped material: its base values (colour, metal, roughness, glow) – a library
    // material is not added to the scene for it
    function splatMaterialFromDrop(e) {
        let data;
        try { data = JSON.parse(e.dataTransfer.getData(MATERIAL_MIME)); } catch { return null; }
        const source = data.tab && data.tab !== transferId ? data.def
            : data.id ? materialManager.get(data.id)?.def : MATERIAL_PRESETS.find(p => p.libraryId === data.libraryId) || data.preset;
        if (!source) return null;
        const p = source.params || {};
        return { name: source.name || presetName(data.libraryId), color: p.color ?? '#808080', metalness: p.metalness ?? 0, roughness: p.roughness ?? 0.5,
            emissive: p.emissive ?? '#000000', emissiveIntensity: p.emissiveIntensity ?? 1, detail: 1 };
    }
    // relighting / override material of the splats (properties panel, material drop) – one undo step
    // (mergeKey: slider edits of one value merge into one step; the panel is rebuilt only when its rows change)
    // splats in HQ: the volume baked (progress display meanwhile), then the path tracer gets the scene with it
    function prepareSplatVolume() {
        if (splatVolume.ready || !splatMesh || splatMesh.loading) return;
        // the splat volume's data is the page's (splat-volume.js): baked by the player that has HQ (onAttach otherwise)
        if (playerCount() > 1 && !pathTracing.owner) return;
        showProgress(t('status.splatVolume'), 0);   // progress display bottom left, the worker reports the share done
        splatVolume.ensure(renderer, f => showProgress(t('status.splatVolume'), f)).then(ok => {
            hideProgress();
            if (!ok) return;
            invalidatePathTracing();
            updatePathTracingScene();
        });
    }
    function setSplatLook(next, { mergeKey, record = true } = {}) {
        if (!splatMesh) return;
        const splat = splatMesh;
        const before = { mode: splat.look.mode, material: splat.look.material && { ...splat.look.material } };
        const after = { mode: next.mode ?? before.mode, material: next.material !== undefined ? next.material && { ...next.material } : before.material };
        if (JSON.stringify(after) === JSON.stringify(before)) return;   // nothing changed: no undo step
        const apply = (state, refresh) => {
            splat.setLook(state);
            splatVolume.sync();   // HQ: emitting (baked) or scattering (relit), override material
            pathTracing.updateMaterials();
            splatOpacity.markDirty();
            splatEnv.markDirty();
            loadRender.force = true;
            if (refresh && selection) showProperties();
        };
        apply(after, before.mode !== after.mode || !before.material !== !after.material);
        if (record) history.record({ label: t('properties.splatLook.undo'), mergeKey, undo: () => apply(before, true), redo: () => apply(after, true) });
    }
    // Target of a material drop: if it is in the multi-selection, the drop applies to the whole selection
    // (a sub-surface stays single unless it is marked itself)
    const dropEntryFor = entry => (sceneGraph.inSelection(entry) && (entry.kind !== 'surface' || sceneGraph.marked.has(entry)) ? selection : entry);
    // Drop target in the 3D view: part, with Alt only the hit sub-surface (face colour)
    const dropEntryForMesh = (mesh, alt) => {
        if (!mesh) return null;
        const surface = alt && sceneGraph.entryForObject(mesh, { surfaces: true });
        return surface?.kind === 'surface' ? surface : dropEntryFor(sceneGraph.entryForObject(mesh));
    };
    function dropOnto(entry, e, { exact = false } = {}) {
        if (!exact) entry = dropEntryFor(entry);
        if (!isModelEntry(entry)) return;
        // Gaussian splats: the material's base values become their override material (relit) – no material slot
        if (splatMesh && entry.kind !== 'selection' && holdsSplat(entry.object)) {
            const def = splatMaterialFromDrop(e);
            if (def) setSplatLook({ material: def, mode: splatMesh.look.mode === 'baked' ? splatMesh.defaultLitMode : splatMesh.look.mode });
            return;
        }
        // create library material + assign = one undo step
        history.transaction(t('viewer.undo.assignMaterial'), () => {
            const mat = materialFromDrop(e);
            if (!mat) return;
            assignMaterial(entry.object, mat.def.id);
            toUi.openMaterial(mat.def.id, 'scene');
        });
        if (selection) toUi.selectionMaterials(selectionMaterials());
        toUi.tree();   // names/colours of the sub-surfaces
    }

    // Assign a material to all meshes under object, remember the previous materials for undo
    // (via the mesh index – meshes are replaced in the same order on re-tessellation)
    // mesh index over the main model and the additional models (in this order)
    let meshIndex = { list: null, extras: null, all: [], map: null };
    function allModelMeshes() {
        const extras = extraModels.map(x => x.id).join(',');
        if (meshIndex.list !== currentMeshes || meshIndex.extras !== extras) {
            const all = [...currentMeshes, ...extraModels.flatMap(x => x.meshes)];
            meshIndex = { list: currentMeshes, extras, all, map: new Map(all.map((m, i) => [m, i])) };
        }
        return meshIndex.all;
    }
    function indexOfMesh(mesh) {
        allModelMeshes();
        return meshIndex.map.get(mesh);
    }
    function assignMaterial(object, id, { force = false, quiet = false } = {}) {
        const target = materialManager.get(id)?.material;
        if (!target) return;
        // locked parts keep their material (merging duplicates still applies – it changes nothing visible)
        if (!force) {
            const open = [];
            let locked = 0;
            object.traverse(c => { if (c.isMesh) { if (meshLocked(c)) locked++; else open.push(c); } });
            if (locked && !quiet) flashStatus(t(open.length ? 'status.lockedPartial' : 'status.lockedNoMaterial', { count: locked }), 3000);
            if (locked && !open.length) return;
            if (locked) object = { traverse: fn => open.forEach(fn) };
        }
        const previous = new Map();   // previous material ID -> mesh indices
        object.traverse(c => {
            if (!c.isMesh || c.material === target) return;
            const i = indexOfMesh(c);
            const old = c.material?.userData?.materialId;   // animation puppet (material array): not ours
            if (i === undefined || !old) return;
            if (!previous.has(old)) previous.set(old, []);
            previous.get(old).push(i);
        });
        materialManager.assign(object, id);
        if (!previous.size) return;
        const all = [...previous.values()].flat();
        const setMaterial = (matId, indices) => {
            const entry = materialManager.get(matId);
            if (!entry) return;
            const all = allModelMeshes();
            for (const i of indices) if (all[i]) all[i].material = entry.material;
        };
        history.record({
            label: t('viewer.undo.assignMaterial'),
            undo: () => { previous.forEach((indices, old) => setMaterial(old, indices)); materialManager.dispatchEvent(new CustomEvent('change')); },
            redo: () => { setMaterial(id, all); materialManager.dispatchEvent(new CustomEvent('change')); },
        });
    }

    // Merge identical materials (e.g. the same file loaded twice): the meshes of the duplicates get the
    // most used one, the duplicates are deleted – one undo step (re-assignment by mesh index + re-creation)
    async function mergeDuplicateMaterials() {
        const groups = await materialManager.findDuplicates();
        if (!groups.length) { flashStatus(t('materials.merge.none'), 3000); return; }
        let merged = 0;
        history.transaction(t('materials.merge.undo'), () => {
            for (const [keeper, ...dups] of groups) {
                const dupSet = new Set(dups);
                for (const mesh of allModelMeshes()) {
                    if (dupSet.has(mesh.material?.userData?.materialId)) assignMaterial(mesh, keeper, { force: true });
                }
                for (const id of dups) if (materialManager.remove(id)) merged++;
            }
        });
        if (materialPanel?.current && !materialManager.get(materialPanel.current)) materialPanel.current = null;
        toUi.selectionMaterials(selectionMaterials(), { select: false });
        flashStatus(t('materials.merge.done', { count: merged }), 4000);
    }

    // --- Undo / redo ---
    function undoRedo(redo) {
        if (imports.loading) { flashStatus(t('status.busyLoading')); return; }
        if (transformer?.dragging) return;
        const label = redo ? history.redo() : history.undo();
        if (!label) { flashStatus(t(redo ? 'status.nothingToRedo' : 'status.nothingToUndo')); return; }
        // update the display to the restored state
        toUi.tree();
        transformer?.sync();
        showProperties();
        toUi.selectionMaterials(selectionMaterials(), { select: false });
        updateHighlight();
        flashStatus(t(redo ? 'status.redone' : 'status.undone', { label }));
    }
    let dropTarget = null;
    const setDropTarget = entry => {
        if (entry === dropTarget) return;
        dropTarget = entry;
        highlighter.set(selection?.object, (dropTarget || hovered)?.object);
    };
    const isMaterialDrag = e => e.dataTransfer?.types.includes(MATERIAL_MIME);
    // dragover fires continuously (~every 50 ms) even without moving: pick only when the pointer/Alt changed
    let dragPick = '', dropLocked = false;
    canvasEl.addEventListener('dragover', e => {
        if (!isMaterialDrag(e)) return;
        e.preventDefault();
        const key = `${e.clientX},${e.clientY},${e.altKey}`;
        if (key !== dragPick) {
            dragPick = key;
            const target = dropEntryForMesh(pickMesh(e), e.altKey);
            dropLocked = fullyLocked(target);   // locked part: no highlight, "not allowed" cursor
            setDropTarget(dropLocked ? null : target);
        }
        e.dataTransfer.dropEffect = dropLocked ? 'none' : 'copy';
    }, { signal: life.signal });
    canvasEl.addEventListener('dragleave', () => { dragPick = ''; setDropTarget(null); }, { signal: life.signal });
    canvasEl.addEventListener('drop', e => {
        if (!isMaterialDrag(e)) return;
        e.preventDefault();
        const target = dropTarget;
        setDropTarget(null);
        if (target) dropOnto(target, e, { exact: true });   // target is already known (dragover)
    }, { signal: life.signal });
    const graphList = dom.querySelector('#scene-graph [data-tree-list]');
    graphList.addEventListener('dragover', e => {
        if (!isMaterialDrag(e)) return;
        const entry = sceneGraph.entryAt(e.target);
        if (!isModelEntry(entry)) return setDropTarget(null);
        e.preventDefault();
        const target = dropEntryFor(entry);
        const locked = fullyLocked(target);
        e.dataTransfer.dropEffect = locked ? 'none' : 'copy';
        setDropTarget(locked ? null : target);
    });
    graphList.addEventListener('dragleave', () => setDropTarget(null));
    graphList.addEventListener('drop', e => {
        if (!isMaterialDrag(e)) return;
        e.preventDefault();
        const entry = sceneGraph.entryAt(e.target);
        setDropTarget(null);
        dropOnto(entry, e);
    });

    // --- Selection by clicking into the 3D view (BVH-accelerated raycasting) ---
    const raycaster = patchRaycaster(new THREE.Raycaster());
    raycaster.firstHitOnly = true;
    raycaster.layers.enable(BATCH_LAYER);
    raycaster.layers.enable(29);   // SPLAT_LAYER: splats drawn in their own pass (scene with models)
    // shown? (a mesh hidden only because the animation shows its puppet counts as shown – picking while playing)
    const isShown = o => {
        if (o && !o.visible && !o.userData.liveHidden) return false;
        for (o = o?.parent; o; o = o.parent) if (!o.visible) return false;
        return true;
    };
    const pickMesh = event => pickHit(event)?.object ?? null;
    // what a click into the viewport selects – not a splat scan the camera stands in (selected in the Scene Graph)
    const pickSelectable = event => { const mesh = pickMesh(event); return mesh?.userData.environment ? null : mesh; };
    function pickHit(event) {
        if (!rootGroup) return null;
        const rect = canvasEl.getBoundingClientRect();
        const ndc = new THREE.Vector2(
            ((event.clientX - rect.left) / rect.width) * 2 - 1,
            -((event.clientY - rect.top) / rect.height) * 2 + 1,
        );
        raycaster.setFromCamera(ndc, camera);
        // with an active section check all hits – the first one may be clipped away
        raycaster.firstHitOnly = !slicer.enabled;
        return raycaster.intersectObjects([rootGroup, ...extraModels.map(x => x.root)], true).find(h => isShown(h.object) && !slicer.clips(h.point)) ?? null;
    }
    // --- Double click: centre the camera on an object and zoom in ---
    let flight = null;
    /**
     * Camera that frames an object (multi-selection: its members) from the current view direction at a vertical view
     * angle (degrees, default the camera's): { position, target, dist } – null without visible meshes
     */

    // --- View cube (view-cube.js): click = fly to the view, drag = orbit like the mouse in the viewport ---
    // view cube (feature 'view-cube'); the view keys T/F/B/D/L/R work without it
    // what the view cube asks for (also from a remote UI)
    const cubeCommands = {
        onSelect: dir => flyToDirection(new THREE.Vector3(...dir)),
        onOrbitStart: () => { cancelFlight(); controls.dispatchEvent({ type: 'start' }); },
        onOrbit: (dx, dy) => orbitCamera(dx, dy),
        onOrbitEnd: () => controls.dispatchEvent({ type: 'end' }),
    };
    const viewCube = uiModules.viewCubeModule && new uiModules.viewCubeModule.ViewCube(dom.getElementById('view-cube'), cubeCommands);

    canvasEl.addEventListener('dblclick', e => {
        if (splatMesh) {
            const hit = pickHit(e);
            if (hit?.object.isSplat) { flyToPoint(hit.point); return; }
            if (!hit) return;
        }
        const mesh = pickMesh(e);
        const entry = mesh && sceneGraph.entryForObject(mesh);
        if (!entry) return;
        if (selecting) sceneGraph.select(entry);
        frameObject(entry.object);
    }, { signal: life.signal });

    let pointerDown = null;
    canvasEl.addEventListener('pointerdown', e => {
        pointerDown = transformer?.busy || skeletonView.busy ? null : { x: e.clientX, y: e.clientY };   // a click on the gizmo is not a selection
    }, { signal: life.signal });
    canvasEl.addEventListener('pointerup', e => {
        if (!pointerDown || e.button !== 0) return;
        const moved = Math.hypot(e.clientX - pointerDown.x, e.clientY - pointerDown.y);
        pointerDown = null;
        if (moved > 4) return;   // camera was rotated, not a click
        if (lightPick) {
            const hit = pickHit(e);
            const light = hit && environmentLightFor(hit, e.shiftKey);
            if (light) endLightPick(light);   // clicked beside: keep waiting
            return;
        }
        if (focusPick) {
            const hit = pickHit(e);
            if (!hit) return;   // clicked beside: keep waiting
            endFocusPick();
            if (dof.autoFocus) dof.autoFocus = false;
            setFocus(dof.depthOf(hit.point), { label: t('viewer.undo.focusByClick') });
            showProperties();
            return;
        }
        // skeleton shown: a joint near the pointer is selected before anything behind it
        if (skeletonView.visible) {
            const joint = skeletonView.pick(e.clientX, e.clientY);
            if (joint >= 0) { selectBone(joint); return; }
            if (skeletonView.selected >= 0) selectBone(-1);
        }
        if (!selecting) return;   // a viewer without editing parts: clicks select nothing
        const mesh = pickSelectable(e);
        const entry = mesh ? sceneGraph.entryForObject(mesh) : null;
        if (e.shiftKey) { if (entry) sceneGraph.toggleSelect(entry); }   // multi-selection
        else sceneGraph.select(entry);
    }, { signal: life.signal });

    // Current model: { name, type: 'step', url|file, content? } or { name, type: 'mesh', main, files, baseUrl? }
    let model = null;
    // The splats: the frame without them into an HDR target, the splats composited per pixel in display space (like the
    // reference implementation – blending linear light looked paler) and, with models, turned back through the inverse
    // tone curve – the scan keeps its trained colours, the models their curve (splat-composite.js). Not with the fisheye
    // (its cube faces take the camera's layers – the splats are drawn in the frame there, linear blending, tone-mapped
    // with models) and not in the wireframe view.
    const SPLAT_LAYER = 29;
    // three.js takes a ClippingGroup's planes only when the group itself is on the camera's layers – the splat pass draws
    // with the splat layer alone, the splats inside were drawn uncut (section plane without effect on splats)
    slicer.group.layers.enable(SPLAT_LAYER);
    const _aoSphere = new THREE.Sphere();
    const splatComposite = new SplatComposite(renderer);
    // raster fisheye: the same per cube face (fixed size = the face's) – the splats were drawn in the faces, blended in
    // linear light and tone-mapped
    const fisheyeSplats = new SplatComposite(renderer, { size: 256 });
    lens.volume.attachSplats({ transmittance: world => shaftOpacity.transmittance(world), depth: splatComposite.splats.textures[1] });
    let rootGroup = null;
    let currentMeshes = [];       // meshes in import order (for re-tessellation)
    let currentNodeGroups = [];   // groups per import node

    // --- GUI ---
    // Setup menu (gear in the bar, setSetupOpen): path tracing + tessellation
    const setupMenu = dom.getElementById('setup-menu');
    // feature 'setup' – without it null (no settings window; the settings keep their defaults)
    const setup = uiModules.setupModules && new uiModules.setupModules.SetupMenu(setupMenu, t('setup.title'), { onClose: () => setSetupOpen(false) });   // sections left, options right
    if (setup) setup.onChange = smoothChange;
    const settings = {
        meshQuality: 'medium',
        partQuality: {},   // quality per part (STEP node index -> level), also applies to child nodes
    };

    // --- Quality per part (STEP only) ---
    // A solid is tessellated with the finest level of all parts it occurs in
    // (identical parts share one geometry). If only the level of single parts changes,
    // only their solids are re-tessellated and the geometries swapped (retessellateParts).
    let currentPlan = null;        // STEP structure (nodes, solids, instances) of the loaded model
    // what is shown is tessellated with: the model's level, the levels of single parts, the level of each solid
    const tessellated = { quality: null, parts: {}, solids: [] };

    // own or inherited level of a node (null = global quality)
    function nodeQuality(nodes, i) {
        for (let n = i; n >= 0; n = nodes[n]?.parent ?? -1) {
            if (settings.partQuality[n]) return settings.partQuality[n];
        }
        return null;
    }

    const displayName = name => (name || '').replace(/\.[^.]+$/, '');
    // RAM the browser reports (rounded; ?deviceMemory=… for tests)
    function deviceMemoryText() {
        const reported = Number(new URLSearchParams(location.search).get('deviceMemory')) || navigator.deviceMemory;
        return reported ? t('memory.deviceGb', { gb: deviceMemoryGB().toLocaleString(getLocale()) }) : t('memory.deviceUnknown');
    }
    // Mesh models (glTF/.fbx/STL/PLY) cannot be tessellated coarser: above the device's limit ask before the
    // memory-heavy part (BVHs, GPU upload) – the triangle count is known then
    // Language (Settings → About): stored for the next visit (i18n.js setLanguage – the fixed texts switch at once). Most of the
    // interface is built with its texts at the start – it changes completely only on a reload: at once when nothing is
    // loaded, otherwise asked (a reload drops the scene). ?lang= in the address would win over the stored choice: removed.
    async function switchLanguage(code) {
        if (code === getLanguage() || !await setLanguage(code)) return;
        const reload = () => {
            // the other parameters as they were (URLSearchParams would turn ?debug into ?debug=)
            const search = location.search.slice(1).split('&').filter(p => p && !/^lang(=|$)/.test(p)).join('&');
            location.replace(location.pathname + (search ? `?${search}` : '') + location.hash);
        };
        if (!rootGroup && !extraModels.length && !splatMesh) { reload(); return; }
        const now = await choiceDialog({
            icon: 'info', title: t('about.languageReload.title'), message: t('about.languageReload.message'),
            buttons: [
                { label: t('about.languageReload.later'), value: false, kind: 'secondary', cancel: true },
                { label: t('about.languageReload.now'), value: true, kind: 'primary' },
            ],
        });
        if (now) reload();
    }

    /** Set the level of a part ('' = as parent) and re-tessellate only the affected solids */
    function setPartQuality(node, quality, { record = true } = {}) {
        const before = settings.partQuality[node] || '';
        if (before === (quality || '')) return;
        const apply = q => {
            if (q) settings.partQuality[node] = q; else delete settings.partQuality[node];
            runLoad('parts');
            showProperties();
        };
        apply(quality);
        if (record) history.record({ label: t('viewer.undo.partQuality'), undo: () => apply(before), redo: () => apply(quality) });
    }

    // --- Light shafts (lens effect): centre = brightest point of the HDRI, projected into the image ---
    // Brightest direction per environment texture (8×8 blocks of the equirect data, cached): the sun or the
    // brightest window/softbox. World direction = environmentRotation · texture direction (three.js looks up
    // rotationᵀ · direction). With the dome background ("flatten ground") the HDRI is shown shifted in latitude –
    // the visible sun is where hdriShift() maps it from.
    const shaftDirections = new WeakMap();
    function brightestDirection(tex) {
        if (shaftDirections.has(tex)) return shaftDirections.get(tex);
        let dir = null;
        const img = tex?.image;
        if (img?.data && img.width && img.height) {
            const { data, width: w, height: h } = img, ch = Math.round(data.length / (w * h));
            const value = data instanceof Uint16Array ? i => THREE.DataUtils.fromHalfFloat(data[i]) : i => data[i];
            const B = Math.max(2, Math.round(w / 256));
            let best = -1, bx = 0, by = 0;
            for (let y0 = 0; y0 < h; y0 += B) {
                for (let x0 = 0; x0 < w; x0 += B) {
                    let sum = 0;
                    for (let y = y0; y < Math.min(y0 + B, h); y += 2) for (let x = x0; x < Math.min(x0 + B, w); x += 2) {
                        const i = (y * w + x) * ch;
                        sum += 0.2126 * value(i) + 0.7152 * value(i + 1) + 0.0722 * value(i + 2);
                    }
                    if (sum > best) { best = sum; bx = x0 + B / 2; by = y0 + B / 2; }
                }
            }
            // equirect (three.js equirectUV): u = atan2(z, x) / 2π + 0.5, v = asin(y) / π + 0.5, row 0 = v 0
            const a = (bx / w - 0.5) * 2 * Math.PI, lat = (by / h - 0.5) * Math.PI;
            dir = new THREE.Vector3(Math.cos(lat) * Math.cos(a), Math.sin(lat), Math.cos(lat) * Math.sin(a));
            // colour of the light (lens flare tint): mean of the brightest block, normalised to luminance 1
            const color = new THREE.Color(0, 0, 0);
            for (let y = by - B / 2; y < Math.min(by + B / 2, h); y++) for (let x = bx - B / 2; x < Math.min(bx + B / 2, w); x++) {
                const i = (y * w + x) * ch;
                color.r += value(i); color.g += value(i + 1); color.b += value(i + 2);
            }
            const luma = 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;
            dir.color = luma > 0 ? color.multiplyScalar(1 / luma) : color.setRGB(1, 1, 1);
            dir.color.setRGB(Math.min(dir.color.r, 2), Math.min(dir.color.g, 2), Math.min(dir.color.b, 2));
        }
        shaftDirections.set(tex, dir);
        return dir;
    }
    // light of the grid volumes' raster preview: ambient from the environment and the ambient light; key light = the first
    // shown directional light, otherwise the environment's brightest direction
    const _gvLight = { ambient: new THREE.Color(), dir: new THREE.Vector3(0, 1, 0), color: new THREE.Color(), camera: null };
    const envMeans = new WeakMap();
    // mean radiance of an environment texture (every 4th texel of every 4th row, rows weighted by their solid angle)
    function environmentMean(tex) {
        if (envMeans.has(tex)) return envMeans.get(tex);
        const img = tex?.image, mean = new THREE.Color(0.5, 0.5, 0.5);
        if (img?.data && img.width && img.height) {
            const { data, width: w, height: h } = img, ch = Math.round(data.length / (w * h));
            const value = data instanceof Uint16Array ? i => THREE.DataUtils.fromHalfFloat(data[i]) : i => data[i];
            let r = 0, g = 0, b = 0, wsum = 0;
            for (let y = 0; y < h; y += 4) {
                const wy = Math.cos(((y + 0.5) / h - 0.5) * Math.PI);
                for (let x = 0; x < w; x += 4) { const i = (y * w + x) * ch; r += value(i) * wy; g += value(i + 1) * wy; b += value(i + 2) * wy; wsum += wy; }
            }
            if (wsum > 0) mean.setRGB(r / wsum, g / wsum, b / wsum);
        }
        envMeans.set(tex, mean);
        return mean;
    }
    function gridVolumeLight() {
        const env = environment.on ? environment.intensity * environment.lightBoost : 0;
        _gvLight.camera = camera;
        const mean = environment.on ? environmentMean(environment.texture) : null;
        if (mean) _gvLight.ambient.copy(mean).multiplyScalar(env); else _gvLight.ambient.setScalar(0);
        if (ambientLight.visible) _gvLight.ambient.r += ambientLight.intensity / Math.PI, _gvLight.ambient.g += ambientLight.intensity / Math.PI, _gvLight.ambient.b += ambientLight.intensity / Math.PI;
        const key = lightsGroup.children.find(l => l.isDirectionalLight && l.visible);
        if (key) {
            _gvLight.dir.copy(key.position).sub(key.target.position).normalize();
            _gvLight.color.copy(key.color).multiplyScalar(key.intensity);
        } else {
            // the environment's brightest direction, carrying about half of its irradiance (π × mean radiance)
            const d = environment.on ? brightestDirection(environment.texture) : null;
            if (d && mean) { _gvLight.dir.copy(d).applyEuler(scene.environmentRotation); _gvLight.color.copy(d.color).multiplyScalar(0.5 * Math.PI * env * (0.2126 * mean.r + 0.7152 * mean.g + 0.0722 * mean.b)); }
            else _gvLight.color.setScalar(0);
        }
        return _gvLight;
    }
    // Lens flare visibility: rays from the camera towards the light in a small cone (~1°, the sun's disc plus a
    // little soft edge) against the shown model (BVH) – share that gets through. World space, so independent of
    // fisheye/DOF and of what the image shows there (bright reflections on a covering object no longer count).
    const sunRaycaster = new THREE.Raycaster();
    sunRaycaster.layers.enable(BATCH_LAYER);
    const SUN_TAPS = [[0, 0]];
    for (let k = 0; k < 6; k++) SUN_TAPS.push([0.5 * Math.cos(k * Math.PI / 3), 0.5 * Math.sin(k * Math.PI / 3)]);
    for (let k = 0; k < 6; k++) SUN_TAPS.push([Math.cos((k + 0.5) * Math.PI / 3), Math.sin((k + 0.5) * Math.PI / 3)]);
    const _sunU = new THREE.Vector3(), _sunV = new THREE.Vector3(), _sunOrigin = new THREE.Vector3();
    function sunVisibility(dir) {
        if (!rootGroup) return 1;
        const roots = [rootGroup, ...extraModels.map(x => x.root)];
        _sunU.set(Math.abs(dir.y) < 0.9 ? 0 : 1, Math.abs(dir.y) < 0.9 ? 1 : 0, 0).cross(dir).normalize();
        _sunV.crossVectors(dir, _sunU);
        camera.getWorldPosition(_sunOrigin);
        const cone = 0.018;   // radians
        sunRaycaster.firstHitOnly = !slicer.enabled;
        let open = 0;
        for (const [a, b] of SUN_TAPS) {
            sunRaycaster.ray.origin.copy(_sunOrigin);
            sunRaycaster.ray.direction.copy(dir).addScaledVector(_sunU, a * cone).addScaledVector(_sunV, b * cone).normalize();
            const hit = sunRaycaster.intersectObjects(roots, true).find(h => isShown(h.object) && !slicer.clips(h.point));
            if (!hit) open++;
        }
        return open / SUN_TAPS.length;
    }
    const _shaftDir = new THREE.Vector3(), _shaftPoint = new THREE.Vector3(), _shaftForward = new THREE.Vector3(), _shaftMatrix = new THREE.Matrix4(), _shaftNdc = new THREE.Vector2();
    const _shaftLight = new THREE.Vector3(), _shaftColor = new THREE.Color();
    const shaftBounds = new THREE.Sphere(new THREE.Vector3(), 0);   // whole scene (updateSceneExtent)
    // volumetric light shafts (volume-shafts.js): scene, camera and what stays out of the depth passes
    lens.sceneContext = () => ({
        scene, camera, bounds: rootGroup ? shaftBounds : null, modelSize: environment.modelSize,
        hide: splatMesh ? [splatMesh] : [], ground: ground.enabled ? ground.mesh : null, clouds: clouds.stub ? null : clouds,
    });
    function updateShaftSource() {
        const dir = environment.on ? brightestDirection(environment.texture) : null;
        lens.volume.setLight(null);
        if (!dir) { lens.setShaftSource(0.5, 0.5, 0); return; }
        _shaftDir.copy(dir);
        // shown shifted on the dome: latitude back through the remap (texture latitude → visible latitude)
        if (environment.background && environment.dome && environment.domeShift) {
            const half = Math.PI / 2, shift = -Math.min(Math.max(environment.domeShift, -0.95), 0.95) * half;
            const lat = Math.asin(THREE.MathUtils.clamp(_shaftDir.y, -1, 1));
            const vis = lat >= shift ? (lat - shift) * half / (half - shift) : (lat - shift) * half / (half + shift);
            const hz = Math.hypot(_shaftDir.x, _shaftDir.z) || 1;
            _shaftDir.set(_shaftDir.x / hz * Math.cos(vis), Math.sin(vis), _shaftDir.z / hz * Math.cos(vis));
        }
        _shaftDir.applyMatrix4(_shaftMatrix.makeRotationFromEuler(scene.environmentRotation)).normalize();
        // volumetric shafts: the real light direction (without the visible background's latitude shift)
        if (lens.shafts.enabled) {
            _shaftLight.copy(dir).applyMatrix4(_shaftMatrix).normalize();
            lens.volume.setLight(_shaftLight, _shaftColor.copy(dir.color).multiplyScalar(environment.intensity));
        }
        if (lens.flare.enabled) lens.setFlareSource(sunVisibility(_shaftDir), dir.color);
        // fisheye: project with its mapping (the light may lie far to the side or even behind)
        if (fisheyeEnabled()) {
            const local = _shaftForward.copy(_shaftDir).transformDirection(_shaftMatrix.copy(camera.matrixWorld).invert());
            const ndc = fisheyeProject(local, _shaftNdc);
            if (!ndc) { lens.setShaftSource(0.5, 0.5, 0); return; }
            lens.setShaftSource(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5, 1);
            return;
        }
        // fades out when the light is beside/behind the camera
        camera.getWorldDirection(_shaftForward);
        const facing = _shaftDir.dot(_shaftForward);
        _shaftPoint.copy(camera.position).addScaledVector(_shaftDir, camera.far * 0.5).project(camera);
        const fade = facing <= 0 ? 0 : THREE.MathUtils.smoothstep(facing, 0, 0.3);
        lens.setShaftSource(_shaftPoint.x * 0.5 + 0.5, 0.5 - _shaftPoint.y * 0.5, fade);   // uv of the quad: origin top left
    }

    // wireframe view: the edges over the clay drawn just before (same target, its depth kept)
    function drawWireframe(cam) {
        const autoClear = renderer.autoClear, background = scene.background, backgroundNode = scene.backgroundNode;
        // things that keep their own material (allowOverride = false) would be drawn a second time
        const hidden = [ground.mesh, splatMesh].filter(o => o?.visible);
        hidden.forEach(o => { o.visible = false; });
        renderer.autoClear = false;
        scene.background = null;
        scene.backgroundNode = null;
        scene.overrideMaterial = wireMaterial;
        try {
            renderer.render(scene, cam);
        } finally {
            hidden.forEach(o => { o.visible = true; });
            scene.overrideMaterial = wireFillMaterial;
            scene.background = background;
            scene.backgroundNode = backgroundNode;
            renderer.autoClear = autoClear;
        }
    }

    // --- View mode: Basic (plain colours) / Default (raster with materials) / HQ (path tracing) ---
    // Basic draws every model material as a plain twin (basic-view.js), UV and wire override the display
    // (scene.overrideMaterial); ground etc. have allowOverride = false. Clay = the grey under the wireframe.
    const clayMaterial = new THREE.MeshStandardNodeMaterial({ color: 0x8a8a8a, roughness: 0.55, metalness: 0, side: THREE.DoubleSide });
    clayMaterial.maskNode = FADE_MASK;   // fade-in on import also in the analysis views
    // analysis variants of Basic (view-mode.js): UV – the test pattern (uv-checker.js) through each mesh's uv, lit like the
    // clay; wire – the clay pushed back a little (polygon offset) and a second pass of its edges on top with the depth of
    // the first (only visible edges – a plain wireframe override showed the whole model see-through)
    const uvMaterial = new THREE.MeshStandardNodeMaterial({ map: uvCheckerTexture(), roughness: 0.6, metalness: 0, side: THREE.DoubleSide });
    uvMaterial.maskNode = FADE_MASK;
    const wireFillMaterial = clayMaterial.clone();
    wireFillMaterial.maskNode = FADE_MASK;
    wireFillMaterial.polygonOffset = true;
    wireFillMaterial.polygonOffsetFactor = 1;
    wireFillMaterial.polygonOffsetUnits = 1;
    const wireMaterial = new THREE.MeshBasicNodeMaterial({ color: 0x1c1c1c, wireframe: true, transparent: true, opacity: 0.85, depthWrite: false });
    wireMaterial.maskNode = FADE_MASK;
    const ANALYSIS_MATERIALS = { basic: null, uv: uvMaterial, wire: wireFillMaterial };   // Basic: no override (basic-view.js)
    const isAnalysis = mode => mode in ANALYSIS_MATERIALS;
    ground.material.allowOverride = false;
    // start view: <rindr-player mode> – otherwise config.js (PATHTRACING.enabled → HQ, else Default)
    let viewMode = ['default', 'hq'].includes(options.mode) ? options.mode : (pathTracing.enabled ? 'hq' : 'default');
    // bottom toolbar (view-mode.js): with any of its tools – each tool only with its feature, the mode picker with 'view-modes'
    const viewModeBar = uiModules.toolbarModule && new uiModules.toolbarModule.ViewModeBar(dom.getElementById('view-mode'), mode => setViewMode(mode));
    // engine → UI (continued, see toUi above)
    Object.assign(toUi, {
        /** the view mode shown (toolbar; options.unavailable: HQ greyed out without WebGPU) */
        mode: (m, modeOptions) => viewModeBar?.set(m, modeOptions),
        /** settings changed from elsewhere (scene loaded, HQ on/off, import): the settings window reads them again */
        settings: () => setup?.refresh(),
        /** the camera of a frame: its view matrix (world → view, 16 numbers column-major) – the view cube turns with it */
        view: viewMatrix => viewCube?.update(viewMatrix),
    });
    if (viewModeBar && !has('view-modes')) viewModeBar?.setHidden({ modes: true });
    // a tool the player does not have: a setter that does nothing, with a detached button (its icon/visibility calls go nowhere)
    const addTool = (on, opts) => (viewModeBar && on ? viewModeBar.addTool(opts) : Object.assign(() => {}, { button: document.createElement('button') }));

    // --- AI rendering (ki-render.js → Gemini directly from the browser, ki-gemini.js) ---
    let captureRequest = null;   // render loop delivers the next frame as a data: URL
    const captureFrame = () => new Promise(resolve => { captureRequest = resolve; loadRender.force = true; });
    // image export: the render loop delivers the next frame as a canvas (without gizmo, highlight, focus line)
    let exportRequest = null;
    const exportFrame = () => new Promise(resolve => { exportRequest = resolve; loadRender.force = true; });
    function grabCanvas() {
        const src = canvasEl, c = document.createElement('canvas');
        c.width = src.width; c.height = src.height;
        c.getContext('2d').drawImage(src, 0, 0);
        return c;
    }
    const nextFrame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));

    // The picture's size (export-size.js – presets, own sizes; a number = × the view's pixels for older callers): the
    // canvas' drawing buffer is set to exactly that many pixels (CSS size stays; the screen shows the picture scaled down,
    // letterboxed in the view – object-fit), raster and path tracer render at that size (the path tracer restarts by itself on
    // the size change), restored afterwards. Another aspect than the view's: the frame fitted into the view (the render
    // window's overlay) – the camera takes the picture's aspect, a wider picture crops it (zoom), the film width keeps the
    // focal length (depth of field as on screen); the render clients get the same (frame in the job). The canvas counts as
    // the frame's CSS size at a pixel ratio of picture / frame: effects in CSS pixels keep their screen look
    // (lens.setPixelScale: glare/flare/god-ray targets relative to the screen version). Limit: maxExportSize (GPU texture
    // limit, at most EXPORT_LIMIT px for memory).
    const maxExportSize = () => Math.min(maxTextureSize(), EXPORT_LIMIT);
    // the output aspect a file gave its cameras (MAX render size, glTF/.fbx camera aspect – addImportedViews): the active
    // camera's, else the first file camera's
    const fileAspect = () => (!activeView.free && activeView.aspect) || cameraViews.find(v => v.aspect)?.aspect || null;
    /** the picture's pixels for a size spec – measured on the view (call after releaseExportScale) */
    // Render window (teapot): always path traced – switches to HQ; samples = the window's choice for this image
    // (0 = as in the settings), restored afterwards
    // A render job of the render window (local): progress in the status bottom left with ✕ (the window is closed); cancelled
    // → back to the view mode it started from (user: "from grey into HQ, cancelled – one expects grey again"); done → the HQ
    // image stays to look at (the file is saved), the ✕ of the path tracing status leads back
    let renderJob = null;
    // Transparent PNG: the two matte passes (black, grey background) leave the path tracer without the view's background – the
    // view's finished HQ image is kept beforehand and put back afterwards (user: "two passes for the PNG and then once more for
    // the viewport makes no sense"); started from another mode there is no HQ image to show: back to that mode instead.
    function exportImage(...args) { return withEngine(() => exportImageNow(...args)); }
    // Several HQ players on a page: a render's player gets the page's engine (waiting for another player's render) and keeps
    // it until its picture is there – else the waiting players took it from each other and no render ever finished
    async function withEngine(job) {
        while (!pathTracing.claim({ force: true })) await new Promise(resolve => setTimeout(resolve, 100));
        const release = pathTracing.hold();
        try { return await job(); } finally { release(); }
    }
    // Render at another size than the view's: afterwards the canvas keeps that size until the view changes (camera, view
    // mode, window, a path tracer restart) – the browser shows it scaled down. Restoring at once resized the path tracer:
    // the finished picture was gone, rendered and denoised a second time right after the file was saved (user: "the image
    // is done, the download triggered, but it denoises again").
    let exportSizing = null;     // { width, height, ratio, camera } – the view's canvas and camera while a picture's size is set
    /** the view's canvas pixels – also while a picture's size is held */
    const viewBuffer = () => (exportSizing ? { width: Math.floor(exportSizing.width * exportSizing.ratio), height: Math.floor(exportSizing.height * exportSizing.ratio) }
        : { width: canvasEl.width, height: canvasEl.height });
    /** the picture's frame for the render clients ({ zoom, gauge } of the camera – null: the view's aspect) */
    // A render started from another mode (Standard …) switches to HQ: its picture stays to look at, the next change of the view
    // (camera, a path tracer restart – material, light, window …) goes back to that mode instead of path tracing on (user:
    // "after rendering it jumps to HQ although I clicked render in Standard"); choosing a mode ends it as well
    let renderedFrom = null;
    function releaseRenderView() {
        if (renderedFrom === null) return;
        const mode = renderedFrom;
        renderedFrom = null;
        if (viewMode === 'hq') setViewMode(mode);
    }
    // light beams of the picture (light-beams.js) not finished: their kernel compiling, frames missing in the average
    const beamsBusy = () => pathTracing.beamsWanted && (!lens.beams.source || lens.beams.busy);
    // current view: Default/Basic immediately, HQ only once the image is finished (denoised); isOpen: the
    // asking window is still open (otherwise cancelled)
    const waitForImage = (onProgress, isOpen) => new Promise((resolve, reject) => {
            if (!rootGroup) return reject(new Error(t('viewer.ki.noModel')));
            if (viewMode !== 'hq') return resolve();
            const tick = () => {
                if (!isOpen()) return reject(new Error(t('viewer.ki.dialogClosed')));
                const st = pathTracing.getStatus();
                if (st.phase === 'done' && !beamsBusy()) return resolve();
                if (st.phase === 'error') return reject(new Error(st.error || t('viewer.ki.ptError')));
                if (st.phase === 'suspended') return reject(new Error(t('viewer.ki.sectionActive')));
                const phase = { bvh: 'bvh', compiling: 'bvh', rendering: 'rendering', 'denoise-loading': 'denoiseLoading', denoising: 'denoising', preview: 'moving', motion: 'moving' }[st.phase] || 'waiting';
                onProgress(t(`viewer.ki.progress.${phase}`, { samples: Math.round(st.samples), maxSamples: st.maxSamples }), st.phase === 'denoising' ? 0.9 + 0.1 * st.progress : st.progress * 0.9,
                    imageStage(st));
                setTimeout(tick, 200);
            };
            tick();
        });
    // loaded with the first click on KI (lazy)
    const kiRender = lazy(async () => { const { KiRender, describeMaterial } = await import('./ki-render.js'); return new KiRender({
        layer: host, signal: life.signal,
        getTitle: () => model?.name.replace(/\.[^.]+$/, '') || '',
        waitForImage: onProgress => waitForImage(onProgress, () => !!kiRender.now?.isOpen),
        capture: captureFrame,
        // materials of the visible parts with their part names, most frequent first
        getMaterials: () => {
            const byId = new Map();
            const shown = o => { for (; o; o = o.parent) if (!o.visible) return false; return true; };
            rootGroup?.traverse(o => {
                if (!o.isMesh || !shown(o)) return;
                const entry = materialManager.get(o.material?.userData?.materialId);
                if (!entry) return;
                let m = byId.get(entry.def.id);
                if (!m) {
                    const p = entry.def.params || {};
                    byId.set(entry.def.id, m = {
                        name: entry.def.name, color: (p.color || '#808080').toUpperCase(), description: describeMaterial(p),
                        cad: entry.def.source === 'step', partSet: new Set(), meshes: 0,
                    });
                }
                m.meshes++;
                const part = o.parent?.name || o.name;
                if (part) m.partSet.add(part.split(/[\\/]/).pop());
            });
            return [...byId.values()].sort((a, b) => b.meshes - a.meshes).map(({ partSet, meshes, ...m }) => ({
                ...m, parts: [...partSet].slice(0, 6), partCount: partSet.size,
            }));
        },
        openSettings: () => { setup?.show('ki'); setSetupOpen(true); },
        getEnvironment: () => {
            const env = captureState(sceneStateContext).environment;
            const light = env.hdri ? t('viewer.ki.environment.lightHdri', { name: environment.customName(env.hdri) ?? env.hdri.replace(/\.[^.]+$/, '') }) : t('viewer.ki.environment.lightStudio');
            const background = t(env.background ? 'viewer.ki.environment.backgroundHdri' : 'viewer.ki.environment.backgroundStudio');
            return t(env.ground ? 'viewer.ki.environment.sentenceGround' : 'viewer.ki.environment.sentence', { light, background });
        },
    }); });
    if (viewModeBar && has('ki')) viewModeBar.addAction({
        label: t('toolbar.ki'), title: t('toolbar.kiTitle'),
        // sparkle icon (large + small star), stroke style like the tool icons
        icon: icon('ai', 'size-4'),
        onClick: () => kiRender.get().then(k => k.start()),
    });

    // Hide/show the UI (key U) and fullscreen – buttons on the right of the view-mode bar.
    // Elements with data-ui="left|right|down" slide out (CSS in index.astro); loading progress stays.
    const ICON_UI = icon('panels', 'size-4');
    const ICON_FULL = icon('fullscreen', 'size-4');
    const ICON_FULL_EXIT = icon('fullscreen-exit', 'size-4');
    let uiHidden = false;
    // Save/load scene (own group before UI/fullscreen) – file input independent of the GUI,
    // so that "load" also works without a model
    // render (teapot, solid: knob, domed lid, round pot, spout up to the left, loop handle right – own drawing, simple
    // flat icon style; the first version with a long low spout looked like a magic lamp, user)
    const ICON_TEAPOT = icon('teapot', 'size-4');
    const ICON_SAVE = icon('save', 'size-4');
    const ICON_OPEN = icon('open', 'size-4');
    const sceneFileInput = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json,.bcfzip,.bcf', hidden: true });
    sceneFileInput.onchange = async () => {
        const file = sceneFileInput.files[0];
        sceneFileInput.value = '';
        if (file && BCF_EXTENSIONS.includes(extOf(file.name))) { openBcfFile(file); return; }   // BIM: issues + scene
        const state = file && await openJsonFile(file);
        if (state) { closeBcf(); openSceneFile(state); }
    };
    host.append(sceneFileInput);
    // export dialog: loaded with its first opening (lazy)
    // the render manager (notes/distributed.md "Render manager"): it brokers the render nodes in its network – this viewer
    // is the master of the job (buckets, the picture, the denoiser, every node's status in the view); the free nodes are
    // paired for the job (attach) and released after it (detach) for other viewers (the render window – image-export.js
    // ctx.manager)
    const managerApi = pathTracing.supported && {
        address: () => managerAddress(),
        // the manager's free nodes paired with this viewer for one render – the handle for render/detach;
        // onStatus({ state: 'pairing', count }); a cancel (signal) ends it at once (pairings still on their way close
        // themselves when they come)
        attach: async (onStatus, signal) => {
            await ensureRenderMaster();
            const { connectManager } = await import('./distributed/manager-client.js');
            const handle = { session: null, links: [], peers: new Set(), detached: false, rendering: false, poll: null };
            // the queue: a node become free while this picture renders, offered by the manager – it joins the picture
            const session = handle.session = await connectManager(managerAddress(), {
                signal,
                onMessage: m => { if (m.type === 'node' && handle.rendering && !handle.detached) pairNode(m.node); },
            });
            const aborted = new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
            const free = session.nodes.filter(n => !n.busy);
            onStatus?.({ state: 'pairing', count: free.length });
            const pairings = free.map(node => pairNode(node));
            async function pairNode(node) {
                let offer = null;
                try {
                    offer = await dist.createOffer();
                    const answer = await session.pair(node.id, offer.code);
                    const channel = await offer.accept(answer);
                    if (handle.detached) { offer.close(); return; }   // (cancelled meanwhile)
                    const transport = dist.channelTransport(channel);
                    distHub.add(transport);
                    // which client this link brings (its hello) – the job waits for them
                    const hubMessage = transport.onmessage;
                    transport.onmessage = msg => { if (msg?.from) handle.peers.add(msg.from); hubMessage?.(msg); };
                    handle.links.push({ transport, offer });
                } catch (err) {
                    offer?.close();
                    if (!handle.detached) console.warn(`[Manager] ${node.name}: ${err?.message || err}`);
                }
            }
            await Promise.race([Promise.all(pairings), aborted]);
            // the paired nodes greet the master (their heartbeat) – the job waits for them a moment
            for (let i = 0; i < 40 && handle.peers.size < handle.links.length && !signal?.aborted; i++) await new Promise(r => setTimeout(r, 200));
            if (signal?.aborted) { managerApi.detach(handle); throw new DOMException('Cancelled', 'AbortError'); }
            handle.nodes = handle.peers.size;
            return handle;
        },
        // the picture rendered distributed (this computer along as asked, alone without a node to work for it) – as the
        // render window's "distributed"
        // (size: { width, height } – older callers: scale, × the view's pixels)
        render: async (handle, { size, scale, samples, format, transparent, local }) => {
            size ??= scale ?? 1;
            const master = renderMaster;
            const usable = master.list().some(c => c.online && !c.busyOther && !c.error);
            master.renderLocal = local || !usable;
            // the job's progress for the manager's overview; more nodes welcome while it renders (the manager's queue)
            handle.rendering = true;
            handle.session.send({ type: 'wait' });
            handle.poll = setInterval(() => { const j = master.job; if (j?.total) handle.session.send({ type: 'progress', done: j.done, total: j.total }); }, 1000);
            try {
                if (format === 'exr' || format === 'psd' || (format === 'png' && transparent && pathTracing.lightPassesSupported)) {
                    if (!pathTracing.lightPassesSupported) throw new Error(t('imageExport.passesUnsupported'));
                    return await renderLightPasses(size, samples, true, format);
                }
                const out = await renderDistributedImage(size, samples, format === 'png' && transparent);
                if (out instanceof Blob) return out;
                return await new Promise((resolve, reject) => out.toBlob(b => (b ? resolve(b) : reject(new Error('encode'))),
                    format === 'jpg' ? 'image/jpeg' : 'image/png', IMAGE_EXPORT.jpegQuality));
            } finally {
                handle.rendering = false;
                master.renderLocal = distSettings.renderLocal;   // (the setting – also when it was changed meanwhile)
                clearInterval(handle.poll);
                handle.session.send({ type: 'progress', done: -1 });
            }
        },
        // the scene's animation for an animation job: clips, the current one, its length and the time shown (null: none)
        animation: () => {
            const first = clipAnims()[0]?.anim;
            return first ? { clips: first.clips.map(c => c.name), clip: first.clipIndex, duration: Math.max(...clipAnims().map(a => a.anim.duration)), time: first.time } : null;
        },
        // an animation job to the manager: frames from..to at fps, rendered as whole pictures on its nodes; resolves with
        // the zip (null: detached – the job goes on at the manager)
        // (size: { width, height } – older callers: scale, × the view's pixels)
        submitAnimation: async ({ from, to, fps, size, scale, samples, format, transparent }, onStatus, signal, detach) => {
            const { submitAnimation } = await import('./distributed/manager-client.js');
            releaseExportScale();
            stopAnimation();
            const state = captureState(sceneStateContext);
            const files = await jobFiles(state);
            const count = Math.max(1, Math.floor((to - from) * fps + 1e-6) + 1);
            const frames = Array.from({ length: count }, (_, i) => +(from + i / fps).toFixed(6));
            const view = viewSize(), target = exportTarget(size ?? scale ?? 1);
            // (scale: for nodes of an older page, which take the width over their canvas)
            return submitAnimation(managerAddress(), { name: exportName(), state, clip: clipAnims()[0]?.anim.clipIndex ?? 0, frames,
                viewWidth: view.width, viewHeight: view.height, width: target.width, height: target.height,
                scale: target.width / Math.max(1, canvasEl.width), samples, format, transparent }, files, { onStatus, signal, detach });
        },
        // this render's nodes released (free for other viewers – the hub drops their clients), connections and session
        // closed; once per handle
        detach: handle => {
            if (!handle || handle.detached) return;
            handle.detached = true;
            clearInterval(handle.poll);
            for (const { transport, offer } of handle.links) { transport.close(); offer.close(); }
            handle.session.close();
        },
    };
    const imageExport = lazy(async () => (await import('./image-export.js')).createImageExport({
        layer: host, signal: life.signal,
        exportImage,
        getName: () => exportName(),
        getSize: () => viewBuffer(),
        maxSize: maxExportSize,
        fileAspect,
        viewElement: () => viewportEl,
        releaseHeld: () => releaseExportScale(),
        samples: () => pathTracing.maxSamples,
        onError: err => showError(err),
        // distributed rendering (notes/distributed.md): clients ready, render, manage them in the settings
        distributed: renderMaster && {
            ready: () => ({ clients: renderMaster.list().filter(c => c.online && !c.busyOther).length, local: distSettings.renderLocal }),
            render: (size, samples, transparent) => renderDistributedImage(size, samples, transparent),
            manage: () => { setSetupOpen(true); setup?.show('distributed'); },
        },
        // EXR/PSD with a layer per light pass: rendered as buckets – on this computer or distributed – then saved
        renderPasses: renderMaster && pathTracing.lightPassesSupported && ((size, samples, distributed, format) => renderLightPasses(size, samples, distributed, format)),
        // the render manager (notes/distributed.md "Render manager"): the job goes there, the picture comes back
        manager: managerApi,
    }));
    // the render manager's address: the player's attribute render-manager, the app's setting (Settings > Distributed)
    function managerAddress() {
        return (!APP_MODE && playerEl?.getAttribute('render-manager')) || (APP_MODE ? distSettings.manager : '') || '';
    }
    // render (teapot) right next to the view choice
    if (viewModeBar && has('render')) viewModeBar.addCompanion({ icon: ICON_TEAPOT, title: t('toolbar.render'), onClick: () => { if (rootGroup) imageExport.get().then(dialog => dialog.open()); else showStatus(t('status.loadModelFirst')); } });
    // save/open scene: hidden for now (config.js SCENE.saveOpen)
    if (SCENE.saveOpen) {
        addTool(has('save'), { icon: ICON_SAVE, title: t('toolbar.saveScene'), onClick: () => saveScene(), group: 'scene' });
        addTool(has('save'), { icon: ICON_OPEN, title: t('toolbar.loadScene'), onClick: () => sceneFileInput.click(), group: 'scene' });
    }
    // the scene as a GLB file (glb-export.js)
    addTool(has('export'), { icon: icon('download', 'size-4'), title: t('toolbar.exportGlb'), onClick: () => exportGlbFile(), group: 'scene' });
    // asset window (links): which files the scene uses, relink missing ones
    // asset window (assets.js): loaded with its first opening. Until then the calls that only matter for an open window do
    // nothing; state for the loading bar waits for the module (in order)
    const assetsModule = lazy(async () => (await import('./assets.js')).createAssetsWindow({ layer: host, signal: life.signal, rows: () => assetRows(), onFiles: files => relinkFiles(files),
        remote: { count: () => remoteTextureUrls().length, start: urls => loadRemoteTextures(urls), cancel: () => remoteAbort?.abort() } }));
    // the window's calls go through toUi.assets (a remote UI has its own window – the rows travel with show/render/refresh)
    const assetCall = (method, ...args) => toUi.assets(method, ...args);
    assetsWindow = {
        show: () => assetCall('show', assetRows()),
        hide: () => assetCall('hide'),
        render: () => assetCall('render', assetRows()),
        refresh: () => assetCall('refresh', assetRows()),
        setDragActive: on => assetCall('setDragActive', on),
        setRemoteBusy: state => assetCall('setRemoteBusy', state),
        setRemoteFile: (url, state) => assetCall('setRemoteFile', url, state),
        clearRemoteFiles: () => assetCall('clearRemoteFiles'),
        get isOpen() { return !!assetsModule.now?.isOpen; },
    };
    const ICON_ASSETS = icon('assets', 'size-4');
    const setAssetsTool = addTool(has('save') || has('open'), { icon: ICON_ASSETS, title: t('toolbar.assets'), onClick: () => (assetsWindow.isOpen ? assetsWindow.hide() : assetsWindow.show()), group: 'scene' });
    toolSetters.assets = (on, title, missing) => { setAssetsTool(on, title); setAssetsTool.button.classList.toggle('text-amber-300', missing > 0); };
    updateAssetsTool = () => {
        const missing = assetRows().filter(r => r.status === 'missing').length;
        toUi.tool('assets', false, missing ? t('toolbar.assetsMissing', { count: missing }) : t('toolbar.assets'), missing);
    };

    // --- BCF issues (bcf/): window right, .bcfzip open/save; viewpoints in IFC world coordinates (metres, z up) are
    // mapped through the first IFC model: web-ifc output = shift + (x, z, −y), × 1000 mm, then its root ---
    const BCF_EXTENSIONS = ['bcfzip', 'bcf'];
    let bcfModule = null, bcfPanel = null;
    const loadBcf = () => (bcfModule ??= Promise.all([import('./bcf/bcf-format.js'), import('./bcf/bcf-panel.js')]).then(([format, panel]) => {
        bcfPanel = panel.createBcfPanel({
            signal: life.signal,
            apply: (vp, topic) => applyBcfViewpoint(vp, topic),
            capture: () => captureBcfViewpoint(format.uuid),
            open: () => bcfFileInput.click(),
            save: doc => saveBcf(doc, format),
            author: () => bcfAuthor.get(),
            openSettings: () => { setup?.show('bim'); setSetupOpen(true); },
            onShow: open => { setBcfTool(open, t('toolbar.bcf')); updateBcfTool(); },
        });
        return { format, panel: bcfPanel };
    }));
    const bcfFileInput = Object.assign(document.createElement('input'), { type: 'file', accept: '.bcfzip,.bcf', hidden: true });
    bcfFileInput.onchange = () => { const f = bcfFileInput.files[0]; bcfFileInput.value = ''; if (f) openBcfFile(f); };
    host.append(bcfFileInput);
    const ICON_BCF = icon('bcf', 'size-4');
    const setBcfTool = addTool(APP_MODE, { icon: ICON_BCF, title: t('toolbar.bcf'), onClick: async () => (await loadBcf()).panel.toggle(), group: 'scene' });
    // only with BIM: an IFC model is loaded (issues can be created and saved) or a BCF file is open
    function updateBcfTool() {
        const ifc = [rootGroup, ...extraModels.map(x => x.root)].some(r => r?.userData.bim);
        const visible = ifc || !!bcfPanel?.doc;
        setBcfTool.button.hidden = !visible;
        if (!visible && bcfPanel?.isOpen) bcfPanel.hide();
    }
    updateBcfTool();
    bcfUi.update = updateBcfTool;
    // author of new issues and comments (settings → BIM, per browser)
    const bcfAuthor = {
        get: () => { try { return localStorage.getItem('rindr.bcf.author') || ''; } catch { return ''; } },
        set: v => { try { localStorage.setItem('rindr.bcf.author', v); } catch { /* storage blocked */ } window.dispatchEvent(new Event('rindr:bcf-author')); },
    };

    /**
     * Open a .bcfzip: issues into the window; RINDR's own (with scene) opens like a scene file – models found among
     * the handed-in files/on the server, missing ones in the asset window; a foreign one with IFC file names in the
     * topic headers adds those IFC models (or lists them as missing). files: dropped along (asset pool).
     * @returns {Promise<boolean>} models were taken care of (the drop handler must not load the files itself)
     */
    // The issues belong to the scene: replacing it (splats, "replace models", opening a plain scene file) closes them –
    // saving is a .scene.json again unless IFC models remain (adding a model keeps them)
    function closeBcf() {
        if (!bcfPanel) return;
        bcfPanel.clear();   // also an open window without issues
        updateBcfTool();
    }

    // Setup menu: gear left of the UI button, panel centred in the window
    const ICON_GEAR = icon('settings', 'size-4');
    let setupOpen = false;
    const setGearTool = addTool(has('setup'), { icon: ICON_GEAR, title: t('toolbar.setup'), onClick: () => setSetupOpen(!setupOpen) });
    // a free window like the HDRI editor or the asset window (user's wish: move and resize it like the others) – stays open
    // until ✕, Esc or the gear (a click beside it no longer closes it: it may stand next to the picture, e.g. while
    // distributed rendering shows its buckets)
    const setupWindow = setup && uiModules.setupModules.floatWindow(setupMenu, setup.header, { storeKey: 'rindr.setup.window', width: 560, height: 420, minWidth: 440, minHeight: 240 });
    function setSetupOpen(open) {
        if (!setup) return;
        setupOpen = open;
        setGearTool(open);
        setupMenu.hidden = !open;
        if (open) setupWindow.apply();
    }
    window.addEventListener('keydown', e => { if (e.key === 'Escape' && setupOpen && !dialogOpen() && ownsEvent(e)) { e.stopPropagation(); setSetupOpen(false); } }, { capture: true, signal: life.signal });
    const setUiTool = addTool(panels, { icon: ICON_UI, title: t('toolbar.hideUi'), onClick: () => toggleUi() });
    function toggleUi(hidden = !uiHidden) {
        uiHidden = hidden;
        if (hidden) setSetupOpen(false);
        uiRoot.classList.toggle('ui-hidden', hidden);
        setUiTool(hidden, t(hidden ? 'toolbar.showUi' : 'toolbar.hideUi'));
    }
    const setFullTool = addTool(has('fullscreen'), {
        icon: ICON_FULL, title: t('toolbar.fullscreen'),
        onClick: () => (document.fullscreenElement ? document.exitFullscreen() : fullscreenEl.requestFullscreen()).catch(() => {}),
    });
    // Exploded view (key X, button in the bar, strength in the model panel). Raster preview during the
    // animation, then update the path tracing scene once (rebuilding it every frame would be too expensive).
    const exploder = new Exploder(() => [...currentNodeGroups, ...extraModels.flatMap(x => x.nodeGroups)].filter(g => g.children.some(c => c.isMesh && !c.isSplat)));
    const ICON_EXPLODE = icon('explode', 'size-4');
    const setExplodeTool = addTool(has('explode'), { icon: ICON_EXPLODE, label: t('toolbar.explodeLabel'), title: t('toolbar.explode'), onClick: () => toggleExplode(), start: true });
    // Undo/redo far left (start group created later = further left)
    const ICON_UNDO = icon('undo', 'size-4');
    const ICON_REDO = icon('redo', 'size-4');
    const setUndoTool = addTool(editing, { icon: ICON_UNDO, title: t('toolbar.undo'), onClick: () => undoRedo(false), start: true, group: 'history' });
    const setRedoTool = addTool(editing, { icon: ICON_REDO, title: t('toolbar.redo'), onClick: () => undoRedo(true), start: true, group: 'history' });
    // reset all model changes (materials, moves/rotations/scaling, visibility, explosion) – one undo step
    const ICON_RESET = icon('reset', 'size-4');
    addTool(editing, { icon: ICON_RESET, title: t('toolbar.resetModel'), onClick: () => resetModel(), start: true, group: 'history' });
    function resetModel() {
        if (!rootGroup || imports.loading) return;
        history.transaction(t('viewer.undo.resetModel'), () => {
            // materials: back to the material from the file
            const byDefault = new Map();
            for (const mesh of allModelMeshes()) {
                const id = mesh.userData.defaultMaterialId;
                if (!id || mesh.material?.userData?.materialId === id) continue;
                if (!byDefault.has(id)) byDefault.set(id, []);
                byDefault.get(id).push(mesh);
            }
            byDefault.forEach((meshes, id) => assignMaterial({ traverse: fn => meshes.forEach(fn) }, id, { quiet: true }));   // locked ones stay
            // moves/rotations/scaling of the parts (locked ones stay)
            const changed = [...currentNodeGroups, ...extraModels.flatMap(x => x.nodeGroups)].filter(g => {
                if (g.userData.locked) return false;
                const xf = g.userData.xf;
                return xf && (xf.offset.lengthSq() > 0 || xf.rotation.x || xf.rotation.y || xf.rotation.z || xf.scale.x !== 1 || xf.scale.y !== 1 || xf.scale.z !== 1);
            });
            if (changed.length) {
                const before = changed.map(g => captureTransform(g, 'node'));
                const identity = { offset: new THREE.Vector3(), rotation: new THREE.Euler(), scale: new THREE.Vector3(1, 1, 1) };
                const apply = states => { changed.forEach((g, i) => restoreTransform(g, 'node', states ? states[i] : identity)); pathTracing.updateTransforms(); transformer?.sync(); showProperties(); };
                apply(null);
                history.record({ label: t('viewer.undo.resetModel'), undo: () => apply(before), redo: () => apply(null) });
            }
            // deleted parts come back
            if (sceneGraph.deleted.size) {
                const before = [...sceneGraph.deleted];
                const apply = keys => { sceneGraph.deleted = new Set(keys); refreshSceneGraph(); pathTracing.updateTransforms(); };
                apply([]);
                history.record({ label: t('viewer.undo.resetModel'), undo: () => apply(before), redo: () => apply([]) });
            }
            // visibility (own undo record via the scene graph)
            showAll();
        });
        // explosion: back together (not part of undo, like the explode button)
        if (exploder.active) exploder.set(0);
        flashStatus(t('status.modelReset'));
    }
    // tool states for toUi.tool (a remote UI has its own bar)
    Object.assign(toolSetters, { undo: setUndoTool, redo: setRedoTool, explode: (...args) => setExplodeTool(...args) });
    const updateHistoryTools = () => {
        toUi.tool('undo', false, history.canUndo ? t('toolbar.undoStep', { label: history.undoStack.at(-1)?.label ?? '' }) : t('toolbar.nothingToUndo'), history.canUndo);
        toUi.tool('redo', false, history.canRedo ? t('toolbar.redoStep', { label: history.redoStack.at(-1)?.label ?? '' }) : t('toolbar.nothingToRedo'), history.canRedo);
    };
    history.addEventListener('change', updateHistoryTools);
    updateHistoryTools();
    function toggleExplode() {
        if (!rootGroup || imports.loading) return;
        exploder.toggle();
    }
    exploder.addEventListener('start', () => pathTracing.pauseForEdit());
    let explodeDragging = false;
    exploder.addEventListener('update', () => {
        transformer?.sync();
        loadRender.dirty = true;
        // set immediately (number field): update the path tracing scene; animation/slider do it at the end
        if (!exploder.anim && !explodeDragging) pathTracing.updateTransforms();
    });
    exploder.addEventListener('end', () => { transformer?.sync(); pathTracing.resumeAfterEdit('node'); });
    exploder.addEventListener('change', () => toUi.tool('explode', exploder.active, t(exploder.active ? 'toolbar.collapse' : 'toolbar.explode')));
    document.addEventListener('fullscreenchange', () => {
        const full = document.fullscreenElement === fullscreenEl;
        setFullTool(full, t(full ? 'toolbar.exitFullscreen' : 'toolbar.fullscreen'));
        setFullTool.button.innerHTML = full ? ICON_FULL_EXIT : ICON_FULL;
    }, { signal: life.signal });
    function showHqUnavailable() {
        showNotice({ id: 'no-hq', icon: webgpuBlocked ? 'warning' : 'info', title: t('feature.hqUnsupported.title'),
            message: t(webgpuBlocked ? 'feature.hqUnsupported.blocked' : 'feature.hqUnsupported.message'), timeout: webgpuBlocked ? 0 : 12000 });
    }
    // after a GPU reset the adapter did not come back: say so at once (the user expects HQ)
    if (webgpuBlocked && gpuRecovering) showHqUnavailable();
    let modeBeforeHq = 'default';   // the mode HQ was entered from – the ✕ of the path tracing status goes back to it
    function setViewMode(mode) {
        wake('mode');
        releaseExportScale();
        renderedFrom = null;
        // HQ without WebGPU: the dimmed button explains why; already in Default → nothing changes (no fade)
        if (mode === 'hq' && !pathTracing.supported) {
            showHqUnavailable();
            if (viewMode === 'default') return;
            mode = 'default';
        }
        smoothChange();
        // Gaussian splats in HQ: traced as a volume – baked on first use (worker, ~1 s), then the scene is handed over again;
        // the HDRI is the environment again (the scan's cube map is a raster thing, the render loop sets it per frame)
        if (mode === 'hq' && splatMesh) {
            prepareSplatVolume();
            if (environment.on) scene.environment = environment.texture;
        }
        // HQ while playing: pause first (the path tracer shows the paused frame); another mode chosen during
        // playing: no automatic return to HQ
        if (animPlaying && clipAnims().length) { hqBeforePlay = false; if (mode === 'hq') setAnimPlaying(false); }
        if (mode === 'hq' && viewMode !== 'hq') modeBeforeHq = viewMode;
        const modeChanged = viewMode !== mode;
        viewMode = mode;
        if (modeChanged) emit('mode', { mode });
        scene.overrideMaterial = ANALYSIS_MATERIALS[mode] ?? null;
        basicView.active = mode === 'basic';
        contactShadow.markDirty();   // off in Basic – stale when coming back
        // Basic without shadow maps: each one is another pass over the whole model (one draw call per mesh –
        // large assemblies: 2 × ~7500 extra draw calls per frame); the contact shadow stays.
        // Not via castShadow: switching it off disposes the light's ShadowNode, but cached render objects of the
        // shadowed variant keep it → back in Default updateBefore reads the freed map ("reading 'depthTexture'
        // of null", three r186). Instead: no shadow-map updates and shadow intensity 0 (uniform, no recompile)
        const shadows = !isAnalysis(mode);
        shadowsOn = shadows;
        for (const light of shadowLights()) {
            light.shadow.needsUpdate = shadows;
            light.shadow.intensity = shadows ? 1 : 0;
        }
        updateShadowMaps();   // autoUpdate only without the batcher
        pathTracing.setEnabled(mode === 'hq');
        if (mode === 'hq') checkPathTracingScene();
        updatePathTracingScene();
        toUi.mode(mode, { unavailable: pathTracing.supported ? [] : ['hq'] });
        toUi.settings();   // "Active" checkbox in the path tracing folder
        loadRender.force = true;
        // first Basic/Default with these batches: compiles their shader variants → "taking over scene" first
        const variant = `${mode}:${batcher.generation}`;
        if (mode !== 'hq' && batcher.batches.length && !preparedModes.has(variant)) {
            preparedModes.add(variant);
            announcePrepare();
        }
    }

    // A frame that compiles many shaders blocked the main thread (node building, large assembly: ~0.7 s) and then the GPU
    // process (synchronous pipelines, ~0.9 s) – first Basic/Default switch with these batches (a regrouping
    // compiles itself beforehand, render-batcher.js). Instead the next frame only compiles: compileAsync
    // (shader-compile.js; through the batches, into the same target as the raster view) builds object by object
    // with pauses and creates the pipelines asynchronously. Until done no frame is drawn – the canvas keeps the previous image, the status shows
    // "Taking over scene", the page stays responsive.
    const preparedModes = new Set();
    const prepare = { compile: false, live: new Set(), jobs: 0, shown: false, generation: 0 };
    const preparing = () => prepare.jobs > 0 || prepare.compile || prepare.live.size > 0;
    function announcePrepare() {
        prepare.compile = true;
        prepare.shown = true;
    }
    function compileRaster() {
        if (lens.active) lens.begin();   // the raster view draws into the lens target then (other pipelines)
        try {
            return batcher.compileAsync(scene, camera);
        } finally {
            renderer.setRenderTarget(null);
        }
    }
    // the live puppets only (goLive): their subtree with the scene's lights, raster view + AO pre-pass
    function compileLive(anims) {
        if (lens.active) lens.begin();
        try {
            const jobs = [];
            for (const anim of anims) {
                if (!anim.isLive) continue;
                const compile = () => compileAsync(renderer, anim.container, camera, scene);
                jobs.push(compile(), rasterAO.compile(scene, slicer.group, compile));
            }
            return Promise.all(jobs);
        } finally {
            renderer.setRenderTarget(null);
        }
    }

    // Path tracing scene still matching the scene? Snapshot per mesh (geometry, its position/index data version,
    // BVH) at setScene; switching to HQ compares and rebuilds on a difference – with a console note which meshes
    // changed. Materials are checked against the path tracer's material list (a missing one would make the mesh
    // use material 0 – often the ground shadow catcher, i.e. invisible); then only the materials are updated. Safety net for parts missing in HQ while Default shows them (a change that did not
    // reach the path tracer, cause not found yet).
    let ptSnapshot = null;
    function sceneMeshes() {
        const list = [];
        for (const root of [rootGroup, ...extraModels.map(x => x.root)]) root?.traverse(o => { if (o.isMesh) list.push(o); });
        return list;
    }
    const meshSignature = m => `${m.geometry.uuid}|${m.geometry.getAttribute('position')?.version}|${m.geometry.index?.version}|${!!m.geometry.boundsTree}`;
    function snapshotPathTracingScene() {
        ptSnapshot = new Map(sceneMeshes().map(m => [m, meshSignature(m)]));
    }
    function checkPathTracingScene() {
        if (!pathTracing.ready || !ptSnapshot) return;
        const meshes = sceneMeshes();
        const changed = meshes.filter(m => ptSnapshot.get(m) !== meshSignature(m));
        if (!changed.length && meshes.length === ptSnapshot.size) {
            const known = pathTracing.pathTracer?._bvhData?.materialsMap;
            const unknown = known && meshes.filter(m => !Array.isArray(m.material) && !known.has(m.material));
            if (unknown?.length) {
                console.warn('[Pathtracer] materials out of date – updating:', unknown.slice(0, 10).map(m => `${m.name}: ${m.material?.name}`));
                pathTracing.updateMaterials();
            }
            return;
        }
        console.warn('[Pathtracer] scene out of date – rebuilding:', { meshesNow: meshes.length, meshesBefore: ptSnapshot.size,
            changed: changed.slice(0, 10).map(m => `${m.name || m.uuid}: ${ptSnapshot.get(m) ?? 'new'} → ${meshSignature(m)}`) });
        pathTracing.invalidate();
    }

    // Build the path tracing scene as soon as it is enabled and a model is loaded
    // Not while a model is loading: STEP solids arrive one after another (streaming) – switching to HQ during the
    // import built the path tracer with the solids so far, later ones never got into its BVH (parts missing,
    // could not be shown again). runLoad() calls this right after each load instead.
    async function updatePathTracingScene() {
        if (!pathTracing.enabled || !rootGroup || pathTracing.ready || pathTracing.building || imports.loading) return;
        const version = sceneVersion;
        try {
            await pathTracing.setScene(scene, camera);
            snapshotPathTracingScene();
        } catch (err) {
            showError(err, { title: t('status.ptErrorTitle') });
        }
        // scene changed during the build (new model) -> again
        if (version !== sceneVersion) {
            pathTracing.invalidate();
            updatePathTracingScene();
        }
    }

    // Geometry/scene changed: the path tracing scene must be taken over again
    let sceneVersion = 0;
    function invalidatePathTracing() {
        sceneVersion++;
        pathTracing.invalidate();
    }

    // Import geometry -> BufferGeometry (geometries are shared by all instances of a solid)
    function makeGeometry(g) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
        geometry.setAttribute('normal', new THREE.BufferAttribute(g.normals, 3));
        geometry.setAttribute('uv', new THREE.BufferAttribute(g.uvs, 2));
        if (g.tangents) geometry.setAttribute('tangent', new THREE.BufferAttribute(g.tangents, 4));
        if (g.colors) geometry.setAttribute('color', new THREE.BufferAttribute(g.colors, 3));   // colours per vertex (linear rgb)
        geometry.setIndex(new THREE.BufferAttribute(g.index, 1));
        // take over the BVH built in the worker (index is already reordered accordingly)
        if (g.bvh) {
            geometry.boundsTree = MeshBVH.deserialize({ version: 1, roots: g.bvh, index: g.index, indirectBuffer: null }, geometry);
        }
        geometry.computeBoundingBox();
        geometry.computeBoundingSphere();
        return geometry;
    }

    // Fade in new parts during import (mask in material-manager.js, userData.fade 0..1)
    const FADE_MS = 400;
    const fading = new Map();   // mesh -> start time
    function updateFades(now) {
        for (const [mesh, t0] of fading) {
            const f = Math.min((now - t0) / FADE_MS, 1);
            mesh.userData.fade = f * f * (3 - 2 * f);
            if (f >= 1) { delete mesh.userData.fade; fading.delete(mesh); }
        }
    }

    // Camera follows the growing model until the user orbits/zooms
    const streamFit = { active: false };
    controls.addEventListener('start', () => { streamFit.active = false; splatSpin.active = false; });
    // Splat scenes: after loading the camera slowly circles the orbit centre (SPLATS.autoRotate) until the user
    // takes over – around an object, or panning on the spot inside a room (centre right in front of the camera)
    const splatSpin = { active: false, period: 40, last: 0 };
    function updateSplatSpin(now) {
        // not in HQ: every turn restarted the path tracer – the image never finished (a splat opened while in HQ)
        if (!splatSpin.active || flight || viewMode === 'hq') { splatSpin.last = 0; return; }
        const dt = splatSpin.last ? Math.min(now - splatSpin.last, 100) / 1000 : 0;
        splatSpin.last = now;
        if (!dt) return;
        camera.position.sub(controls.target).applyAxisAngle(THREE.Object3D.DEFAULT_UP, 2 * Math.PI * dt / splatSpin.period).add(controls.target);
    }
    // throttled rendering during import (see render loop)
    // cost: main-thread ms of the last frame; force/dirty (a frame is needed) also wake a frozen player
    const loadRender = {
        active: false, last: 0, cost: 0, _force: false, _dirty: false,
        get force() { return this._force; }, set force(v) { this._force = v; if (v) wake('force'); },
        get dirty() { return this._dirty; }, set dirty(v) { this._dirty = v; if (v) wake('dirty'); },
    };
    const IMPORT_RENDER_WAIT = 4;   // during an import: pause after a frame ≥ 4 × its main-thread cost (renderFrame)
    // during an import the batcher groups the parts so far at the latest every IMPORT_BATCH_MS (render-batcher.js maxWait) –
    // otherwise it waits for a quiet moment, which streaming never has: every part a draw call of its own until the end
    const IMPORT_BATCH_MS = 2000;
    controls.addEventListener('change', () => { if (!flight) loadRender.force = true; else loadRender.dirty = true; });
    onViewSizeChange(() => { loadRender.force = true; });
    window.addEventListener('pointermove', () => { if (loadRender.active) loadRender.dirty = true; }, { signal: life.signal });

    // --- GUI (set up once) ---
    // the path tracer's settings by name – the settings window binds to these (ui/setup-gui.js); the same names would go
    // to a remote engine
    const PT_OPTIONS = {
        bounces: [() => pathTracing.bounces, v => pathTracing.setBounces(v)],
        refractionBounces: [() => pathTracing.refractionBounces, v => pathTracing.setRefractionBounces(v)],
        renderScale: [() => pathTracing.renderScale, v => { pathTracing.renderScale = v; }],
        hidpi: [() => pathTracing.hidpi, v => { pathTracing.hidpi = v; }],
        maxSamples: [() => pathTracing.maxSamples, v => { pathTracing.maxSamples = v; }],
        'adaptive.enabled': [() => pathTracing.adaptive.enabled, v => pathTracing.setAdaptive({ enabled: v })],
        'adaptive.threshold': [() => pathTracing.adaptive.threshold, v => pathTracing.setAdaptive({ threshold: v })],
        noiseMap: [() => pathTracing.noiseMap, v => { pathTracing.noiseMap = v; }],
        filterGlossyFactor: [() => pathTracing.filterGlossyFactor, v => { pathTracing.filterGlossyFactor = v; }],
        fireflyClamp: [() => pathTracing.fireflyClamp, v => pathTracing.setFireflyClamp(v)],
        textureLod: [() => pathTracing.textureLod, v => pathTracing.setTextureLod(v)],
        'glassShadow.mode': [() => pathTracing.glassShadow.mode, v => pathTracing.setGlassShadow({ mode: v })],
        'glassShadow.fringe': [() => pathTracing.glassShadow.fringe, v => pathTracing.setGlassShadow({ fringe: v })],
        'glassShadow.range': [() => pathTracing.glassShadow.range, v => pathTracing.setGlassShadow({ range: v })],
        'glassShadow.photons': [() => pathTracing.glassShadow.photons, v => pathTracing.setGlassShadow({ photons: v })],
        'glassShadow.beams': [() => pathTracing.glassShadow.beams, v => pathTracing.setGlassShadow({ beams: v })],
        denoise: [() => pathTracing.denoiseEnabled, v => pathTracing.setDenoise(v)],
        upscale: [() => pathTracing.upscaleEnabled, v => pathTracing.setUpscale(v)],
        sharpness: [() => pathTracing.sharpness, v => { pathTracing.sharpness = v; }],
        'motion.enabled': [() => pathTracing.motion.enabled, v => { pathTracing.motion.enabled = v; }],
        'motion.renderScale': [() => pathTracing.motion.renderScale, v => { pathTracing.motion.renderScale = v; }],
        'motion.bounces': [() => pathTracing.motion.bounces, v => { pathTracing.motion.bounces = v; }],
        'motion.samples': [() => pathTracing.motion.samples, v => { pathTracing.motion.samples = v; }],
        'motion.filter': [() => pathTracing.motion.filter, v => { pathTracing.motion.filter = v; pathTracing.reset(); }],
        'motion.temporal': [() => pathTracing.motion.temporal, v => { pathTracing.motion.temporal = v; }],
        'motion.taau': [() => pathTracing.motion.taau, v => { pathTracing.motion.taau = v; }],
    };
    const renderOptions = {
        get: name => PT_OPTIONS[name][0](),
        set: (name, v) => PT_OPTIONS[name][1](v),
    };
    // ?bench: benchmark of different path tracer variants (samples/s on the real GPU)
    async function runPathTracingBenchmark() {
        if (!pathTracing.ready) { showStatus(t('viewer.benchmark.needsModel')); return; }
        controls.enabled = false;
        try {
            const { runBenchmark, showBenchmarkResult } = await import('./benchmark.js');
            showBenchmarkResult(await runBenchmark(pathTracing, { renderer, onProgress: showProgress }));
            hideProgress();
        } catch (err) {
            console.error(err);
            hideProgress();
            showStatus(t('viewer.benchmark.error', { message: err.message }));
        } finally {
            controls.enabled = true;
        }
    }
    let qualityController = null;

    // what an import asks and tells (engine/import-notices.js)
    const {
        satNotice, importLimits, showLimitError, confirmLargeModel, formatCount, importNotices, guardedLoad,
    } = createImportNotices({
        choiceDialog, displayName, deviceMemoryText, flashStatus, showNotice, tessellated, settings,
        get qualityController() { return qualityController; },
    });

    // extent of a model, first view, objects hidden with it (engine/model-bounds.js)
    const {
        modelBox, boundsWithoutStray, fitCamera, firstViewDirection, hiddenByFile, lowestPoint, TOP_VIEW, hideFromFile,
        hideStray, cadLoaded, DEFAULT_VIEW,
    } = createModelBounds({
        camera, controls, cancelFlight: (...args) => cancelFlight(...args), sceneGraph, showNotice, displayName, pathTracing, updateHighlight, loadRender,
        get flight() { return flight; }, set flight(value) { flight = value; },
        get studioScene() { return studioScene; },
    });

    // moving the camera: saved views, flights, framing (engine/camera-flight.js)
    const {
        cancelFlight, setCameraRoll, frameFit, flyToView, flyToDirection, frameObject, activateCamera, captureView,
        setCameraViews, samePose, orbitCamera, flyToPoint, rollFromUp, followCameraTrack, updateFlight, updateOrthoView,
        applyCameraRoll, updateCameraDirty,
    } = createCameraFlight({
        sceneGraph, viewEntry, history, clipAnims, toUi, environment, roundMm, camera, controls, pathTracing, dof, tone,
        toneMappingKey, lens, cameraViews, FREE_CAMERA, refreshSceneGraph, splatSpin, streamFit, applyViewLook, modelBox,
        slicer,
        get activeView() { return activeView; }, set activeView(value) { activeView = value; },
        get freePose() { return freePose; }, set freePose(value) { freePose = value; },
        get selection() { return selection; },
        get trackShown() { return trackShown; }, set trackShown(value) { trackShown = value; },
        get flight() { return flight; }, set flight(value) { flight = value; },
        get clipNear() { return clipNear; }, set clipNear(value) { clipNear = value; },
    });

    // lamps, cameras, environment a file brings along (engine/imported-scene.js)
    const {
        resetFromFile, addImportedViews, addImportedLights, ownLightOnly, applyImportedEnvironment, applyImportedRender,
    } = createImportedScene({
        camera, rollFromUp, TONE_MAPPINGS, roundMm, cameraViews, setCameraViews, flashStatus, dirLight1, dirLight2,
        lightsGroup, sceneLights, lightNameOf, rememberLightDirection, fitLocalShadow, ambientLight, setSceneLights,
        fitShadows, lightCenter, lightsChanged, dof, applyViewLook, environment, scene, showStatus, toUi, showProperties,
        pathTracing,
        get cameraViewSeq() { return cameraViewSeq; }, set cameraViewSeq(value) { cameraViewSeq = value; },
        get lightSize() { return lightSize; },
        get shadowsOn() { return shadowsOn; },
        get activeView() { return activeView; },
        get freePose() { return freePose; },
        get selection() { return selection; },
        get assetsWindow() { return assetsWindow; },
        get updateAssetsTool() { return updateAssetsTool; },
    });
    function setupGUI() {
        if (!setup || qualityController) return;
        const { buildAbout, kiSettings, buildSetupSections } = uiModules.setupModules;
        buildSetupSections(setup, {
            hq: {
                supported: pathTracing.supported,
                adaptiveSupported: pathTracing.adaptiveSupported,
                get on() { return pathTracing.enabled; },
                set: v => setViewMode(v ? 'hq' : viewMode === 'hq' ? 'default' : viewMode),
            },
            options: renderOptions,
            benchmark: new URLSearchParams(location.search).has('bench') ? runPathTracingBenchmark : null,
            tessellation: { presets: Object.keys(TESS_PRESETS), get: () => settings.meshQuality, set: q => { settings.meshQuality = q; reloadModel(); }, built: c => { qualityController = c; } },
            ki: { settings: kiSettings, config: KI },
            bim: { author: bcfAuthor },
            distributed: renderMaster ? section => {
                distSection = dist.buildDistributedSection(section, {
                    master: renderMaster, settings: distSettings, save: saveDistSettings, cancel: cancelDistributed,
                    openClient: () => window.open(`${location.pathname}?render-client`, '_blank'),
                    addPeer: channel => distHub.add(dist.channelTransport(channel)),
                    farm: distFarm,
                    get lastResult() { return distLastResult; },
                });
            } : null,
            about: { build: buildAbout, gpu: adapter ? gpuLabel(adapter.info) : t('about.gpuNone'), onLanguage: APP_MODE ? switchLanguage : null },
            // HQ accelerator (native/accelerator.js): the setting of this browser takes effect at the next load
            accelerator: APP_MODE && pathTracing.supported ? {
                get wanted() { return acceleratorSetting(); },
                set: setAcceleratorSetting,
                status() {
                    const accel = getAccelerator();
                    if (!accel) return acceleratorSetting() ? t('setup.acceleratorReload') : '';
                    if (accel.state === 'connecting') return t('setup.acceleratorConnecting');
                    if (accel.state === 'ready') return t(accel.info.rayTracing ? 'setup.acceleratorReady' : 'setup.acceleratorNoRt', { adapter: accel.info.adapter });
                    return t('setup.acceleratorOff');
                },
                onChange(fn) { const accel = getAccelerator(); if (accel) accel.onChange = fn; },
            } : null,
        });
    }

    // What is loaded next, one after another (engine/import-queue.js): main model, re-tessellation, further models
    const imports = createImportQueue({
        getModel: () => model,
        setModel: source => { model = source; },
        getRoot: () => rootGroup,
        openingScene: () => !!sceneOpening,
        guarded: (...args) => guardedLoad(...args),
        loadModel: (...args) => loadModel(...args),
        retessellateParts: () => retessellateParts(),
        loadExtra: (...args) => loadExtraModel(...args),
        turn: withImportTurn,
        abortImport: () => { if (importRunning(player)) stepModule?.abortStepImport(); },   // the page's workers – only for this player's import
        onStart: () => wake('load'),
        onIdle: () => updatePathTracingScene(),   // blocked while loading (see there)
        errors: () => errorLog.count,
        async beforeEnd() {
            // scene state waiting for a model (scene dropped without a model)
            if (!pendingState || !matchesModel(pendingState, model) || !rootGroup) return;
            const state = pendingState;
            pendingState = null;
            await restoreScene(state);
        },
        onLoaded: () => emitLoaded(),
    });
    const runLoad = kind => imports.request(kind);
    const openModel = (source, options) => imports.open(source, options);
    // One import at a time on the page (runtime.js importTurn – the STEP workers are the page's): this player's load waits
    // for its turn; its budget is then the tab's less what the page's other players hold (memory-budget.js), afterwards it
    // reports what its models hold
    async function withImportTurn(run) {
        const release = await importTurn(player);
        sizeFor(player);
        try {
            return await run();
        } finally {
            release();
            holdMemory(player, modelBytes([rootGroup, ...extraModels.map(x => x.root)]));
        }
    }
    const reloadModel = () => runLoad('reload');

    // --- Additional models (load a second model next to the first one, e.g. to compare) ---
    // Static: no re-tessellation/part quality, not part of the scene state. Placed to the right of everything
    // loaded so far, standing on the same ground. Removing via the quad menu; a new main model removes them.
    // options: { sceneIndex, placement } when opened from a scene file
    function addModel(source, options = {}) {
        if (!rootGroup && !imports.loading) return openModel(source);   // nothing loaded yet: becomes the main model
        // a splat scene is always the main model (dropped onto loaded models: see the drop handler); PBR models can be
        // added to it (a CAD model in a scan)
        if (source.type === 'splat') return openModel(source);
        return imports.add(source, options);
    }
    // first loaded IFC model (main model first): its root position (in the models' space) + its shift to the origin
    function ifcReference() {
        if (rootGroup?.userData.ifcOrigin) return { root: rootGroup, position: rootGroup.position.clone(), origin: rootGroup.userData.ifcOrigin };
        const x = extraModels.find(m => m.root.userData.ifcOrigin);
        return x ? { root: x.root, position: x.holder.position.clone().add(x.root.position), origin: x.root.userData.ifcOrigin } : null;
    }
    /** Remove one additional model (id) or all (no id) */
    /**
     * Remove the main model. Additional models: the first one becomes the new main model, the others are
     * added again – reloaded from their files (their changes in the viewer are lost).
     */
    function removeMainModel() {
        const rest = extraModels.map(x => x.source);
        if (!rest.length) {
            sceneGraph.select(null);
            clearModel();
            model = null;
            primaryContent = null;
            history.clear();
            refreshSceneGraph();
            updatePathTracingScene();
            showDropHint();   // empty again: the drop hint returns
            return;
        }
        openModel(rest[0]);
        rest.slice(1).forEach(src => addModel(src));
    }
    // additional model of a Scene Graph entry (undefined = main model / not a model entry)
    function extraOf(entry) {
        if (entry?.kind === 'selection') entry = sceneGraph.selected;
        for (let e = entry; e; e = e.parent) if (e.extra !== undefined) return e.extra;
        if (entry?.kind === 'surface') return entry.object?.userData.extra;
        return undefined;
    }

    // --- Save / restore scene state (scene-state.js) ---
    let pendingState = null;   // state whose model is not loaded yet
    const sceneStateContext = {
        get model() { return model; },
        stopCameraMotion: () => { cancelFlight(); streamFit.active = false; },
        setModelMorphs,
        // Gaussian splats of a restored scene: their saved look (scene-state.js applyModelState)
        setSplatLook: look => { if (splatMesh && look) setSplatLook({ mode: look.mode, material: look.material ?? null }, { record: false }); },
        setVolumeLooks: (rm, looks) => setVolumeLooks(rm, looks).catch(err => console.warn('[Volumes] look not restored', err)),
        setModelAnimation,
        setModelPose,
        setModelPoses,
        scene, camera, controls, renderer, environment, lightsGroup, pathTracing, slicer, sceneGraph, materialManager, settings, dof, lens, toneMappings: TONE_MAPPINGS, toneMappingKey, tone,
        lights: () => lightsGroup.children.filter(l => l.isLight),
        meshes: () => currentMeshes,
        nodeGroups: () => currentNodeGroups,
        root: () => rootGroup,
        rootCenterOffset: () => rootGroup?.userData.centerOffset || new THREE.Vector3(),
        ensureTransform, applyTransform, refreshSceneGraph: () => refreshSceneGraph(),
        applyMappings: root => uvMapper.apply(root),
        // instances: replayed before anything else of a model's state (their node keys must exist)
        replayInstances: (rm, list, unique) => replayInstances(rm, list, unique),
        runtimeModels: () => runtimeModels(),
        missingModels: () => missingModels,
        // saved camera views (scene state)
        getCameraViews: () => cameraViews.map(({ entry, dirty, ...v }) => v),
        getActiveCamera: () => (activeView.free ? null : activeView.id),
        setCameraViews: (list, active = null) => {
            cameraViewSeq = Math.max(0, ...list.map(v => v.id || 0));
            activeView = FREE_CAMERA;
            freePose = null;
            setCameraViews(list.map(v => ({ ...v, id: v.id || ++cameraViewSeq })));
            // the camera that was active when saving (the scene's camera pose is that camera's – unsaved or not)
            const view = active != null && cameraViews.find(v => v.id === active);
            if (view) { activeView = view; toUi.tree(); }
        },
        retessellate: async () => { qualityController?.refresh(); await runLoad('reload'); },
        retessellateParts: () => runLoad('parts'),
        getViewMode: () => viewMode,
        exploder,
        setViewMode: mode => setViewMode(mode),
        onLightMoved: light => rememberLightDirection(light),
        lightState,
        restoreLights,
        setSlicerEnabled: v => { slicer.enabled = v; pathTracing.setSuspended(v); updateSlicerHelper(); },
        afterRestore: () => {
            if (hdrAfterScene) { hdrAfterScene = false; selectHdrParam(); }   // <rindr-player hdr> over the scene's HDRI
            if (backgroundAfterScene) { backgroundAfterScene = false; applyBackground(parseBackground(options.background), { record: false }); }   // and its background
            // HDRI editor: show the restored description of the edited HDRI, close it if that one is gone
            if (hdriEditor.now?.isOpen) {
                const doc = environment.custom.get(hdriEditor.now.docId);
                if (doc) hdriEditor.now.setDoc(doc); else hdriEditor.now.close();
            }
            toUi.settings();
            pathTracing.updateTransforms();
            pathTracing.updateLights();
            pathTracing.updateCamera();
            toUi.tree();
            showProperties();
            toUi.selectionMaterials(selectionMaterials());
            updateHighlight();
        },
    };

    // "Save as": the browser's save dialog (File System Access API – Chrome/Edge) with the name of the last
    // opened/saved scene file as suggestion; other browsers (Firefox, Safari) download the file as before.
    let sceneFileName = null;   // last opened/saved scene file (suggestion in the dialog)

    // the name of exports (image, GLB): the scene file's or the main model's
    function exportName() {
        return sceneFileName?.replace(/\.scene\.json$|\.json$/i, '') || model?.name.replace(/\.[^.]+$/, '') || 'rindr';
    }

    // --- Open files via drag & drop into the window ---
    // IGES goes the STEP way (converted to STEP text when read – readCadContent); drawings (DXF, DWG) too: the STEP text of their
    // bodies + the extras on the same nodes (cad/, notes/cad-drawings.md)
    const IGES_EXTENSIONS = ['igs', 'iges'];
    const CAD_EXTENSIONS = ['dxf', 'dwg'];
    const SAT_EXTENSIONS = ['sat', 'sab'];   // SAT bodies: converted to STEP like IGES (sat/)
    const STEP_EXTENSIONS = ['stp', 'step', ...IGES_EXTENSIONS, ...CAD_EXTENSIONS, ...SAT_EXTENSIONS];
    const MAIN_EXTENSIONS = [...STEP_EXTENSIONS, ...MESH_EXTENSIONS, ...SPLAT_EXTENSIONS];
    const extOf = name => name.split('.').pop().toLowerCase();

    // where models and textures come from, relinking (engine/relink.js)
    const {
        removeMissingModel, checkAssets, resolveModelSource, loadRemoteTextures, relinkFiles, replaceImportImage, assetRows,
        remoteTextureUrls, sourceForUrl,
    } = createRelink({
        MAIN_EXTENSIONS, extOf, baseName, runtimeModels, sameFile, modelFromFiles: (...args) => modelFromFiles(...args),
        hostAsset, ASSET_BASE, rebuildPathTracing, environment, has, extraModels, showProgress, hideProgress, showNotice,
        runLoad, showStatus, flashStatus, sceneStateContext, openSceneFile, materialManager, refreshSceneGraph, pathTracing,
        showError, confirmDialog, sceneGraph, showDropHint,
        get missingModels() { return missingModels; }, set missingModels(value) { missingModels = value; },
        get openedScene() { return openedScene; }, set openedScene(value) { openedScene = value; },
        get missingHdri() { return missingHdri; }, set missingHdri(value) { missingHdri = value; },
        get assetsWindow() { return assetsWindow; },
        get updateAssetsTool() { return updateAssetsTool; },
        get model() { return model; },
        get remoteAbort() { return remoteAbort; }, set remoteAbort(value) { remoteAbort = value; },
        get filePool() { return filePool; }, set filePool(value) { filePool = value; },
        get rootGroup() { return rootGroup; },
    });
    updateAssetsTool();

    // STEP, drawings, solids: tessellating, quality per part (engine/cad-loading.js)
    const {
        ensureStepContent, tessellateCad, solidQualities, mergeCadExtras, addCadAnnotations, releaseLargeStep,
        retessellateParts, readCadContent,
    } = createCadLoading({
        settings, nodeQuality, showProgress, imports, CAD_EXTENSIONS, extOf, SAT_EXTENSIONS, satNotice, IGES_EXTENSIONS,
        choiceDialog, displayName, importLimits, pathTracing, renderer, scene, camera, extraModels, ground, tessellated,
        hideProgress, runLoad, invalidatePathTracing, makeGeometry, uvMapper, finishProgress, updateHighlight,
        updatePathTracingScene, showProperties, showLimitError, showError,
        get model() { return model; },
        get annotationPass() { return annotationPass; }, set annotationPass(value) { annotationPass = value; },
        get rootGroup() { return rootGroup; },
        get currentPlan() { return currentPlan; },
        get currentMeshes() { return currentMeshes; },
    });

    // Gaussian splats as the scene (engine/splat-scene.js)
    const {
        forgetSplats, loadSplatScene, scanSpotFor, updateSplatMix,
    } = createSplatScene({
        extraModels, viewModeBar, has, refreshSceneGraph, showProperties, splatVolume, tone, toUi, pathTracing,
        DEFAULT_TONE_MAPPING, markShadowsDirty, splatEnv, controls, camera, environment, hideStatus, stopAnimation,
        invalidatePathTracing, sceneGraph, clearModel: (...args) => clearModel(...args), history, exploder, materialManager,
        showProgress, renderer, formatCount, loadRender, splatOpacity, slicer,
        updateSceneExtent: (...args) => updateSceneExtent(...args), tessellated, fitCamera, DEFAULT_VIEW, streamFit,
        setViewMode, imports, cancelFlight, splatSpin, hideProgress, prepareSplatVolume, setupGUI, flashProgress, showError,
        disposeRoot: (...args) => disposeRoot(...args),
        get splatMesh() { return splatMesh; }, set splatMesh(value) { splatMesh = value; },
        get viewMode() { return viewMode; },
        get model() { return model; },
        get rootGroup() { return rootGroup; }, set rootGroup(value) { rootGroup = value; },
        get currentMeshes() { return currentMeshes; }, set currentMeshes(value) { currentMeshes = value; },
        get currentNodeGroups() { return currentNodeGroups; }, set currentNodeGroups(value) { currentNodeGroups = value; },
        get currentPlan() { return currentPlan; }, set currentPlan(value) { currentPlan = value; },
        get primaryContent() { return primaryContent; }, set primaryContent(value) { primaryContent = value; },
        get flight() { return flight; }, set flight(value) { flight = value; },
        get qualityController() { return qualityController; },
        get assetsWindow() { return assetsWindow; },
    });

    // loading a model (engine/model-loading.js); in which order: engine/import-queue.js
    const {
        clearModel, removeExtraModels, updateSceneExtent, disposeRoot, loadModel, loadExtraModel,
    } = createModelLoading({
        gridSlot, renderer, pathTracing, loadRender, hairMeshes, refreshSceneGraph, showError, showStatus, clipAnims,
        animations, updatePlaybar, finishPoseBlend, hideSkeleton, imports, preparing, liveCompileKey, compileLive,
        extraModels, environment, shaftBounds, lens, slicer, fitShadows, displacer, wake, splatSpin, fading, forgetSplats,
        invalidatePathTracing, tessellated, loadSplatScene, meshSourceOf, hideStatus, stopAnimation, ensureStepContent,
        showProgress, sceneGraph, resetFromFile, history, exploder, streamFit, materialManager, makeGeometry,
        boundsWithoutStray, fitCamera, firstViewDirection, settings, tessellateCad, solidQualities, importLimits,
        setViewMode, confirmLargeModel, mergeCadExtras, batcher, afterPaint, addCadAnnotations, hiddenByFile,
        addImportedViews, addImportedLights, ownLightOnly, camera, controls, replayInstances, uvMapper, lowestPoint,
        TOP_VIEW, flyToDirection, applyImportedEnvironment, applyImportedRender, activateCamera, hideFromFile, hideStray,
        cadLoaded, finishProgress, showNotice, formatCount, importNotices, remoteTextureUrls, loadRemoteTextures,
        updatePathTracingScene, setupGUI, releaseLargeStep, hideProgress, showLimitError, toUi, readCadContent, ifcReference,
        scanSpotFor, contactShadow, updateSplatMix, frameObject, flashStatus, extraOf,
        get gridVolumes() { return gridVolumes; }, set gridVolumes(value) { gridVolumes = value; },
        get missingModels() { return missingModels; }, set missingModels(value) { missingModels = value; },
        get sceneChunks() { return sceneChunks; },
        get assetsWindow() { return assetsWindow; },
        get updateAssetsTool() { return updateAssetsTool; },
        get skeletonView() { return skeletonView; },
        get animPlaying() { return animPlaying; }, set animPlaying(value) { animPlaying = value; },
        get rootGroup() { return rootGroup; }, set rootGroup(value) { rootGroup = value; },
        get splatMesh() { return splatMesh; },
        get currentMeshes() { return currentMeshes; }, set currentMeshes(value) { currentMeshes = value; },
        get currentNodeGroups() { return currentNodeGroups; }, set currentNodeGroups(value) { currentNodeGroups = value; },
        get currentPlan() { return currentPlan; }, set currentPlan(value) { currentPlan = value; },
        get model() { return model; }, set model(value) { model = value; },
        get qualityController() { return qualityController; },
        get viewMode() { return viewMode; },
        get flight() { return flight; },
        get primaryContent() { return primaryContent; }, set primaryContent(value) { primaryContent = value; },
        get mainSceneIndex() { return mainSceneIndex; },
        get studioScene() { return studioScene; }, set studioScene(value) { studioScene = value; },
        get activeView() { return activeView; },
        get trackShown() { return trackShown; }, set trackShown(value) { trackShown = value; },
        get selection() { return selection; },
    });

    // scene files: opening, saving, package, GLB (engine/scene-files.js)
    const {
        openSceneFileNow, openJsonFile, saveScene, exportGlbFile, restoreScene, openSceneUrl, keepSceneInfo, unpackScene,
        scenePackage, buildGlb, sceneFileBlobs,
    } = createSceneFiles({
        hostAssetSource, CAD_EXTENSIONS, extOf, refreshSceneGraph, environment, baseName, sceneLights, cameraViews,
        rebuildPathTracing, runtimeModels, sameFile, extraModels, checkAssets, showProgress, resolveModelSource,
        classifyModel, hideProgress, sceneGraph, clearModel, openModel, addModel, imports, runLoad, loadBcf,
        saveBcf: (...args) => saveBcf(...args), showStatus, sceneStateContext, emit, flashStatus, showError, exportName,
        displayName, animations, camera, toUi, showNotice, ASSET_BASE, history, hideStatus, materialManager, hostAsset,
        openFiles: (...args) => openFiles(...args), showDropHint,
        get missingModels() { return missingModels; }, set missingModels(value) { missingModels = value; },
        get missingHdri() { return missingHdri; }, set missingHdri(value) { missingHdri = value; },
        get openedScene() { return openedScene; }, set openedScene(value) { openedScene = value; },
        get sceneChunks() { return sceneChunks; }, set sceneChunks(value) { sceneChunks = value; },
        get mainSceneIndex() { return mainSceneIndex; }, set mainSceneIndex(value) { mainSceneIndex = value; },
        get studioScene() { return studioScene; }, set studioScene(value) { studioScene = value; },
        get filePool() { return filePool; }, set filePool(value) { filePool = value; },
        get assetsWindow() { return assetsWindow; },
        get model() { return model; }, set model(value) { model = value; },
        get primaryContent() { return primaryContent; }, set primaryContent(value) { primaryContent = value; },
        get rootGroup() { return rootGroup; },
        get bcfPanel() { return bcfPanel; },
        get sceneFileName() { return sceneFileName; }, set sceneFileName(value) { sceneFileName = value; },
        get gridVolumes() { return gridVolumes; },
        get splatMesh() { return splatMesh; },
        get pendingState() { return pendingState; }, set pendingState(value) { pendingState = value; },
    });

    // files dropped or chosen (engine/open-files.js)
    const {
        modelFromFiles, exportMaterialX, exportSceneLibrary, libraryAction, openFiles, importMaterialFiles, openLibraryFiles,
        assignLibraryByName, buildSceneLibrary,
    } = createOpenFiles({
        MAIN_EXTENSIONS, extOf, choiceDialog, STEP_EXTENSIONS, showError, materialManager, toUi, flashStatus, APP_MODE,
        hideProgress, materialPanel, showProgress, graphApplier, history, allModelMeshes, assignMaterial, selectionMaterials,
        environment, showStatus, sceneHasModels, hdriError, showProperties, camera, controls, BCF_EXTENSIONS,
        openBcfFile: (...args) => openBcfFile(...args), relinkFiles, lightApi, openJsonFile, closeBcf, openSceneFile,
        assetRows, classifyModel, extraModels, keepSceneInfo, openModel, addModel,
        get model() { return model; },
        get missingHdri() { return missingHdri; }, set missingHdri(value) { missingHdri = value; },
        get selection() { return selection; },
        get assetsWindow() { return assetsWindow; },
        get updateAssetsTool() { return updateAssetsTool; },
        get rootGroup() { return rootGroup; },
        get splatMesh() { return splatMesh; },
        get missingModels() { return missingModels; }, set missingModels(value) { missingModels = value; },
        get openedScene() { return openedScene; }, set openedScene(value) { openedScene = value; },
        get sceneChunks() { return sceneChunks; }, set sceneChunks(value) { sceneChunks = value; },
    });

    // BCF issues in the scene (engine/bcf-scene.js), window: bcf/bcf-panel.js
    const {
        openBcfFile, applyBcfViewpoint, captureBcfViewpoint, saveBcf,
    } = createBcfScene({
        loadBcf, confirmDialog, updateBcfTool, flashStatus, openSceneFile, showError, runtimeModels, resolveModelSource,
        classifyModel, imports, openModel, addModel, refreshSceneGraph, checkAssets, extraModels, ifcReference, modelBox,
        slicer, camera, rollFromUp, flyToView, sceneGraph, shownInScene, controls, isModelEntry, exportFrame,
        sceneStateContext,
        get sceneFileName() { return sceneFileName; }, set sceneFileName(value) { sceneFileName = value; },
        get filePool() { return filePool; }, set filePool(value) { filePool = value; },
        get missingModels() { return missingModels; },
        get rootGroup() { return rootGroup; },
        get openedScene() { return openedScene; },
        get selection() { return selection; },
        get model() { return model; },
        get bcfPanel() { return bcfPanel; },
    });

    // pictures larger than the view (engine/picture-export.js)
    const {
        releaseExportScale, exportImageNow, exportTarget, setMatte, renderDistributedImageNow, renderLightPassesNow,
    } = createPictureExport({
        canvasEl, maxExportSize, fileAspect, pathTracing, setViewMode, toUi, nextFrame, loadRender, camera, player,
        canvasTarget, renderer, lens, tone, exportFrame, environment, contactShadow, waitForImage,
        ensurePathTracer: (...args) => ensurePathTracer(...args), runDistributedJob, endDistributedView, controls, beamsBusy,
        scene,
        showNotice: (...args) => showNotice(...args),
        get renderedFrom() { return renderedFrom; }, set renderedFrom(value) { renderedFrom = value; },
        get viewMode() { return viewMode; },
        get renderJob() { return renderJob; }, set renderJob(value) { renderJob = value; },
        get exportSizing() { return exportSizing; }, set exportSizing(value) { exportSizing = value; },
        get distRender() { return distRender; }, set distRender(value) { distRender = value; },
        get distPass() { return distPass; }, set distPass(value) { distPass = value; },
        get renderMaster() { return renderMaster; },
        get passMix() { return passMix; }, set passMix(value) { passMix = value; },
    });

    // files dragged into the window (ui/drop.js): drop area, then openFiles – left half replaces, right half adds
    createDropArea(dom, {
        signal: life.signal,
        owns: ownsEvent,
        enabled: () => has('open'),
        hasModel: () => !!rootGroup,
        assets: { get isOpen() { return assetsWindow.isOpen; }, setDragActive: on => assetsWindow.setDragActive(on) },
        hasMissingAssets: () => assetRows().some(r => r.status === 'missing'),
        isMaterialDrag,
        viewport: viewportEl,
        viewWidth: () => viewSize().width,
        onCover: covered => statusLine.setCovered(covered),
        onFiles: (files, how) => openFiles(files, how),
    });
    // "open file" (drop hint): the same way as dropped files – several at once (model with its textures / .bin, scene
    // file, BCF); nothing loaded → added as the first model
    const modelFileInput = Object.assign(document.createElement('input'), { type: 'file', multiple: true, hidden: true });
    modelFileInput.onchange = () => {
        const files = [...modelFileInput.files].map(file => ({ path: file.name, file }));
        modelFileInput.value = '';
        if (files.length) openFiles(files, { side: 'add', relink: assetsWindow.isOpen });
    };
    host.append(modelFileInput);

    // --- MaterialX (materialx.js, notes/material-format.md) ---

    const materialFileInput = Object.assign(document.createElement('input'), { type: 'file', multiple: true, hidden: true, accept: '.mtlx,.zip,.json,image/*' });
    materialFileInput.onchange = () => {
        const files = [...materialFileInput.files].map(file => ({ path: file.name, file }));
        materialFileInput.value = '';
        if (files.length) importMaterialFiles(files);
    };
    host.append(materialFileInput);

    /** MaterialX files / packages among the files → new scene materials (the first opened in the panel); returns the
     *  files left over that are something else (a model dropped along) or null */

    // --- own material libraries (material-libraries.js, notes/material-library.md "Own libraries") ---

    // a package or a MAX material library (.mat, with its pictures) picked in the library tab
    const libraryFileInput = Object.assign(document.createElement('input'), { type: 'file', multiple: true, hidden: true, accept: '.zip,.mat,image/*' });
    libraryFileInput.onchange = () => {
        const files = [...libraryFileInput.files].map(file => ({ path: file.name, file }));
        libraryFileInput.value = '';
        if (files.length) openLibraryFiles(files);
    };
    host.append(libraryFileInput);
    /** library packages and MAX material libraries among the files → own libraries; returns the files left over */

    /** MAX material library (.mat) → own library (named like the file; the pictures among the files dropped along) */

    /** package of a library (as loaded) or of the scene's materials – the file name chosen names the library */

    /**
     * The scene's materials (STEP placeholders left out) as a library package: materials of one own library only → its
     * next revision (same id), otherwise a new library. Pictures as they came (library pictures, model files) or as PNG.
     */

    /**
     * Every scene material whose name is a material of the library (case and copy suffixes aside – MAX scenes made with
     * that library name their materials like it) → that library material on all its parts; one undo step
     */

    /** a scene material as MaterialX package (.zip): saved through the browser's dialog */

    /** A dropped HDRI becomes the environment: selectable under its file name in the environment panel, an asset of the
     *  scene (asset window; a saved scene names it and asks for it again), one undo step. The scene's own missing HDRI of
     *  the same name is linked by it. */

    // models in the scene (main, added, splat scene)?
    function sceneHasModels() {
        return !!rootGroup || extraModels.length > 0 || !!splatMesh;
    }

    /** The sample scene (public/samplescene/samplescene.json – its model is described in it as base geometry, shapes/) –
     *  fetched and opened like a dropped scene file */
    function openSampleScene() {
        return openSceneUrl(new URL(`${ASSET_BASE}samplescene/samplescene.json`, location.href).href, { models: [], loadingText: t('status.loadingSample'), errorTitle: t('status.sampleError') });
    }

    /** Open dropped or picked files ({ path, file }[]): BCF, scene/material JSON, relink into the asset window, splats,
     *  models – side 'replace' (left half of the drop area) or 'add' */

    // distributed rendering (initDistributed below): master or render client
    let renderMaster = null, renderClient = null, distDisplay = null, distSection = null, distLastResult = null, distHub = null;
    let distFarm = null;   // render nodes in the network (distributed/farm.js – in a window of RINDR-Render.exe)
    let distPass = null;   // pass of a transparent distributed image { n, total } (status: "Pass 1/2 · in front of black")
    let clientPage = false;   // this page is a render client (its status page instead of the interface)
    let frameRendering = false;   // a render client renders a whole picture (the render manager's frame): the loop draws
    const distSettings = (() => {
        const base = { renderLocal: true, samples: 128, bucket: 128, manager: '' };   // manager: the render manager's address
        try { return { ...base, ...JSON.parse(localStorage.getItem('rindr.distributed') || '{}') }; } catch { return base; }
    })();

    // this page as master or as render client (engine/render-roles.js)
    const {
        jobFiles, initRenderClient, createRenderMaster, ensurePathTracer,
    } = createRenderRoles({
        renderer, sceneStateContext, ENGINE_PAGE, setMatte, pathTracing, distChanged, controls, endDistributedView,
        distSettings, hidePreloader, openSceneFile, applyCameraRoll, syncViewDependents, camera, playerEl, clipAnims,
        stopAnimation, settleAnimation, nextFrame, exportImage, sceneFileBlobs, runtimeModels, setViewMode, takeHQ,
        splatVolume, edges, hqPending, updatePathTracingScene, graphApplier,
        get distDisplay() { return distDisplay; }, set distDisplay(value) { distDisplay = value; },
        get dist() { return dist; },
        get distHub() { return distHub; }, set distHub(value) { distHub = value; },
        get renderMaster() { return renderMaster; }, set renderMaster(value) { renderMaster = value; },
        get passMix() { return passMix; },
        get distJob() { return distJob; }, set distJob(value) { distJob = value; },
        get distLastResult() { return distLastResult; }, set distLastResult(value) { distLastResult = value; },
        get clientPage() { return clientPage; }, set clientPage(value) { clientPage = value; },
        get filePool() { return filePool; }, set filePool(value) { filePool = value; },
        get rootGroup() { return rootGroup; },
        get frameRendering() { return frameRendering; }, set frameRendering(value) { frameRendering = value; },
        get renderClient() { return renderClient; }, set renderClient(value) { renderClient = value; },
        get viewMode() { return viewMode; },
    });
    // Start: empty scene or ?model=<file from public/models>
    initDistributed();
    // ?engine=<session>: this page is the engine of a remote 3D window – a UI page (?remote=<session>) shows the panels and
    // the picture as video (remote/engine-host.js, notes/render-split.md stage 4); the app only
    if (ENGINE_PAGE) {
        import('./remote/engine-host.js').then(m => m.startEngineHost({
            toUi,
            wake: why => wake(why),
            drawOnce: () => drawOnce(),
            sceneView: sceneGraph.view,
            panel: properties,
            panelCtx,
            showProperties: () => showProperties(),
            refreshSelectionMaterials: () => toUi.selectionMaterials(selectionMaterials(), { select: false }),
            // the bar's tools of the UI: their states now; commands without a key
            // the IES editor of the UI: its starting state by key, the editor's changes
            ies: {
                state: key => ({ name: iesHooks.name(key), profile: iesHooks.profile(key), shape: iesHooks.shape(key), presets: iesHooks.presets }),
                preview: (key, shape) => iesHooks.onPreview(key, shape),
                drag: active => iesHooks.onDrag(active),
                commit: (key, before, after) => iesHooks.onCommit(key, before, after),
                preset: (key, id) => iesHooks.onPreset(key, id),
            },
            playbar: { ...playbarHooks, refresh: () => updatePlaybar() },
            // the HDRI editor of the UI: a description to render here and show (live small, final in its resolution), its
            // other hooks, a light set by a click into the view (the hit goes back to the UI)
            history,
            // the path tracer fills the GPU now (HQ rendering or compiling) – the video measures nothing then
            pathTracingBusy: () => viewMode === 'hq' && pathTracing.enabled && ['rendering', 'compiling', 'bvh'].includes(pathTracing.getStatus().phase),
            // the transform gizmo on the UI page: drawn there over the video, dragged there – here the computation (the
            // UI sends the gizmo's world matrix; Shift at the start makes a copy, as with the own gizmo); the camera the UI
            // draws it with
            // (sources: 'object' – transform.js, 'joint' – the skeleton view's, once it exists; each(fn) calls fn(name,
            // remote) for every one, also for one that comes later)
            gizmos: {
                each(fn) {
                    for (const [name, remote] of Object.entries(remoteGizmos)) if (remote) fn(name, remote);
                    remoteGizmoListeners.push(fn);
                },
                begin: (name, shift) => {
                    if (name === 'object') shiftHeld = !!shift;
                    remoteGizmos[name]?.begin();
                },
                camera: () => ({ matrix: [...camera.matrixWorld.elements], projection: [...camera.projectionMatrix.elements],
                    fov: camera.fov, zoom: camera.zoom, near: camera.near, far: camera.far, aspect: camera.aspect }),
            },
            // a material dragged onto a Scene Graph row of the UI (by its key): the part lit while over it, assigned on the
            // drop (data: the drag data – MATERIAL_MIME); the 3D view gets the UI's drag events replayed
            materialDrop: {
                over: key => {
                    const entry = key && panelEntry(key);
                    if (!isModelEntry(entry)) { setDropTarget(null); return false; }
                    const target = dropEntryFor(entry);
                    const locked = fullyLocked(target);
                    setDropTarget(locked ? null : target);
                    return !locked;
                },
                drop: (key, data, altKey) => {
                    setDropTarget(null);
                    const entry = key && panelEntry(key);
                    if (entry) dropOnto(entry, { altKey, dataTransfer: { getData: type => (type === MATERIAL_MIME ? data : '') } });
                },
            },
            // the node editor of the UI: node previews, the pictures from the file, relinking/replacing them
            nodes: {
                // (the UI's description has the file's pictures as keys only: the material's own here, by the id it adds)
                preview: (def, nodeId, port, size) => nodeHooks.preview({ ...def, render: materialManager.get(def.id)?.def.render ?? def.render }, nodeId, port, size),
                importMaps: (id, slots) => nodeHooks.importMaps(id, slots),
                downloadTexture: url => nodeHooks.downloadTexture(url),
                linkFiles: files => nodeHooks.linkFiles(files),
                replaceImportMap: (id, key, file) => nodeHooks.replaceImportMap(id, key, file),
            },
            hdri: (() => {
                const show = final => new LatestRender(hdriService, (r, job) => hdriHooks.onApply({ half: r.half, width: r.width, height: r.height }, { final, id: job.doc.id }));
                const live = show(false), done = show(true);
                return {
                    apply: (doc, final) => (final ? done : live).request(doc, final ? doc.resolution || 2048 : LIVE_WIDTH, { half: true }),
                    save: doc => hdriHooks.onSave(doc),
                    duplicate: doc => hdriHooks.onDuplicate(doc),
                    delete: doc => hdriHooks.onDelete(doc),
                    drag: active => hdriHooks.onDrag(active),
                    close: () => hdriHooks.onClose(),
                    importFile: file => importCustomHdri(file),
                    pickLight: hooks => hdriHooks.pickLight(hooks),
                };
            })(),
            refreshTools: () => { updateHistoryTools(); updateAssetsTool(); toUi.tool('explode', exploder.active, t(exploder.active ? 'toolbar.collapse' : 'toolbar.explode')); },
            treeMenu: key => treeContextMenu(panelEntry(key), 0, 0),
            // the asset window of the UI: its rows now, loading textures from their servers
            assets: { rows: () => assetRows(), remoteStart: urls => loadRemoteTextures(urls), remoteCancel: () => remoteAbort?.abort() },
            commands: {
                showAssets: () => assetsWindow.show(),
                resetModel: () => resetModel(),
                exportGlb: () => exportGlbFile(),
                toggleExplode: () => toggleExplode(),
                undo: () => undoRedo(false),
                redo: () => undoRedo(true),
            },
            // the export dialog of the UI: sizes, and the picture (PNG/JPEG bytes)
            exportInfo: () => ({ maxSize: maxExportSize(), samples: pathTracing.maxSamples, ...viewBuffer(), fileAspect: fileAspect(), name: exportName(), hasModel: !!rootGroup }),
            // (size: { width, height } or a number – × the view's pixels)
            exportImage: async (transparent, size, samples, type) => {
                const canvas = await exportImage(transparent, null, null, size, samples);
                const blob = canvas instanceof Blob ? canvas : await new Promise(resolve => canvas.toBlob(resolve, type, IMAGE_EXPORT.jpegQuality));
                return new Uint8Array(await blob.arrayBuffer());
            },
            // the export dialog of the UI: rendered distributed or as light passes (EXR/PSD, transparent PNG) here, the file
            // as bytes; the render clients for its settings (list, this computer along, bucket size, pairing a render
            // computer in the network – the connection is this page's)
            dist: (() => {
                const bytes = async (out, type) => {
                    const blob = out instanceof Blob ? out : await new Promise(resolve => out.toBlob(resolve, type, IMAGE_EXPORT.jpegQuality));
                    return new Uint8Array(await blob.arrayBuffer());
                };
                const offers = new Map();
                let offerSeq = 0;
                return {
                    info: () => ({
                        available: !!renderMaster, passes: !!(renderMaster && pathTracing.lightPassesSupported),
                        clients: renderMaster ? renderMaster.list().filter(c => c.online && !c.busyOther).length : 0,
                        local: distSettings.renderLocal,
                    }),
                    render: async (size, samples, transparent, type) => bytes(await renderDistributedImage(size, samples, transparent), type),
                    passes: async (size, samples, distributed, format) => {
                        const out = await renderLightPasses(size, samples, distributed, format);
                        return out ? bytes(out) : null;
                    },
                    state: () => {
                        const job = renderMaster?.job;
                        return {
                            settings: { renderLocal: distSettings.renderLocal, bucket: distSettings.bucket },
                            clients: (renderMaster?.list() ?? []).map(c => ({ id: c.id, name: c.name, gpu: c.gpu, color: c.color, online: c.online,
                                busyOther: !!c.busyOther, error: c.error ? String(c.error) : null, bucket: c.bucket ? { id: c.bucket.id } : null, sceneId: c.sceneId })),
                            job: job ? { done: job.done, total: job.total, finished: job.finished, sceneId: job.sceneId,
                                perClient: [...job.perClient], pending: [...job.pending.values()].map(p => ({ client: p.client })) } : null,
                            lastResult: distLastResult,
                        };
                    },
                    setRenderLocal: on => { distSettings.renderLocal = on; renderMaster?.setRenderLocal(on); saveDistSettings(); distChanged(); },
                    setBucket: size => { distSettings.bucket = size; saveDistSettings(); },
                    cancel: () => cancelDistributed(),
                    offer: async () => {
                        const o = await dist.createOffer();
                        const id = ++offerSeq;
                        offers.set(id, o);
                        return { id, code: o.code };
                    },
                    accept: async (id, answer) => {
                        const o = offers.get(id);
                        if (!o) throw new Error('timeout');
                        try { distHub.add(dist.channelTransport(await o.accept(answer))); offers.delete(id); } catch (err) {
                            if (err?.message === 'timeout') { o.close(); offers.delete(id); }
                            throw err;
                        }
                    },
                    closeOffer: id => { offers.get(id)?.close(); offers.delete(id); },
                };
            })(),
            // the settings window of the UI: the renderer's settings by name, HQ on/off, tessellation quality
            setup: {
                state: () => ({
                    hq: { supported: pathTracing.supported, adaptiveSupported: pathTracing.adaptiveSupported, on: pathTracing.enabled },
                    options: Object.fromEntries(Object.keys(PT_OPTIONS).map(name => [name, renderOptions.get(name)])),
                    tessellation: { presets: Object.keys(TESS_PRESETS), value: settings.meshQuality },
                    gpu: adapter ? gpuLabel(adapter.info) : t('about.gpuNone'),
                    distributed: !!renderMaster,
                }),
                hq: on => setViewMode(on ? 'hq' : viewMode === 'hq' ? 'default' : viewMode),
                option: (name, value) => renderOptions.set(name, value),
                tessellation: quality => { settings.meshQuality = quality; reloadModel(); },
            },
            materials: { manager: materialManager, previews: materialPreviews, thumbs: materialThumbs, hooks: materialHooks },
            refreshTree: () => refreshSceneGraph(),
            keys: (name, arg) => keyCommands[name](arg),
            cube: cubeCommands,
            setViewMode: mode => setViewMode(mode),
            mode: () => ({ mode: viewMode, options: { unavailable: pathTracing.supported ? [] : ['hq'] } }),
            openFiles: (files, how) => openFiles(files, how),
            cancel: () => statusCancel(),
            status: () => status.state,
            refreshHq: () => updatePathTracingStatus(),
            canvas: canvasEl,
            element: playerEl,
            layer: host,
            dom,
            headless: !has('properties'),   // (the page's panels kept with &panels – tests compare them)
            // the 3D area of the UI: this page's player gets its size (CSS pixels) and the UI's pixel ratio
            setViewSize: ({ width, height, dpr }) => {
                playerEl.style.width = `${width}px`;
                playerEl.style.height = `${height}px`;
                playerEl.style.right = playerEl.style.bottom = 'auto';
                pixelRatioOverride = dpr;
                window.dispatchEvent(new Event('resize'));
            },
        })).catch(err => console.error('[Remote] engine:', err));
    }
    setupGUI();
    setViewMode(viewMode);   // start mode (config: PATHTRACING.enabled -> HQ, otherwise Default)
    qualityController?.enable(false);
    // fill the setup menu even without a model; open at start with ?debug
    setupGUI();
    if (new URLSearchParams(location.search).has('debug')) requestAnimationFrame(() => setSetupOpen(true));
    // GPU reset (e.g. Windows' watchdog ended a too long GPU job: DXGI_ERROR_DEVICE_HUNG) – the WebGPU device is gone,
    // nothing renders any more: tell, offer a reload; the next start (same tab) path traces more cautiously
    // (half the GPU time per frame)
    try { pathTracing.gpuCautious = sessionStorage.getItem('rindr.gpuLost') === '1'; } catch { /* storage blocked */ }
    // Diagnostics: the path tracer's state every second (budget, dispatch times, sizes …); after a reset the last one is
    // kept and offered at the next start (console + "copy details") – which setting the GPU did not cope with
    const gpuDiagnostics = () => {
        let triangles = 0;
        for (const m of currentMeshes || []) if (m.visible) triangles += (m.geometry.index ? m.geometry.index.count : m.geometry.attributes.position.count) / 3;
        return {
            ...pathTracing.diagnostics(), viewMode, triangles, canvas: `${canvasEl.width}x${canvasEl.height}`,
            pixelRatio: window.devicePixelRatio, gpu: adapter?.info ? `${adapter.info.vendor} ${adapter.info.architecture} ${adapter.info.description || ''}`.trim() : null,
            userAgent: navigator.userAgent,
        };
    };
    let gpuTrail = null;
    const trailTimer = setInterval(() => { try { gpuTrail = gpuDiagnostics(); } catch { /* not ready yet */ } }, 1000);
    life.onEnd(() => clearInterval(trailTimer));
    life.onEnd(onRendererLost(renderer, info => {   // three marked the renderer as lost before (stops rendering)
        try {
            sessionStorage.setItem('rindr.gpuLost', '1');
            sessionStorage.setItem('rindr.gpuLostInfo', JSON.stringify({ message: info?.message || null, reason: info?.reason || null, at: new Date().toISOString(), before: gpuTrail }));
        } catch { /* storage blocked */ }
        showNotice({
            id: 'gpu-lost', icon: 'warning', title: t('gpu.lost.title'), message: t('gpu.lost.message'),
            // reloading is the app's business – an embedded player must not reload the page it sits in
            actions: APP_MODE ? [{ label: t('gpu.lost.reload'), primary: true, onClick: () => location.reload() }] : [],
        });
    }));
    // state before the last GPU reset (see onRendererLost above): console + copy button
    {
        let info = null;
        try { info = JSON.parse(sessionStorage.getItem('rindr.gpuLostInfo') || 'null'); sessionStorage.removeItem('rindr.gpuLostInfo'); } catch { /* storage blocked */ }
        if (info) {
            console.warn('[GPU] state before the reset:', JSON.stringify(info));
            // not "ready again" while the browser still withholds the GPU (the "HQ not available" notice says what to do)
            if (!webgpuBlocked) showNotice({
                id: 'gpu-info', icon: 'info', title: t('gpu.recovered.title'), message: t('gpu.recovered.message'),
                actions: [{ label: t('gpu.recovered.copy'), onClick: () => navigator.clipboard?.writeText(JSON.stringify(info, null, 2)).then(() => flashStatus(t('gpu.recovered.copied'), 2000), () => {}) }],
            });
        }
    }
    // the last model load ended the tab (out of memory – load-guard.js): tell, open that model sparingly next time; a
    // ?model= URL is not opened again by itself (it would end the tab again) – the notice offers it
    const crashed = crashedLoad();
    if (crashed) {
        markSafe(crashed);
        const reopen = crashed.url ? () => openModel(sourceForUrl(crashed.name, crashed.url)) : null;
        showNotice({
            id: 'crash', icon: 'warning', title: t('memory.crash.title'),
            message: t(reopen ? 'memory.crash.message' : 'memory.crash.messageDrop', { name: displayName(crashed.name) }) + `\n${t('memory.device')}: ${deviceMemoryText()}`,
            actions: reopen ? [{ label: t('memory.crash.reopen'), primary: true, onClick: reopen }] : [],
        });
    }
    // rendering on the processor's integrated graphics (gpu-info.js – a guess from vendor + architecture): say how to give
    // the browser the dedicated card; "don't show again" remembers this chip (another chip – e.g. the card after the
    // switch, or a new device – asks afresh)
    if (adapter && looksIntegrated(adapter.info) === true) {
        const gpu = gpuLabel(adapter.info);
        let dismissed = false;
        try { dismissed = localStorage.getItem('rindr.gpuIntegratedHint') === gpu; } catch { /* storage blocked */ }
        if (!dismissed) {
            showNotice({
                id: 'gpu-integrated', icon: 'info', title: t('gpu.integrated.title'),
                message: t(/windows/i.test(navigator.userAgent) ? 'gpu.integrated.messageWindows' : 'gpu.integrated.message', { gpu }),
                actions: [{ label: t('gpu.integrated.dismiss'), onClick: () => { try { localStorage.setItem('rindr.gpuIntegratedHint', gpu); } catch { /* storage blocked */ } } }],
            });
        }
    }
    // The host page's interface (notes/player.md, stage 4 – player/host-api.js on these internals; rindr-player.js offers it
    // as the element's methods)
    hostApi = createHostApi({
        runtimeModels,
        importNodesOf: rm => rm.importNodes,
        isDeleted: key => sceneGraph.deleted.has(key),
        sceneGraph, materialManager, history,
        presets: () => MATERIAL_PRESETS, presetName, loadLibraryPresets,
        labels: { get assignMaterial() { return t('viewer.undo.assignMaterial'); } },
        assignMaterial,
        afterMaterialChange: () => { toUi.selectionMaterials(selectionMaterials()); toUi.tree(); },
        frame: groups => frameObject({ isMeshSet: true, members: groups ?? runtimeModels().map(rm => rm.root) }),
        errorMark: () => errorLog.count,
        errorSince: mark => (errorLog.count > mark ? errorLog.last : null),
        declineMark: () => imports.declines,
        idle,
        // a method acts like input in the player: it becomes the current one (shared uniforms) and draws again if frozen
        // (redraw false: a method that only reads – the picture stays)
        touch: ({ redraw = true } = {}) => { usePlayer(player); if (redraw) wake('api'); },
        openSceneUrl: url => track(openSceneUrl(url)),
        openScene: (state, files) => track(openSceneFile(state, files, { reload: true })),
        unpackScene,
        scenePackage: () => scenePackage(),
        saveScene: o => saveScene(o),
        missing: () => missingModels.map(m => m.name),
        openUrl: url => track(openModel(sourceForUrl(decodeURIComponent(new URL(url).pathname.split('/').pop()), url))),
        selectHdrUrl: url => {
            const name = decodeURIComponent(new URL(url).pathname.split('/').pop());
            environment.hdriUrls[name] = url;
            return environment.select(name);
        },
        views: () => cameraViews,
        activateView: view => { activateCamera(view); toUi.tree(); },
        flyTo: view => flyToView(view),
        viewModes: ['default', 'hq', ...Object.keys(ANALYSIS_MATERIALS)],
        setViewMode: mode => setViewMode(mode),
        getViewMode: () => viewMode,
        setBackground: parsed => applyBackground(parsed),
        maxExportSize,
        exportImage,
        exportFrame: () => rasterSettled().then(exportFrame),
        exportGlb: o => buildGlb(o),
        captureState: () => captureState(sceneStateContext),
    });

    if (options.background) applyBackground(parseBackground(options.background), { record: false });   // <rindr-player background>
    // <rindr-player libraries="url …">: own material libraries of the host page (for the page's visit, not remembered)
    for (const url of String(options.libraries || '').split(/\s+/).filter(Boolean)) {
        track(fetch(new URL(url, document.baseURI).href).then(r => { if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return r.arrayBuffer(); })
            .then(bytes => libraries.loadLibraryBytes(bytes)).catch(err => console.warn('[Libraries]', err?.message || err)));
    }
    if (SAMPLE_SCENE) track(openSampleScene());
    else if (options.sceneUrl) { hdrAfterScene = !!HDR_PARAM; track(openSceneUrl(options.sceneUrl)); }
    else if (MODEL_FILE && !(crashed?.url && crashed.name === MODEL_FILE)) {
        track(openModel(sourceForUrl(MODEL_FILE, MODEL_URL)));
    } else {
        showDropHint();
    }

    // Debug access for automated tests + fps/memory/polygon display (app.js: globalThis.__viewer with ?debug in the URL);
    // what createPlayer returns – the start of the player's interface (notes/player.md)
    const debugApi = {
        host: hostApi,   // the public interface (the element's methods)
        libraries, assignLibraryByName, buildSceneLibrary, openLibraryFiles,   // own material libraries (tests)
        // material node graphs: bake an input into a PNG / render a description on the thumbnail sphere (debug-graph.js)
        bakeGraph: (graph, opts) => import('./debug-graph.js').then(m => m.bakeGraphImage(graphApplier, graph, opts)),
        previewMaterial: def => import('./debug-graph.js').then(m => m.previewMaterial(graphApplier, materialThumbs, def)),
        // all library presets (categories loaded on demand) – tests bake their node graphs
        presets: () => loadLibraryPresets().then(() => MATERIAL_PRESETS),
        get skeletonView() { return skeletonView; }, get skeletonApi() { return skeletonApi; }, batcher, rasterAO, glassRefraction, groundCaustics, reflections, get clouds() { return clouds; }, get grass() { return grass; }, get hair() { return hair; }, edges, sssClearFields: () => { clearFields(); sssBlock = true; }, sssThicknessView: (max = 20) => import('./materials/sss-field.js').then(m => { const mat = new THREE.MeshBasicNodeMaterial(); mat.colorNode = m.debugThicknessNode(max); scene.overrideMaterial = mat; }), getSplats: () => splatMesh, get lightApi() { return lightApi; }, splatOpacity, shaftOpacity, splatEnv, splatComposite, splatVolume, setSplatLook, screenFade, flyToDirection, contours, openBcfFile, loadBcf, applyBcfViewpoint, captureBcfViewpoint, loadSplats: (...args) => loadSplatLoader().then(m => m.loadSplats(...args)), lens, contactShadow, animations, openSceneFile, pickHit, raycaster, exportFrame, brightestDirection, addModel, removeExtraModels, extraModels, graphApplier, materialGraph: () => import('./material-graph.js'), materialTransfer: () => import('./material-transfer.js'), THREE, materialx: () => import('./materialx.js'), highlighter, scene, camera, controls, renderer, tone, canvas: canvasEl, player, getRest: () => ({ ...rest }), pathTracing, setup, sceneGraph, getRootGroup: () => rootGroup, uvMapper, exportImage, getRenderMaster: () => renderMaster, getDistDisplay: () => distDisplay, startDistributed: (samples = 64) => runDistributedJob(() => { const b = canvasTarget.getDrawingBufferSize(new THREE.Vector2()); return { w: b.x, h: b.y }; }, samples).catch(() => null), renderDistributedImage: (size = 1, samples = 64, transparent = false) => renderDistributedImage(size, samples, transparent), renderLightPasses: (size = 1, samples = 16, distributed = false, format = 'exr') => renderLightPasses(size, samples, distributed, format), exportTarget, fileAspect, cancelDistributed: () => cancelDistributed(), managerApi, getSelection: () => selection, getHovered: () => hovered, transformer, slicer, displacer, ground, environment, materialManager, materialPanel, nodeEditor, history, undoRedo, dof, frameObject, openModel, getModel: () => model, getPlan: () => currentPlan, settings, runLoad, setViewMode: m => setViewMode(m), getViewMode: () => viewMode, isLoading: () => imports.loading, captureState: () => captureState(sceneStateContext), restoreScene, whenLoaded: () => imports.done, getAccelerator };

    // --- Resize ---
    // device pixel ratio changed (window moved to a screen with another scaling, browser zoom): the canvas follows – it was
    // set once at the start, afterwards blurred or needlessly large
    function watchPixelRatio() {
        matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
            releaseExportScale();
            usePlayer(player);
            renderer.setPixelRatio(bufferRatio());
            loadRender.force = true;
            watchPixelRatio();
        }, { once: true, signal: life.signal });
    }
    watchPixelRatio();
    let appliedViewSize = '';
    onViewSizeChange(() => {
        // (the window resized, the view not – the render manager's view has the job's size: nothing to cancel)
        const now = viewSize();
        const key = `${now.width}x${now.height}@${bufferRatio()}`;
        if (key === appliedViewSize) return;
        appliedViewSize = key;
        releaseExportScale();
        // rendering is cancelled like with ✕ (user: "on resize everything should be cancelled, the rendering is started again"
        // – a job going on at the old size showed a stretched picture); a finished distributed picture (shown until the view
        // changes) has the old size too
        if (distRender || renderJob) cancelRendering();
        else if (renderMaster?.running) cancelDistributed();
        else if (distDisplay?.active) endDistributedView();
        const { width, height } = viewSize();
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        usePlayer(player);
        if (renderer.getPixelRatio() !== bufferRatio()) renderer.setPixelRatio(bufferRatio());   // (a view grown beyond the GPU's limit)
        renderer.setSize(width, height);
        // a resized player whose HQ picture stayed while another player has the engine: drawn anew, waits for HQ again
        if (viewMode === 'hq' && pathTracing.enabled && !pathTracing.owner && playerCount() > 1) updatePathTracingScene();
        // the path tracer handles the render size itself, the projection (aspect ratio) only here
        pathTracing.updateCamera();
    });

    // --- HQ / render status (ui/hq-status.js – a view of the status assembled here) ---
    const hqStatus = createHqStatus(dom, { onCancel: () => statusCancel() });
    function updatePathTracingStatus() {
        // a render job writing its file (helper passes, layers): not done before the download (user)
        const saving = distRender?.saving;
        const ptStatus = prepare.shown ? { phase: 'bvh', progress: 0, samples: 0, maxSamples: 0 }
            : saving ? { phase: 'saving', progress: saving.p, samples: 0, maxSamples: 0 }
            : (keepsPicture() && pathTracing.finished) || pathTracing.getStatus();   // (finished, the engine already another player's)
        const p = ptStatus.passes;
        toUi.hq.pathTracing({
            status: ptStatus,
            saving: saving ? { text: saving.text } : null,
            passName: p?.index != null && pathTracing.lightMix ? pathTracing.lightMix.label(p.index) : null,
            renderJob: renderJob ? { text: renderJob.text, pass: renderJob.pass ?? null } : null,
            distPass: distPass ? { n: distPass.n, total: distPass.total, rendered: !!distPass.rendered } : null,
            progressVisible: status.progressVisible(),
            viewMode,
            modeBeforeHq,
        });
    }

    // Units for the duplicate measurement (debug display): one per geometry, meshes sharing it count as instances
    // (declared reuse in the file or instanced by the import)
    function duplicateScanUnits() {
        if (imports.loading) return [];
        const units = new Map();
        for (const mesh of allModelMeshes()) {
            const g = mesh.geometry;
            if (!g?.getAttribute('position')) continue;
            if (!units.has(g)) units.set(g, { name: mesh.name || '?', geometry: g, instances: 0 });
            units.get(g).instances++;
        }
        return [...units.values()];
    }

    // --- Render-Loop ---
    // Debug display (fps, memory, polygons) only with ?debug
    // debug display (?debug only – its module is not loaded otherwise)
    let debugStats = null;
    if (new URLSearchParams(location.search).has('debug')) {
        import('./debug-stats.js').then(({ DebugStats }) => {
            debugStats = new DebugStats(dom.getElementById('debug-stats'), {
                renderer, adapter, getRoot: () => rootGroup,
                getPhase: () => (pathTracing.enabled ? `PT ${pathTracing.getStatus().phase} (${viewMode})` : viewMode) + (imports.loading ? ', loading' : '')
                    + (batcher.stats.batches ? `, ${batcher.stats.instances} meshes in ${batcher.stats.batches} batches` : ''),
                scanUnits: duplicateScanUnits,
                getTiming: () => batcher.timing,
            });
            // cluster LOD section in the debug display (threshold, on/off, colours by the share of triangles drawn)
            if (batcher.lods) import('./lod/lod-debug.js').then(m => m.attachLodDebug(debugStats.root, { batcher }));
            // ray cost heat map (BVH work of the path tracer's first hit per pixel – debug-raycost.js)
            import('./debug-raycost.js').then(m => {
                rayCost = m.attachRayCostDebug(debugStats.root, { renderer, canvas: canvasEl, pathTracing, pickHit, startHQ: () => { if (viewMode !== 'hq') setViewMode('hq'); } });
            });
        });
    }
    let rayCost = null;
    // state that follows the camera – every frame, and on a render client once the scene's camera is set (a client in a
    // background tab gets no frames: its vignette stayed oriented to the start camera → its buckets brighter/darker)
    function syncViewDependents() {
        // clipping planes follow the distance to the orbit centre (zooming far out/close in, flights to far views) –
        // they were only set when a model was framed: far at least 20×, near at most 1/100 of the distance
        const orbitDist = camera.position.distanceTo(controls.target);
        if (clipNear) {
            if (camera.near !== clipNear || camera.far < clipNear * 20) { camera.near = clipNear; camera.far = Math.max(camera.far, clipNear * 100, orbitDist * 100); camera.updateProjectionMatrix(); }
        } else if (camera.far < orbitDist * 20 || camera.near > orbitDist * 0.01 || !(camera.near > 0)) {
            camera.far = Math.max(camera.far, orbitDist * 100);
            // never 0: with the camera on its target (empty scene: both at the origin) near became 0 – a broken projection,
            // not even the background was drawn (an HDRI dropped into the empty scene stayed invisible)
            camera.near = Math.max(Math.min(camera.near, orbitDist * 0.001), 1e-4);
            camera.updateProjectionMatrix();
        } else if (camera.near < orbitDist * 0.0002) {
            // and back up when the camera is far again (a file camera metres away with the near plane of the framed model:
            // 0.35 mm at 2.7 m – the depth buffer could no longer tell a 2 mm lettering from the surface under it, the
            // logos of MAX studio files came out frayed in the raster view; HQ was clean)
            camera.near = orbitDist * 0.001;
            camera.updateProjectionMatrix();
        }
        // vignette follows the camera (the path tracer takes over the rotation at the next camera restart)
        if (scene.background === vignette.texture && !environment.matte && vignette.update(camera, scene, backdropLook())) pathTracing.updateEnvironment();
        dome.update(camera);   // dome background: camera position relative to the projection centre
        // style "Code in space" (code-look.js): splats and background turn into code
        const code = lens.style.codeSpace ? lens.style.settings.codeSpace : null;
        codeBackground.sync(scene, camera, renderer, { on: !!code, size: code?.size, fallback: dome.enabled ? dome.node : null });
    }
    // glyph height of the code look in the world: 0.6 % of the splat scene's radius (robust box) × the size setting
    let codePass = null, codePassFish = null;
    const codeGlyph = () => {
        _codeBox.copy(splatMesh.geometry.boundingBox).applyMatrix4(splatMesh.matrixWorld);
        return Math.max(_codeBox.getSize(_codeSize).length() / 2 * 0.006 * (lens.style.settings.codeSpace.size ?? 1), 1e-6);
    };
    const _codeBox = new THREE.Box3(), _codeSize = new THREE.Vector3();
    // Key of the splat picture (splat-composite.js keeps it while the key stays): the splats' own state, the camera, the
    // view mode – only for splats alone (models, fibres, grass and the section plane change the picture on their own)
    function splatCacheKey() {
        if (extraModels.length || slicer.enabled || wool.group.children.length || grass.group.children.length) return null;
        const state = splatMesh.drawState();
        if (state === null) return null;
        return `${state}|${camera.matrixWorld.elements.join(',')}|${camera.projectionMatrix.elements.join(',')}|${viewMode}|${renderer.toneMapping}`;
    }
    function renderFrame() {
        applyPendingSize();
        requeueHQ();
        const frameStart = performance.now();
        batcher.newFrame();
        batcher.maxWait = loadRender.active ? IMPORT_BATCH_MS : 0;
        stepAnimation(frameStart);
        followCameraTrack();
        stepPoseBlend(frameStart);
        updateFlight();
        updateSplatSpin(frameStart);
        exploder.update(frameStart);
        checkSpecialSystems();
        clouds.update(camera);
        if (gridVolumes.active) gridVolumes.update(gridVolumeLight());
        if (hairShown()) updateHairLight(gridVolumeLight());   // raster hair lines: the same key light (curves/curve-mesh.js)
        wool.update();
        grass.update();
        hair.update();
        edges.update();
        if (grass.fading) { loadRender.dirty = true; markShadowsDirty(); }   // blades fading in: frames, their shadow
        updateOrthoView();
        controls.update();
        applyCameraRoll();
        camera.updateMatrixWorld();   // (render does it too)
        toUi.view(camera.matrixWorldInverse.elements);
        syncViewDependents();
        // distributed rendering: a render client draws nothing (its page is the status) – except while a model loads (the
        // import streams through the render loop); the master shows the assembled image with the labelled buckets
        if ((clientPage && !imports.loading && !frameRendering) || distDisplay?.active) {
            if (distDisplay?.active) { distDisplay.draw(); toUi.buckets(distBuckets()); updateDistStatus(); }
            if (!preloaderGone) { preloaderGone = true; hidePreloader(); }
            return;
        }
        // a picture for a file being denoised (export, distributed, a render-manager frame): nothing changes until it is done
        // – no frame; the lens target and three.js' frame buffer target at the picture's size freed meanwhile (allocated
        // again by the next frame – pathtracer.js holdsFrame)
        if (pathTracing.holdsFrame(() => { lens.release(); frameBufferTarget()?.dispose(); })) {
            updatePathTracingStatus();
            return;
        }
        // a picture for a file refining: between two shown frames only its samples, nothing drawn (pathtracer.js tracesOnly)
        if (viewMode === 'hq' && !fading.size && pathTracing.tracesOnly()) {
            updatePathTracingStatus();
            return;
        }
        // During import rasterize only when needed: the main thread merges the worker results in
        // parallel. New parts at most every 100 ms, camera following ~30 fps, user input immediately.
        updateFades(performance.now());
        if (fading.size) loadRender.dirty = true;
        if (loadRender.active && !loadRender.force) {
            const now = performance.now();
            // fade-in ~30 fps – but a frame of a large model in the making costs the main thread a lot, which then feeds
            // the import's workers too late (large assembly: drawing took half of the main thread, the workers idled):
            // between frames at least IMPORT_RENDER_WAIT × the last frame's cost (drawing ≤ ~20 % of the main thread)
            const interval = Math.max(flight || fading.size ? 33 : 100, loadRender.cost * IMPORT_RENDER_WAIT);
            if (!loadRender.dirty || now - loadRender.last < interval) { updatePathTracingStatus(); return; }
            loadRender.last = now;
        }
        // a regrouping compiles its shaders beforehand for the mode it happens in (render-batcher.js, _stage)
        if (batcher.generation !== prepare.generation) {
            prepare.generation = batcher.generation;
            preparedModes.add(`${isAnalysis(viewMode) ? viewMode : 'default'}:${batcher.generation}`);
        }
        updateShadowMaps();
        if (sssCheck && !sssBlock) syncSssFields();
        if (prepare.compile || prepare.live.size) {
            // the whole raster view includes live puppets (not their AO variants – they compile in their first frame)
            const live = [...prepare.live];
            const task = prepare.compile ? compileRaster : () => compileLive(live);
            prepare.compile = false;
            prepare.live.clear();
            prepare.jobs++;
            const t0 = performance.now();
            Promise.resolve().then(task).catch(err => console.warn('[Render] shader precompile failed:', err)).finally(() => {
                prepare.jobs--;
                loadRender.force = true;
                debugLog(`[Render] shaders compiled in ${(performance.now() - t0).toFixed(0)} ms`);
            });
        }
        if (prepare.jobs > 0) {
            updatePathTracingStatus();
            return;
        }
        loadRender.dirty = false;
        loadRender.force = false;
        let rasterDrawn = false;
        frameRaster = false;
        // camera effects: raster/path tracing linear into the HDR target, end() outputs to the canvas with effects
        // lens effects (bloom, glare, chromatic aberration, shafts, flare) in all view modes – image effects on the
        // HDR image; only depth of field stays HQ (a raster approximation deviated too much from path tracing)
        // light beams behind glass (light-beams.js): HQ with caustics only
        const beamsOn = viewMode === 'hq' && pathTracing.enabled && pathTracing.glassShadow.mode === 'caustics' && pathTracing.glassShadow.beams > 0;
        // (the engine at another player of the page: the picture with its beams stays)
        lens.setBeams(beamsOn ? pathTracing.glassShadow.beams : 0, !beamsOn ? null : pathTracing.owner ? pathTracing.beamSource : undefined);
        const post = lens.active;
        // three.js' frame buffer target (its output pass) multisampled like the canvas – single-sampled for a path traced
        // picture for a file (see frameBufferTarget)
        const fbt = frameBufferTarget();
        if (fbt) fbt.samples = exportSizing && viewMode === 'hq' ? 0 : renderer.samples;
        if (post && (lens.shafts.enabled || lens.flare.enabled)) updateShaftSource();   // light for shafts + flare
        // view angle beyond perspective = fisheye (camera rays of the path tracer): a change restarts the image
        if (setFisheye(camera)) pathTracing.restartCamera();
        // Gaussian splats: re-sort (in workers) when the camera moved; the new order arrives a few frames later.
        // Depth of field + focus line in their shader (the raster is their final look; not in AI capture / export)
        splatMesh?.update(camera, { fisheye: rasterFisheye.active, dof, focusLine: !captureRequest && !exportRequest && dof.showPlane && cameraSelected() });
        // the splats in a pass of their own, blended in display space (splat-composite.js; not with the fisheye – linear
        // there), darkened in the shadow of added models
        const splatPass = !!splatMesh && !rasterFisheye.active && viewMode !== 'wire';
        const splatFish = !!splatMesh && rasterFisheye.active && viewMode !== 'wire';   // per cube face (drawRaster)
        // the scan as the models' environment once captured (environment scan + models + environment on); not in HQ – the
        // path tracer reflects the splat volume itself, and it cannot read a cube map as its environment (ShaderMaterial)
        const scanEnvWanted = !!splatMesh?.userData.environment && extraModels.length > 0 && environment.on && SPLATS.environment.enabled && !splatMesh.loading && viewMode !== 'hq';
        const envTexture = environment.on ? (scanEnvWanted && splatEnv.ready ? splatEnv.texture : environment.texture) : null;
        if (scene.environment !== envTexture) scene.environment = envTexture;
        if (splatMesh && viewMode === 'hq') splatVolume.updateUniforms();   // clouds overlapping the splat volume (moved splats)
        if (splatMesh) {
            splatMesh.layers.set(splatPass || splatFish ? SPLAT_LAYER : 0);
            splatMesh.setDisplayOutput(splatPass || splatFish);
            splatMesh.setShadow(shadowsOn && extraModels.length ? splatShadow : null);
            splatMesh.setRenderState({ renderer, toneMapping: renderer.toneMapping, exposure: renderer.toneMappingExposure, environment: environment.on ? environment.texture : null,
                environmentIntensity: scene.environmentIntensity, environmentRotation: scene.environmentRotation, lights: [mainLight(), directionalLights().find(l => l !== mainLight() && shownInScene(l))].filter(Boolean), ambient: ambientLight });
            syncSplatLight();
        }
        // opacity map of the splats: shadow on the models, the ground shadow and own shadow of relit splats (not in Basic –
        // no shadows there)
        const splatGround = ground.enabled && environment.ground;
        const opacityWanted = !!splatMesh && !splatMesh.loading && shadowsOn && (extraModels.length > 0 || splatMesh.look.mode !== 'baked' || splatGround);
        if (!opacityWanted && splatOpacity.enabled.value) { splatOpacity.enabled.value = 0; splatOpacity.markDirty(); }
        if (post) {
            // develop: clarity relative to the whole picture, also when only a part of it is drawn (camera view offset)
            lens.setFullScale(camera.view?.enabled ? camera.view.fullHeight / camera.view.height : 1);
            // a path traced picture for a file without multisampling: the picture is antialiased already, and the 4×
            // target + its depth/stencil at the picture's size were 48 bytes per pixel (2.4 GB at 50 MP)
            lens.begin(exportSizing && viewMode === 'hq' ? 1 : 4);
        }
        if (splatPass) splatComposite.begin({ models: extraModels.length > 0, draw: !post });
        // splats cast no shadow; Basic without (another pass over the whole model)
        const contact = ground.enabled && environment.ground && rootGroup && !splatMesh && viewMode !== 'basic';
        if (contact) {
            // during an import at most every IMPORT_SHADOW_MS (like the light shadows), afterwards while parts still fade in
            const now = performance.now();
            const contactDue = !loadRender.active || now - importShadows.contactLast >= IMPORT_SHADOW_MS;
            if (loadRender.active) importShadows.contactPending = true;
            if (contactDue && (importShadows.contactPending || (contactLive && !animPlaying) || fading.size)) {
                if (loadRender.active) importShadows.contactLast = now;
                importShadows.contactPending = false;
                contactShadow.markDirty();
            }
            contactShadow.update(renderer, scene, extraModels.length ? slicer.group : rootGroup, environment.groundY, [ground.mesh]);
        }
        if (groundCaustics.enabled) groundCaustics.update({ scene, roots: [slicer.group], groundY: contact && viewMode !== 'wire' ? environment.groundY : null });
        // focus line while the camera is selected (not in the AI capture / image export); normal view: over the
        // finished raster image (below), fisheye: into every cube face (needs that face's depth buffer)
        const capture = captureRequest;   // AI capture: image without focus plane, highlight and gizmo
        captureRequest = null;
        const exportReq = exportRequest;   // image export: likewise
        exportRequest = null;
        const focusLine = !capture && !exportReq && dof.enabled && dof.showPlane && cameraSelected();
        // clouds next to splats: drawn apart and composited by distance (splat-composite.js drawClouds) – in the frame the
        // splats were painted over them
        const splatClouds = splatPass && clouds.volumes.some(v => v.mesh.visible);
        // raster ambient occlusion (ambient-occlusion.js): Default and the raster preview of HQ, normal view only (the
        // fisheye's cube faces stay without), not while parts fade in (the dither mask is not in the pre-pass)
        // nor before the first grouping after loading (its pre-pass would build every individually drawn mesh once more)
        const aoFrame = rasterAO.on && (viewMode === 'default' || viewMode === 'hq') && !rasterFisheye.active && !fading.size && !scene.overrideMaterial
            && !batcher.pending;
        // glass: also while parts are grouped anew (with the last depth); without glass in view no pass
        const materialsShown = (viewMode === 'default' || viewMode === 'hq') && !rasterFisheye.active && !fading.size && !scene.overrideMaterial;
        const glassFrame = glassRefraction.enabled && materialsShown, metalFrame = reflections.enabled && materialsShown;
        // the metal's surroundings (metal seen in the last frame), not while a model is loading
        if (metalFrame && !loadRender.active) {
            reflections.probe.update({ scene, keep: [slicer.group, lightsGroup], metals: reflections.metals, materials: [...materialManager.entries.values()].map(e => e.material),
                sceneSize: environment.modelSize || camera.position.distanceTo(controls.target), state: `${shadowInputs}|${scene.environment?.uuid}|${scene.environmentIntensity}|${lightsGroup.children.map(l => `${l.intensity}/${l.color.getHex()}`)}` });
        }
        const drawRaster = cam => {
            // fisheye with splats: this cube face first into the composite's HDR target, the splats composited over it, then
            // copied into the face
            const fishFace = splatFish && cam !== camera ? { target: renderer.getRenderTarget(), index: renderer.getActiveCubeFace() } : null;
            if (fishFace) {
                fisheyeSplats.fixedSize = fishFace.target.width;
                fisheyeSplats.begin({ models: extraModels.length > 0 });
            }
            const cloudsShown = clouds.group.visible;
            if (splatClouds && cam === camera) clouds.group.visible = false;
            // ambient occlusion: pre-pass from inside this render (same batches/LOD) when due, else the last snapshot
            // reprojected; only the main view
            const afterRender = scene.onAfterRender;
            if ((aoFrame || glassFrame || metalFrame) && cam === camera) {
                const due = !batcher.pending && rasterAO.due(camera, !batcher.enabled), orbit = camera.position.distanceTo(controls.target);
                if (aoFrame && !due) rasterAO.reuse();
                if ((aoFrame && due) || glassFrame || metalFrame) batcher.beforeDraw = c => {
                    const shown = glassFrame || metalFrame ? batcher.shown : null, glass = glassFrame && glassRefraction.find(shown), metal = metalFrame && reflections.find(shown);
                    if (metal && !reflections.probe.runs) wake('reflections');
                    if (due && (aoFrame || glass || metal)) {
                        const radius = Math.min((environment.modelSize || orbit) * RASTER.ao.radius, orbit * RASTER.ao.viewRadius);
                        rasterAO.prepare({ scene, camera: c, keep: slicer.group, radius, depthScale: orbit, depthOnly: !aoFrame });
                    }
                    const rays = { camera: c, sceneSize: environment.modelSize || orbit, ground: ground.enabled || dome.enabled ? environment.groundY : null, groundLit: environment.on && environment.background };
                    if (glass) glassRefraction.prepare({ scene, clip: slicer.group, ...rays });
                    if (metal) {
                        reflections.prepare(rays);
                        // (the frame's own render, not the passes inside it)
                        scene.onAfterRender = (r, sc, rendered, target) => { if (rendered === c && !batcher.nested) reflections.capture(target, c); };
                    }
                };
            }
            try {
                renderer.render(scene, cam);
            } finally {
                batcher.beforeDraw = null;
                rasterAO.finish();
                glassRefraction.finish();
                reflections.finish();
                scene.onAfterRender = afterRender;
            }
            clouds.group.visible = cloudsShown;
            if (viewMode === 'wire') drawWireframe(cam);
            slicer.renderCaps(renderer, scene, cam);
            if (contact) contactShadow.render(renderer, cam);
            if (groundCaustics.enabled && groundCaustics.visible) groundCaustics.render(renderer, cam);
            if (focusLine && cam !== camera) dof.renderLine(renderer, scene, [ground.material], cam);
            if (fishFace) {
                fisheyeSplats.drawSplats(scene, cam, { layer: SPLAT_LAYER, keep: slicer.group, extra: [wool.group, grass.group], splat: splatMesh });
                let faceImage = fisheyeSplats.compose(fisheyeSplats.frame.texture);
                // style "Code in space": per cube face (its own camera and depth)
                if (lens.style.codeSpace) faceImage = (codePassFish ??= new CodePass(renderer)).render(faceImage, fisheyeSplats.splats.textures[1], cam, codeGlyph(), { size: { x: fisheyeSplats.result.width, y: fisheyeSplats.result.height } });
                fisheyeSplats.copyTo(fishFace.target, fishFace.index, faceImage);
            }
        };
        const rasterize = () => {
            if (rasterFisheye.active) rasterFisheye.render(renderer, camera, drawRaster, { shadowLights: lightsGroup.children });
            else drawRaster(camera);
            rasterDrawn = frameRaster = true;
        };
        // while parts are still fading in, raster view (the path tracer does not know the mask)
        if (fading.size || !pathTracing.render(rasterize)) rasterize();
        // focus line + degree of blur over the raster image (uses its depth buffer; fisheye: already in the cube faces);
        // over the path traced image with a depth pass of its own (HQ, not with the fisheye – its cube faces would
        // replace the picture)
        if (focusLine && rasterDrawn && !rasterFisheye.active) dof.renderLine(renderer, scene, [ground.material]);
        else if (focusLine && !rasterDrawn && !rasterFisheye.active) dof.renderLine(renderer, scene, [ground.material], null, { ownDepth: true });
        if (splatPass) {
            // splats over the frame (HDR target), then out through the lens effects or the normal output path
            // path traced: object splats are in the image (volume); scans are drawn over it like in Default (splat-volume.js)
            // … and while the volume is still being baked (a splat opened in HQ) the raster splats stand in
            const splatsDrawn = rasterDrawn || !splatVolume.primary || !splatVolume.ready;
            if (splatsDrawn) splatComposite.drawSplats(scene, camera, { layer: SPLAT_LAYER, keep: slicer.group, extra: [wool.group, grass.group], splat: splatMesh, cacheKey: splatCacheKey() });
            else splatComposite.clearSplats();
            if (splatClouds && splatsDrawn) splatComposite.drawClouds(scene, camera, { clouds, keep: slicer.group, modelSize: environment.modelSize, inFrame: !rasterDrawn });
            const aoRadius = extraModels.length ? splatModelsBox().getBoundingSphere(_aoSphere).radius * 2 * SPLATS.ao.radius : 0;
            let composed = splatComposite.compose(post ? lens.target.texture : splatComposite.frame.texture, { camera, aoRadius, clouds: splatClouds && splatsDrawn });
            // style "Code in space": the surfaces as code over the composite, by its depth (code-look.js) – the splats stay kept
            if (lens.style.codeSpace && splatsDrawn) composed = (codePass ??= new CodePass(renderer)).render(composed, splatComposite.splats.textures[1], camera, codeGlyph(), { version: splatComposite.splatVersion });
            if (post) { lens.input.value = composed; lens.end(); lens.input.value = lens.target.texture; }
            else splatComposite.output(composed);
        } else if (post) lens.end();
        // splat scene with models: shadow depth map after the frame (a pass first in the frame would make the batcher
        // prepare a regrouping in its render context) – the next frame shows it
        if (splatMesh && !splatMesh.matrixWorld.equals(splatShadow.receiverMatrix)) {   // scan moved: shadow maps, environment
            splatShadow.receiverMatrix.copy(splatMesh.matrixWorld);
            splatShadow.markDirty();
            splatOpacity.markDirty();
            splatEnv.markDirty();
        }
        if (splatMesh && extraModels.length && shadowsOn && splatShadow.dirty) {
            const active = splatShadow.update({ renderer, scene, light: mainLight() ?? dirLight1, casters: extraModels.map(x => x.holder), keep: [slicer.group, grass.group], hide: [rootGroup],
                receiverBox: new THREE.Box3().setFromObject(rootGroup) });
            if (active) loadRender.force = true;
        }
        // all splats once from the light: at most every 80 ms while models are dragged
        if (opacityWanted && splatOpacity.dirty && performance.now() - splatOpacity.drawnAt > 80) {
            splatOpacity.drawnAt = performance.now();
            const active = splatOpacity.update({ renderer, scene, splat: splatMesh, light: mainLight() ?? dirLight1, receivers: extraModels.map(x => x.holder),
                splatReceives: splatMesh.look.mode !== 'baked', groundY: splatGround ? environment.groundY : null, keep: [slicer.group], hide: extraModels.map(x => x.holder) });
            if (active) loadRender.force = true;
        } else if (opacityWanted && splatOpacity.dirty) loadRender.force = true;   // throttled: another frame
        // light shafts through the splats: their opacity map along the shafts' sun (redrawn when sun, splats or the air
        // around them change), the splat pass's coverage only where it ran this frame
        const shaftLight = lens.shafts.enabled && rootGroup ? lens.volume.light : null;
        lens.volume.u.splatCover.value = splatPass && shaftLight ? 1 : 0;
        if (splatMesh && !splatMesh.loading && shaftLight) {
            const reach = shaftBounds.radius * (0.75 + 2.25 * lens.shafts.length);
            const sig = `${shaftLight.direction.toArray().map(v => v.toFixed(4))}|${shaftBounds.center.toArray().map(v => v.toPrecision(6))}|${reach.toPrecision(5)}|${splatMesh.matrixWorld.elements.join()}`;
            if (sig !== shaftOpacitySig) { shaftOpacitySig = sig; shaftOpacity.markDirty(); }
            if (shaftOpacity.dirty) {
                shaftSun.position.copy(shaftLight.direction).multiplyScalar(1000);
                shaftSun.target.position.set(0, 0, 0);
                shaftSun.updateMatrixWorld(true);
                shaftSun.target.updateMatrixWorld(true);
                const air = new THREE.Box3().setFromCenterAndSize(shaftBounds.center, new THREE.Vector3().setScalar(2 * reach));
                shaftOpacity.update({ renderer, scene, splat: splatMesh, light: shaftSun, receivers: [], splatReceives: false, receiverBox: air,
                    keep: [slicer.group], hide: extraModels.map(x => x.holder) });
                loadRender.force = true;
            }
            lens.volume.u.splatLight.value = shaftOpacity.active ? 1 : 0;
        } else lens.volume.u.splatLight.value = 0;
        if (scanEnvWanted) {
            // captured again when what it shows changes: tone curve, exposure, HDRI (holes of the scan), its intensity/rotation
            const sig = `${renderer.toneMapping}|${renderer.toneMappingExposure}|${scene.environmentIntensity}|${environment.texture?.uuid}|${scene.environmentRotation.y}`;
            if (sig !== splatEnv.signature) { splatEnv.signature = sig; splatEnv.markDirty(); }
            const drew = splatEnv.update({ scene, splat: splatMesh, layer: SPLAT_LAYER, keep: slicer.group, hide: extraModels.map(x => x.holder),
                probe: () => splatModelsBox().getCenter(new THREE.Vector3()), radius: Math.max(environment.modelSize || 0, splatModelsBox().getSize(new THREE.Vector3()).length(), 1),
                rotation: scene.environmentRotation, background: environment.texture, backgroundIntensity: environment.intensity * environment.lightBoost });
            if (drew || splatEnv.busy || splatEnv.dirty) loadRender.force = true;
        } else if (splatEnv.ready || splatEnv.phase >= 0) splatEnv.reset();
        // toon/outline lines (screen-space pass): fisheye – into each cube face with its camera, then laid over the
        // picture through the fisheye mapping like the gizmo (raster and HQ); with a style filter into its picture first
        if (lens.style.pending) renderer.setRenderTarget(lens.style.target);
        if (!rasterFisheye.active) contours.render();
        else if (contours.hasLines()) {
            rasterFisheye.render(renderer, camera, cam => contours.render(cam, { scale: rasterFisheye.faceScale(renderer) }), { overlay: true });
        }
        if (annotationPass) {
            if (!rasterFisheye.active) annotationPass.render();
            else if (annotationPass.has()) rasterFisheye.render(renderer, camera, cam => annotationPass.render(cam, { scale: rasterFisheye.faceScale(renderer) }), { overlay: true });
        }
        lens.finish();   // style filter onto the canvas (tone mapping off until the end of the frame)
        // soft transition after a change (not into captured images; no copy of a picture for a file – 4 bytes per pixel ×
        // up to 3 at up to 50 MP, the transitions are the view's)
        if (!exportSizing) screenFade.frame(!capture && !exportReq);
        else screenFade.skip();
        if (capture) {
            // read in the same task as the rendering (afterwards the canvas image is presented and discarded)
            capture(canvasEl.toDataURL('image/png'));
            updatePathTracingStatus();
            return;
        }
        if (exportReq) {
            exportReq(grabCanvas());   // in the same task as the rendering
            updatePathTracingStatus();
            return;
        }
        rayCost?.draw(camera);   // ?debug heat map over the picture (not into captures/exports above)
        highlighter.render();
        lightHelper.update(selection?.kind === 'light' && transformer?.object ? selection.object : null, lightSize);
        updateCameraDirty();   // active camera: "(not saved)" once the view differs from it
        cameraMarkers.update(selection?.kind === 'camera' || selection?.kind === 'view' || selection?.kind === 'views' ? cameraViews.filter(v => v !== activeView) : [], { aspect: camera.aspect, size: environment.modelSize });
        skeletonView.update();
        // gizmo (and skeleton) on top of everything
        const overlay = transformer?.object || skeletonView.visible || cameraMarkers.object.visible;
        if (overlay && rasterFisheye.active) {
            rasterFisheye.render(renderer, camera, cam => renderer.render(overlayScene, cam), { overlay: true });
        } else if (overlay) {
            const autoClear = renderer.autoClear;
            renderer.autoClear = false;
            renderer.clearDepth();
            renderer.render(overlayScene, camera);
            renderer.autoClear = autoClear;
        }
        prepare.shown = false;   // the blocking frame is done
        checkOptimizeWait();
        updatePathTracingStatus();
        loadRender.cost = loadRender.active ? performance.now() - frameStart : 0;
        debugStats?.frame(performance.now() - frameStart, { triangles: renderer.info.render.triangles - frameInfo.triangles, drawCalls: renderer.info.render.drawCalls - frameInfo.drawCalls });
        // the preloader goes once frames really draw (pipelines compiled – until then a frame draws nothing and the page
        // showed flat dark between preloader and picture); at the latest 4 s after the first frame
        if (!preloaderGone) {
            preloaderStart ??= performance.now();
            preloaderFrames = renderer.info.render.drawCalls - frameInfo.drawCalls > 0 ? preloaderFrames + 1 : 0;
            if (preloaderFrames >= 2 || performance.now() - preloaderStart > 4000) { preloaderGone = true; hidePreloader(); }
        }
        settleCheck();
    }
    // three.js' frame buffer target of this canvas (output pass: tone mapping, colour space – kept per canvas in the internal
    // map `_frameBufferTargets` of r187, check at updates): 4× multisampled with antialias, at the canvas' size. A path
    // traced picture for a file needs no multisampling – with its depth/stencil 48 bytes per pixel, 2.4 GB at 50 MP
    const frameBufferTarget = () => renderer._frameBufferTargets?.get(canvasTarget) ?? null;
    let frameRaster = false;   // this frame drew the raster view (its batches and occlusion count for settling)
    const HQ_PROGRESS = new Set(['bvh', 'compiling', 'preview', 'motion', 'rendering', 'denoise-loading', 'denoising']);
    // frozen once nothing has changed for QUIET_FRAMES frames and QUIET_MS (wake() starts over) – nothing
    // loading, fading, moving, playing, compiling or baking, the HQ picture of the owner done (another player's HQ: its
    // picture stays or the raster view until it gets the engine)
    function settleCheck() {
        const busy = busyReason();
        const now = performance.now();
        if (busy) { rest.quiet = 0; rest.why = busy; return; }
        if (rest.quiet++ === 0) rest.since = now;
        if (!rest.frozen && rest.quiet >= QUIET_FRAMES && now - rest.since >= QUIET_MS) { rest.frozen = true; toUi.settled?.(); }
    }
    // what keeps the picture changing (null: settled) – hq false: the path tracer does not count (a raster image of the view)
    function busyReason({ hq = true } = {}) {
        // HQ: only while its picture develops (not waiting for a scene, queued behind another player, suspended, failed) –
        // or its last picture still coming back from the HQ accelerator
        // (a finished picture waiting for scene data – status.pending – changes nothing until that data wakes the player)
        const hqStatus = hq && viewMode === 'hq' && pathTracing.enabled && pathTracing.owner ? pathTracing.getStatus() : null;
        const hqBusy = hqStatus && ((HQ_PROGRESS.has(hqStatus.phase) && !hqStatus.pending) || !!getAccelerator()?.busy);
        return hqBusy ? 'hq' : imports.loading ? 'loading' : loadRender.active ? 'import' : fading.size ? 'fading' : grass.fading ? 'grass'
            : flight ? 'flight' : animPlaying || poseBlend ? 'animation' : exploder.anim ? 'explode' : splatSpin.active && viewMode !== 'hq' ? 'spin'
            : lens.style.animated ? 'style' : splatMesh?.reveal?.active ? 'reveal'
            : !preloaderGone ? 'preloader' : optimizeWait ? 'optimize' : frameRaster && (!batcher.synced || batcher.pending) ? 'batcher'
            : graphApplier.pending.size || graphApplier.waiting.size || graphApplier.baking.size || graphApplier.previewing ? 'bake' : screenFade.active ? 'transition'
            : pathTracing._dragging ? 'drag' : hq && viewMode === 'hq' && lens.beams.busy ? 'beams' : frameRaster && rasterAO.on && rasterAO.dirty ? 'ao' : splatEnv.busy ? 'splats' : clouds.busy ? 'clouds' : null;
    }
    // until the raster picture is settled (fades, flights, baking done – a few frames in a row), at most maxMs
    async function rasterSettled(maxMs = 5000) {
        const until = performance.now() + maxMs;
        for (let calm = 0; calm < 3 && performance.now() < until;) {
            await nextFrame();
            calm = busyReason({ hq: false }) ? 0 : calm + 1;
        }
    }
    // the renderer's counters cover every player drawn in this tick: this player's share is the difference
    const frameInfo = { drawCalls: 0, triangles: 0 };
    // one frame of this player (runtime.js calls it in the page's render loop, with this player current); a style filter
    // switches the renderer's tone mapping off for the rest of its frame – back on before anything else
    player.frame = () => {
        frameInfo.drawCalls = renderer.info.render.drawCalls;
        frameInfo.triangles = renderer.info.render.triangles;
        try {
            renderFrame();
        } finally {
            rest.once = false;
            lens.restoreToneMapping();
        }
        // the canvas drawn: whoever takes its picture (the remote engine's video – right after drawing, in the same task)
        if (renderer.info.render.drawCalls > frameInfo.drawCalls) toUi.frameDone?.();
    };
    // this player's path tracer media again when it becomes the current one (the uniforms are the page's)
    player.refreshMedia = () => {
        clouds.showMedia?.();
        if (gridVolumes.active) gridVolumes.showMedia?.();
        if (splatMesh) splatVolume.updateUniforms();
    };
    // working with this player's interface (panels, keys): its values in the page's shared state before any handler
    // writes them (several players – runtime.js usePlayer; nothing to do for a single one)
    if (playerEl) {
        for (const type of ['pointerdown', 'keydown', 'input', 'change', 'wheel', 'drop']) {
            playerEl.addEventListener(type, () => { usePlayer(player); wake('input'); }, { capture: true, passive: true, signal: life.signal });
        }
        // hovering wakes too (highlights) – not a player whose HQ picture stays while another player has the engine
        for (const type of ['pointermove', 'dragover']) {
            playerEl.addEventListener(type, () => { if (!keepsPicture()) wake('hover'); }, { capture: true, passive: true, signal: life.signal });
        }
        // out of sight: no frames; HQ goes to a player that can be seen (pathtracer.js)
        if (!pageScope && typeof IntersectionObserver !== 'undefined') {
            const sight = new IntersectionObserver(entries => {
                const visible = entries[entries.length - 1].isIntersecting;
                if (visible === rest.visible) return;
                rest.visible = visible;
                pathTracing.setVisible(visible);
            }, { rootMargin: '100px' });
            sight.observe(playerEl);
            life.onEnd(() => sight.disconnect());
        }
    }
    addPlayer(player);

    // --- Distributed rendering (notes/distributed.md) ---
    // ?render-client[=name]: this page is a render client (status page, renders buckets for a master); otherwise this page
    // is a master that knows the clients from their heartbeat – tabs of this browser (BroadcastChannel) and computers in the
    // network paired by code (WebRTC, rtc.js) in one hub
    function initDistributed() {
        if (!APP_MODE) return;   // distributed rendering: the app only (client tabs, pairing links, the page's URL)
        const param = new URLSearchParams(location.search).get('render-client');
        // the render manager's page (RINDR-Render.exe --manager): it brokers render nodes, renders nothing itself (also
        // without path tracing)
        if (new URLSearchParams(location.search).has('manager') && nativeHost()) {
            initManager().catch(err => console.error('[Manager]', err));
            return;
        }
        if (!pathTracing.supported) return;
        if (param !== null) {
            initRenderClient(param);
            return;
        }
        createRenderMaster();
        if ('BroadcastChannel' in window) distHub.add(dist.localTransport());
        distFarm = dist.createFarm({ add: transport => distHub.add(transport), onChange: () => distChanged() });
    }
    // a player's master on demand: its first render over the render manager (the app has one from the start)
    let masterLoading = null;
    function ensureRenderMaster() {
        if (renderMaster) return Promise.resolve(renderMaster);
        return (masterLoading ??= (async () => {
            dist ??= await loadDistributed();
            if (!renderMaster) createRenderMaster();
            return renderMaster;
        })());
    }
    // The render manager's page (notes/distributed.md "Render manager"; distributed/manager-page.js): it brokers the render
    // nodes its program finds to the viewers that connect – the view itself is not needed
    async function initManager() {
        const { startManager } = await import('./distributed/manager-page.js');
        hidePreloader();
        await startManager({ name: t('setup.distributed.renderComputer') });   // (its panel covers the empty view)
    }
    function saveDistSettings() {
        try { localStorage.setItem('rindr.distributed', JSON.stringify(distSettings)); } catch { /* private mode */ }
    }
    // buckets in progress for the labels
    const distPending = () => (renderMaster?.job && !renderMaster.job.finished ? [...renderMaster.job.pending.values()] : []);
    // the buckets being rendered as plain data for the interface (ui/bucket-labels.js – here or on a remote UI)
    const distBuckets = () => ({
        width: distDisplay.width, height: distDisplay.height,
        pending: distPending().map(({ bucket: { x, y, w, h }, color, name, progress }) => ({ x, y, w, h, color, name, progress: Math.round((progress || 0) * 100) / 100 })),
    });
    let distChangeQueued = false;
    function distChanged() {
        if (distChangeQueued) return;
        distChangeQueued = true;
        requestAnimationFrame(() => { distChangeQueued = false; toUi.dist(); });
    }
    // one distributed job with `samples` at size() = { w, h } – resolves with the assembled linear image { data (Float32 RGBA,
    // rows top to bottom), width, height }, rejects with an AbortError when cancelled (✕ bottom left, window resized)
    let distJob = null;
    // options: { matte, keepScene } (RenderMaster.start)
    function runDistributedJob(size, samples, preview, options = {}) {
        if (!renderMaster || !rootGroup || renderMaster.running) return Promise.reject(new Error(t('setup.distributed.busy')));
        return new Promise((resolve, reject) => {
            distJob = { resolve, reject };
            const { w, h } = size();
            startDistributed(w, h, samples, preview, options);
        });
    }
    // the render window's job in progress (distributed: distRender – also between its jobs, while a pass is denoised; local:
    // renderJob) cancelled like with ✕ – back to the view before
    let distRender = null;   // { cancelled } while renderDistributedImage runs
    function cancelRendering() {
        if (distRender) {
            distRender.cancelled = true;
            if (renderMaster?.running) cancelDistributed();
        }
        if (renderJob) renderJob.cancelled = true;
    }
    // Esc cancels rendering like the ✕ (user's wish) – before the other Esc actions (deselect …); an open window or dialog
    // takes the Esc first (their own capture listeners)
    window.addEventListener('keydown', e => {
        if (e.key !== 'Escape' || e.repeat || dialogOpen() || !ownsEvent(e)) return;
        if (distRender || renderJob) cancelRendering();
        else if (renderMaster?.running) cancelDistributed();
        else if (distDisplay?.active) endDistributedView();
        else return;
        e.stopPropagation();
        e.preventDefault();
    }, { capture: true, signal: life.signal });
    // Render window, distributed: the buckets at the export size (path tracer resolution), the result injected into this
    // computer's path tracer as its finished image → denoiser, upscaler, lens effects, style filter as for an own render →
    // the canvas as the file. Started from HQ (e.g. few samples to look, then the render with many – user: no jump into the
    // raster look) its image stays behind the buckets still missing and comes back when cancelled.
    // Transparent PNG: two distributed passes like the local export (exportPasses) – in front of black, then grey (job.matte:
    // every worker sets the plain background for its buckets); the clients keep the scene for the second pass (keepScene),
    // the first pass' picture shows behind its missing buckets. Each pass is injected and denoised here, captured, then
    // composeMatte as locally; afterwards the view's HQ image comes back (or the mode it started from).
    function renderDistributedImage(...args) { return withEngine(() => renderDistributedImageNow(...args)); }
    let passMix = null;       // the mix receiving a running job's passes
    function renderLightPasses(...args) { return withEngine(() => renderLightPassesNow(...args)); }
    // one raster frame of the view (fisheye included) into the bucket display's HDR target
    function drawDistPreview(target) {
        renderer.setRenderTarget(target);
        if (rasterFisheye.active) rasterFisheye.render(renderer, camera, cam => renderer.render(scene, cam));
        else renderer.render(scene, camera);
        renderer.setRenderTarget(null);
    }
    // preview: the HQ image to show behind the buckets still missing ({ data, width, height } – BucketDisplay.begin);
    // without, one raster frame of the view (drawDistPreview)
    function startDistributed(fullW, fullH, samples, preview, options = {}) {
        if (!renderMaster || !rootGroup || renderMaster.running) return;
        const size = { x: fullW, y: fullH };
        setSetupOpen(false);
        controls.enabled = false;   // the buckets follow the camera of the start
        distLastResult = null;
        // the render loop pauses its scene drawing during the job: parts still fading in (dither mask) are finished now –
        // the preview would keep their half-transparent pattern; the progress display of a pending regrouping goes too
        for (const mesh of fading.keys()) delete mesh.userData.fade;
        fading.clear();
        hideProgress();
        // the view of the start, behind the buckets still missing
        distDisplay.begin(size.x, size.y, preview || drawDistPreview);
        renderMaster.start({ fullW: size.x, fullH: size.y, samples, bucketSize: distSettings.bucket, ...options });
    }
    function cancelDistributed() {
        renderMaster?.cancel();
        endDistributedView();
        distJob?.reject(new DOMException('Distributed rendering cancelled', 'AbortError'));
        distJob = null;
    }
    function endDistributedView() {
        distDisplay?.end();
        toUi.buckets(null);
        controls.enabled = true;
        loadRender.force = true;
        toUi.hq.endDistributed();   // the path tracing status takes the panel back
        distChanged();
    }
    // the round ✕ of the status bottom left: cancels the distributed job – once it is done, it closes its picture; a render
    // job of the render window; otherwise path tracing (back to the view before)
    function statusCancel() {
        if (renderMaster?.running) cancelDistributed();
        else if (distDisplay?.active) endDistributedView();
        else if (distRender || renderJob) cancelRendering();          // render window (distributed between its jobs, local): cancel (mode back)
        else if (viewMode === 'hq') setViewMode(modeBeforeHq);         // path tracing: stop, back to the view before
    }
    function updateDistStatus() {
        const job = renderMaster?.job;
        if (!job) return;
        const running = renderMaster.running;
        toUi.hq.distributed({
            running,
            done: job.done,
            total: job.total,
            workers: new Set([...job.pending.values()].map(p => p.client)).size,
            elapsedMs: (running ? performance.now() : job.t0 + (job.ms || 0)) - job.t0,
            localOnly: !!job.localOnly,
            lastResult: distLastResult || '',
            distPass: distPass ? { n: distPass.n, total: distPass.total } : null,
            transfers: running ? renderMaster.list().filter(c => c.transfer).map(c => ({ name: c.name, color: c.color, sent: c.transfer.sent, total: c.transfer.total })) : [],
        });
    }

    // --- Instances (duplicate.js): Shift + gizmo drag (move, rotate, scale) copies the part/assembly as an instance and
    // drags the copy – the original stays. One undo step with the drag. Parts and assemblies, also several at once; not whole
    // models or splats. Like instances in MAX: geometry and modifiers shared – the UV mapping is linked within an instance
    // family until "make unique" – the material belongs to each object (user: "instances can have different materials").
    let shiftHeld = false;
    window.addEventListener('keydown', e => { if (e.key === 'Shift') shiftHeld = true; }, { signal: life.signal });
    window.addEventListener('keyup', e => { if (e.key === 'Shift') shiftHeld = false; }, { signal: life.signal });
    window.addEventListener('blur', () => { shiftHeld = false; }, { signal: life.signal });
    canvasEl.addEventListener('pointerdown', e => { shiftHeld = e.shiftKey; }, { capture: true, signal: life.signal });   // the drag's own modifier
    let pendingInstances = null;   // blocks made by the drag in progress
    if (transformer) transformer.onBeforeDrag = (object, kind) => {
        if (!shiftHeld || (kind !== 'node' && kind !== 'selection')) return null;
        const groups = kind === 'node' ? [object] : object.members;
        if (!groups.every(g => g.isGroup && !holdsSplat(g))) return null;
        // the Scene Graph is rebuilt when the drag ends: rebuilt now it would re-resolve the selection and re-attach the
        // gizmo in the middle of the drag (multi-selection: with a half-built selection object)
        const blocks = createInstances(groups, null, { tree: false });
        if (!blocks.length) return null;
        pendingInstances = { blocks, kind };
        if (kind === 'node') return blocks[0].top;
        const tops = blocks.map(b => b.top);
        return { ...object, members: tops, meshes: blocks.flatMap(b => b.meshes), traverse: fn => tops.forEach(o => o.traverse(fn)) };
    };
    // the model a node group belongs to, as the arrays duplicate.js works on
    function instanceModel(group) {
        for (const rm of runtimeModels()) {
            const index = rm.nodeGroups.indexOf(group);
            if (index < 0) continue;
            const content = rm.main ? primaryContent : extraModels.find(x => x.id === rm.id)?.content;
            if (!content) return null;
            return { rm, index, model: { root: rm.root, nodeGroups: rm.nodeGroups, meshes: rm.meshes, importNodes: content.importNodes, partCounts: content.partCounts } };
        }
        return null;
    }
    function createInstances(groups, tags = null, { tree = true } = {}) {
        const blocks = [];
        groups.forEach((g, k) => {
            const found = instanceModel(g);
            if (!found) return;
            const root = found.rm.root;
            const list = root.userData.duplicates ??= [];
            const tag = tags?.[k] ?? `i${root.userData.dupSeq = (root.userData.dupSeq || 0) + 1}`;
            const block = duplicateNode(found.model, found.index, tag);
            list.push({ of: found.index, tag });
            blocks.push(Object.assign(block, { root, model: found.model }));
        });
        if (blocks.length) instancesChanged(blocks.map(b => b.top), { tree });
        return blocks;
    }
    function removeInstances(blocks) {
        for (const b of [...blocks].reverse()) {
            removeDuplicate(b.model, b);
            b.root.userData.duplicates.pop();
        }
        instancesChanged([]);
    }
    // groups and meshes added/removed: Scene Graph, explosion, path tracer, edges, special materials (grass blades, wool,
    // clouds of the copies – otherwise found only with the next material change: in HQ by chance, never in Standard), shadows,
    // mappings of the new copies
    function instancesChanged(tops, { tree = true } = {}) {
        meshIndex.list = null;   // allModelMeshes() again
        exploder.refresh();
        if (tree) refreshSceneGraph();
        invalidatePathTracing();
        updatePathTracingScene();
        edges.invalidate();
        clouds.invalidate();
        wool.invalidate();
        grass.invalidate();
        hair.invalidate();
        markShadowsDirty();
        contactShadow.markDirty();
        for (const g of tops) if (uvMapper.effective(g).mapping) uvMapper.apply(g);
        loadRender.force = true;
    }
    // drag done: one undo step (instances + where they were dragged), the copies selected
    function recordInstances({ blocks, kind }, after) {
        const tags = blocks.map(b => b.tag), sources = blocks.map(b => b.model.nodeGroups[b.of]);
        let current = blocks;
        refreshSceneGraph();   // deferred from the drag start (onBeforeDrag)
        const select = list => {
            if (kind === 'node') { const e = sceneGraph.entryForObject(list[0].top); sceneGraph.select(e || null); }
            else sceneGraph.selectObjects(list.map(b => b.top));
        };
        select(current);
        pathTracing.updateTransforms();
        history.record({
            label: t('viewer.undo.instance', { count: blocks.length }),
            undo: () => { removeInstances(current); sceneGraph.selectObjects(sources); },
            redo: () => {
                current = createInstances(sources, tags);
                const target = kind === 'node' ? current[0].top : { members: current.map(b => b.top) };
                restoreTransform(target, kind, after);
                pathTracing.updateTransforms();
                select(current);
            },
        });
    }
    // linked groups of a group's instance family (itself included) – the same node in every linked copy
    function linkedGroups(group) {
        if (!isLinked(group)) return [group];
        const all = runtimeModels().flatMap(rm => rm.nodeGroups);
        return linkedMembers([group], all);
    }
    function instanceInfo(entry) {
        const g = entry?.object;
        if (!g?.isGroup || !(entry.kind === 'node')) return null;
        const family = familyOf(g);
        const all = runtimeModels().flatMap(rm => rm.nodeGroups);
        const members = all.filter(o => familyOf(o) === family);
        if (members.length < 2) return null;
        const linked = isLinked(g) ? members.filter(isLinked).length : 0;
        return { name: family.name || t('sceneGraph.unnamed'), count: members.length, linked, unique: !isLinked(g) };
    }
    function makeInstanceUnique(entry) {
        const changed = makeUnique(entry.object);
        if (!changed.length) return;
        const apply = on => { for (const o of changed) { if (on) o.userData.unique = true; else delete o.userData.unique; } showProperties(); };
        showProperties();
        history.record({ label: t('viewer.undo.makeUnique'), undo: () => apply(false), redo: () => apply(true) });
    }
    /**
     * Instances of a model's state: the blocks again in their order (same tags → same keys), then "made unique". Blocks
     * already there go first (back to the file's structure). content: { nodes, partCounts } while a model is being built.
     */
    function replayInstances(rm, list = [], unique = [], content = null) {
        const root = rm.root;
        const c = content ? { importNodes: content.nodes, partCounts: content.partCounts }
            : rm.main ? primaryContent : extraModels.find(x => x.id === rm.id)?.content;
        if (!c) return;
        const model = { root, nodeGroups: rm.nodeGroups, meshes: rm.meshes, importNodes: c.importNodes, partCounts: c.partCounts };
        const base = root.userData.base;
        if (base && (model.importNodes.length > base.nodes || model.meshes.length > base.meshes)) {
            for (const ch of model.meshes.splice(base.meshes)) { ch.removeFromParent(); ch.dispatchEvent({ type: 'dispose' }); }
            for (const g of model.nodeGroups.splice(base.nodes)) g.removeFromParent();
            model.importNodes.length = base.nodes;
            model.partCounts.length = base.nodes;
        }
        root.userData.duplicates = [];
        let seq = 0;
        for (const { of, tag } of list) {
            if (!model.nodeGroups[of]) continue;
            duplicateNode(model, of, tag);
            root.userData.duplicates.push({ of, tag });
            seq = Math.max(seq, Number(String(tag).replace(/\D/g, '')) || 0);
        }
        root.userData.dupSeq = seq;
        for (const i of unique) if (model.nodeGroups[i]) makeUnique(model.nodeGroups[i]);
        if (!content) instancesChanged(model.nodeGroups.slice(base?.nodes ?? model.nodeGroups.length));
    }

    // --- The end of the player (<rindr-player>.dispose(), notes/player.md "Releasing a player") ---
    // Never on its own: an element taken out of the page may be put back (frameworks move them).
    debugApi.dispose = () => (disposing ??= release());
    async function release() {
        // running work ends as if cancelled by the user – it needs frames for that, so the player stays in the loop meanwhile
        dialogs.endDialogs(layerFor(host));
        imports.stop();
        remoteAbort?.abort();
        cancelRendering();
        materialThumbs?.stop();
        graphApplier.stop();
        const until = performance.now() + 15_000;
        while ((imports.loading || opening.size || renderJob || distRender || exportRequest || captureRequest
            || materialThumbs?.busy || graphApplier.baking.size) && performance.now() < until) {
            wake('dispose');
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        // (the systems free page-wide state: with this player current, like everything outside its frames)
        usePlayer(player);
        clearModel();
        life.end();
        renderMaster?.dispose();
        quadMenu?.close();
        viewModeBar?._closeMenu();
        endPicker(layerFor(host));
        forgetWindows(layerFor(host));
        controls.dispose();
        transformer?.controls?.dispose?.();
        for (const system of [edges, wool, clouds, gridVolumes, batcher, basicView, displacer, screenFade]) system.dispose?.();
        forgetOverrideGroups(scene);
        pathTracing.dispose();
        const textures = new Set([environment.texture, studioTexture]);
        const running = environment.pending;
        for (const texture of textures) releaseEnvironment(texture);
        running?.then(() => { if (!textures.has(environment.texture)) releaseEnvironment(environment.texture); });   // (an HDRI still on its way)
        releaseGpu([scene, overlayScene, materialManager.entries, rasterAO, glassRefraction, groundCaustics, reflections, lens, slicer, splatShadow, splatOpacity, splatEnv, splatVolume, shaftOpacity,
            vignette, ground, dome, codeBackground, contactShadow, clouds, gridVolumes, wool, grass, hair, edges, hdriService, highlighter,
            contours, rasterFisheye, lightHelper, cameraMarkers, graphApplier, uvMapper, displacer, splatComposite, fisheyeSplats,
            annotationPass, materialThumbs, skeletonView, batcher, clayMaterial, uvMaterial, wireMaterial],
        { skip: [renderer, camera, pathTracing, environment, materialManager, history] });
        // three.js keeps the light and the mesh it drew last: without their way back to this player
        for (const system of [wool, grass, hair, clouds, edges, gridVolumes]) {
            for (const key of Object.keys(system)) if (typeof system[key] === 'function') system[key] = null;
        }
        scene.traverse(o => { o.userData = {}; });
        scene.clear();
        canvasEl.remove();
        removePlayer(player);
        forgetOwner(player);
        history.clear();
    }

    return debugApi;
}
