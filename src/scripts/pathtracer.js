// Path tracing view based on the WebGPU path tracer of three-gpu-pathtracer
// (https://github.com/gkjohnson/three-gpu-pathtracer, cf. example/denoise.js):
//  - Motion (mouse pressed / zoom): path tracing continues heavily reduced (motion: low resolution,
//    few bounces, every frame anew) or – motion.enabled = false – raster preview
//  - Object editing (gizmo, focus slider): raster preview (BVH/camera parameters change)
//  - Standing still: accumulate samples up to maxSamples, then denoise once with OIDN (AI, oidn-webgpu)
//  - optional FSR upscaling, so rendering can run at reduced resolution
// The BVHs of the geometries are built in advance, in parallel, in the STEP workers (geometry.boundsTree).
// The path tracer, OIDN and the upscaler (~120 KB) are not in the start bundle: load() imports them – the
// viewer calls it when idle after the start (preload), setScene() waits for it at the latest. Until then
// the settings (samples, resolution, …) are only stored.
// Responsiveness: large kernels (megakernel) are compiled asynchronously (_installAsyncCompile); the environment's
// importance-sampling table the library builds on the GPU.
import {
    BufferAttribute, BufferGeometry, ExternalTexture, GPUTimer, HalfFloatType, Matrix4, Mesh, MeshStandardNodeMaterial, PerspectiveCamera, RenderTarget, Scene, Vector2, Vector3,
} from 'three/webgpu';
import { PATHTRACING } from './config.js';   // defaults (samples, resolution, bounces, …)
import { KuwaharaFilter } from './kuwahara.js';
import { MotionDenoiser } from './motion-denoise.js';
import { MotionUpscaler } from './motion-upscale.js';
import { FsrUpscale } from './fsr-upscale.js';
import { ImageFade } from './image-fade.js';
import { fisheyeParams } from './fisheye.js';
import { PT_MOTION } from './pt-motion.js';
import { environmentIrradiance, EnvironmentSum, fireflyClamp, lampLight } from './firefly-clamp.js';
import { setTextureLodCamera } from './texture-lod.js';
import { GLASS_SHADOW } from './glass-shadow.js';
import { CAUSTICS } from './caustics.js';
import { EmitterTable, EMITTERS } from './emitters.js';
import { t } from './i18n.js';
import { debugLog } from './log.js';
import { setBucketRegion } from './distributed/bucket.js';
import { renderLocalTiles } from './distributed/local-tiles.js';
import { bucketEdge, checkedGpuWork, denoisePlan, limitWholeDenoise, maybeOutOfMemory, pacedEdge, renderMemory } from './render-memory.js';
import { denoiseWindowed } from './denoise-tiles.js';
import { keptFile } from './kept-file.js';
import { PASS_BYTES_PER_PIXEL, preparePassBuffer, setPassesEnabled, readPasses } from './light-passes.js';
import { kernelFeatures } from './kernel-features.js';
import { SAMPLE_DISPATCHED_FLAG } from 'three-gpu-pathtracer/src/webgpu/constants.js';
import { AdaptiveSampler, ADAPTIVE, setAdaptiveHandler } from './adaptive-sampling.js';
import { getAccelerator } from './runtime.js';


const GLASS_FRINGE_SPREAD = 0.3;   // glass shadow colour fringe 1 = IOR ±15 % from red to blue (real glass ~1 %)
// paths per dispatch while orbiting: the whole image in one tile (the GPU time is kept by the resolution, _adapt);
// _renderPathTraced lowers it to the image's pixels – one sample per update
const MOTION_FRAME_BUDGET = 2 ** 30;
const _size = new Vector2();
// an opaque area light is shown (scene-lights.js `opaque` – kernel feature 'lamps', rindr-opaque-lights)
const opaqueLamps = scene => {
    let found = false;
    scene?.traverseVisible(o => { found ||= !!(o.isRectAreaLight && o.userData?.rindr?.opaque); });
    return found;
};
const _adaptiveSize = new Vector2();


// One path tracing engine per page (notes/player.md, stage 3): the library's path tracer with the scene's buffers, the
// denoisers, upscalers and image filters, the kernels and the hooks into the renderer's backend exist once – they are
// large (buffers at the size of the view, the denoiser's network) and the kernels compile once. The view of the player
// showing HQ owns it (claim); every other view waits (not ready, its settings kept) and sets its scene again once it
// owns the engine again. A single player (the app) owns it from its first load() on.
const engine = {
    owner: null,
    queue: [],       // views waiting for it (players in HQ: one after the other, in the order of the page)
    hooked: false,   // backend hooks installed (_installAsyncCompile, _installTimestamps)
    minSamples: 0,   // the library's minSamples (the owners' first-sample tricks set it to 0 for a frame)
    // the engine's parts – a view sees them only while it owns the engine (OWNED)
    pathTracer: null, denoiser: null, upscaler: null, kuwahara: null, motionDenoiser: null, motionUpscaler: null,
    guides: null, denoiseGuides: null, imageFade: null, adaptiveSampler: null, _imageChain: null,
    // its state – the same for every view (SHARED): loading, compiles, timing, kernels per scene data, denoiser progress
    _loading: null, _tracing: false, _compiling: 0, _compiled: false, _ownCompile: null, _compileJobs: new Set(),
    _tsPending: false, _motionReady: false, _denoisePrep: null, _denoiseSize: null, _packPipeline: null, _caustics: null, _envSum: null, _emptied: null, denoiseProgress: 0, denoiseLoading: false,
};
const OWNED = ['pathTracer', 'denoiser', 'upscaler', 'kuwahara', 'motionDenoiser', 'motionUpscaler', 'guides', 'denoiseGuides',
    'imageFade', 'adaptiveSampler', '_imageChain'];
const isWeights = buffer => { const [a, b] = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength)); return a === 0xD7 && b === 0x41; };   // (TZA)
const SHARED = ['_loading', '_loadDenoiser', '_GuideKernel', '_tracing', '_compiling', '_compileStart', '_compiled', '_ownCompile',
    '_compileJobs', '_skips', '_skipFailed', '_lastSkips', '_tsPending', '_timestamps', '_timings', '_megakernel', '_denoisePrep', '_motionPrep',
    '_motionReady', '_caustics', '_causticsLib', '_causticsLoad', '_emitters', '_emittersVersion', '_envSum', '_helpers', 'denoiseProgress',
    'denoiseLoading'];

// the engine without a player: a scene of one tiny triangle instead of the last player's
async function emptyEngine() {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array([0, 0, 0, 1e-3, 0, 0, 0, 1e-3, 0]), 3));
    geometry.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
    geometry.setAttribute('uv', new BufferAttribute(new Float32Array(6), 2));
    geometry.setIndex([0, 1, 2]);
    const scene = new Scene();
    scene.add(new Mesh(geometry, new MeshStandardNodeMaterial()));
    await engine.pathTracer.setScene(scene, new PerspectiveCamera());
}

export class PathTracingView {
    constructor(renderer, { denoiseWeightsUrl }) {
        this.renderer = renderer;
        // The path tracer needs compute shaders -> only with a real WebGPU backend
        this.supported = Boolean(renderer.backend?.isWebGPUBackend);
        this.enabled = this.supported && PATHTRACING.enabled;
        this.ready = false;
        this.building = false;

        this.bounces = PATHTRACING.bounces;   // bounces when standing still
        this.refractionBounces = PATHTRACING.refractionBounces;   // refractions on top of them (pt-motion.js)
        // firefly clamp of indirect light: 'auto' (from the scene's light), 'fixed' (the library's 10), 'off' (firefly-clamp.js)
        this.fireflyClamp = PATHTRACING.fireflyClamp;
        // texture filtering by ray cones (texture-lod.js): mip level per hit instead of full resolution
        this.textureLod = PATHTRACING.textureLod;
        this._lamps = null;             // light of lamps + glowing materials at the model (lampLight), null = measure again
        this._sceneCenter = new Vector3();
        this.interacting = false;       // camera is being moved -> rasterizer instead of path tracing
        this._pendingCameraUpdate = false;
        this.backgroundFollowsCamera = false;   // background rotation is tied to the camera (vignette)
        this._dragging = false;
        this.error = null;              // GPU error of the current scene -> no path tracing
        this.suspended = false;         // e.g. section view active (the path tracer knows no clipping)
        // scene data still on its way that changes the HQ picture once it arrives (viewer.js hqPending: rounded edges from
        // their workers) – () => reason | null. A finished picture is not "done" meanwhile (status, exports, KI wait for it)
        this.pendingData = null;
        this._lastCount = 0;

        // path tracing while orbiting (reduced), settings see config.js
        this.motion = { ...PATHTRACING.motion };
        this._motion = null;            // active: { saved: { renderScale, bounces, minSamples }, end }

        this.denoiseEnabled = PATHTRACING.denoise;
        this.upscaleEnabled = PATHTRACING.upscale;
        // HiDPI screens (device pixel ratio > 1): traced at the CSS pixel size and upscaled unless `hidpi` (a 2× screen
        // has four times the pixels – the path tracer was that much slower for little gain); exports set
        // `fullResolution` for the picture they render (viewer.js applyExportScale)
        this.hidpi = PATHTRACING.hidpi;
        this.fullResolution = false;
        // a picture for a file at its own size is on the canvas (viewer.js applyExportScale – not the view's size): no
        // image filter or fade while it refines (memory and time at up to 50 MP; seen only scaled down), its denoise holds
        // the frames (holdsFrame)
        this.exportPicture = false;
        this._heldDenoise = false;      // the frames are held for its denoise (holdsFrame)
        // … its samples with more GPU time per frame, drawn only every exportShowMs (tracesOnly; 0 = every frame)
        this.exportFrameMs = PATHTRACING.exportFrameMs;
        this.exportShowMs = PATHTRACING.exportShowMs;
        this._shownAt = 0;              // last frame that drew a picture for a file (tracesOnly)
        this._restartAt = 0;            // time of the last restart
        this._inFlight = 0;             // its frames whose GPU work is not done yet (tracesOnly)
        this._untracked = false;        // … the last one drawn, not counted yet
        this._denoiseQueued = null;     // the output texture whose denoise the next (held) frame starts
        // adaptive sampling (adaptive-sampling.js): samples per pixel until its noise is below the threshold; noise map
        // = where they went (display only)
        this.adaptive = { ...PATHTRACING.adaptive };
        this._noiseMap = false;
        this._adaptiveTask = null;      // state of the current render (the render task's, see _adaptiveCycle)
        // engine (OWNED, SHARED): pathTracer, denoiser … created by load(); denoiseProgress 0..1 of the OIDN tiles,
        // denoiseLoading while network/weights load
        this._denoiseWeightsUrl = denoiseWeightsUrl;
        // settings until the path tracer exists
        this._settings = { renderScale: PATHTRACING.renderScale, maxSamples: PATHTRACING.maxSamples,
            filterGlossyFactor: PATHTRACING.filterGlossyFactor, sharpness: PATHTRACING.sharpness };
        // engine state: _tracing = inside a path tracer call from render() (async compile applies), _compiling = pipelines
        // being compiled asynchronously, _compiled = a compile finished -> restart (the skipped dispatches counted as samples)
        this._injected = -1;            // restart count of an injected picture (injectImage) – no kernel needed for it
        this.holdKernel = false;        // a render job's picture comes as buckets (viewer): the view traces nothing until
                                        // it is injected – no kernel compiled when this computer does not render along
        this.yieldTo = null;            // () => true: other GPU work waits (material previews, node graph bakes – viewer):
                                        // the frame shows the picture without a sample (_renderPathTraced)
        if (this.supported && !engine.hooked) { engine.hooked = true; this._installAsyncCompile(); this._installTimestamps(); }

        // engine: _denoisePrep = OIDN guide kernel compiled for this scene data: { key, done } (_prepareDenoiser),
        // _motionReady = motion denoiser compiled once for this scene (_prepareMotionDenoiser), _ownCompile = promise list:
        // compute pipelines created meanwhile compile asynchronously, _compileJobs = shaders compiling now { key, bytes } –
        // named in the status (_trackCompile), _tsPending = a timestamp read is running (_readTimestamps)
        this._filterState = { spp: 0, view: new Matrix4(), proj: new Matrix4(), w: 0, h: 0, k: 1 };
        this._restarted = false;        // reset with the view kept (HDRI, material, light …): show the first sample at once
        this._frameMs = 0;              // GPU time of the last refining frame (≈ one megakernel tile)
        this._motionScale = 1;          // orbit resolution factor learned from the GPU time (≤ 1)
        this._motionScaleAt = 0;
        this.gpuCautious = false;       // the GPU was reset before (device lost): half the frame target
        this._holdShown = false;        // first sample of a restart incomplete: keep showing the previous image
        this._holdCover = false;        // … unless it is outdated: raster image meanwhile (_fade)
        this.onRestart = null;          // called then (viewer: soft transition of the picture – the path tracer often
                                        // takes over a change a few frames later, e.g. a new HDRI after its table)
        // soft transition between the images (_fade): rest = share of the non-final image still shown once done
        this.glassShadow = { ...PATHTRACING.glassShadow };   // shadows of glass (setGlassShadow, glass-shadow.js)
        // engine: _caustics = photon pass of the caustics (caustics-kernel.js, loaded with the mode)
        this._causticsVersion = 0;      // scene data / materials / transforms / lights changed: the photons start over
        this.sceneSize = 1;             // size of the scene (viewer) – the fringe fades relative to it
        this._applyKernelSettings();    // (only while no other view owns the engine)
        this._blend = { last: 0, frame: 0, view: new Matrix4(), proj: new Matrix4(), rest: 0, prepared: false };
        this.lightMix = null;           // light mix of a render with light passes (setLightMix)
        this._jobEdge = 0;             // bucket edge of the running job with light passes (localBucketEdge)
        this._passHold = null;          // kernel variant with the passes kept: true during a job (holdPassKernel), then
                                        // the restart count of its picture – the next restart goes back to the normal one
        this.onLightMixEnd = null;      // called when it ends (viewer: closes its window)
        this.onAttach = null;           // the view got the engine back from another player (viewer: sets its scene again)
        this.onBeams = null;            // light beams changed or their kernel is ready (viewer: draw again)
        this.onDetach = null;           // the engine went to another view (viewer: keeps the picture shown – freezes)
        this.finished = null;           // status of the finished picture still shown after the engine went to another view
        this.visible = true;            // the player can be seen (setVisible): an unseen one does not hold the engine
        this.onUse = null;              // before work outside the render loop (buckets, passes …): its player made the
                                        // current one (viewer – several players: the renderer and the kernel media are its)
    }

    // --- The page's engine (one per page, see `engine`) ---

    /** this view owns the page's engine (HQ is this player's) */
    get owner() { return engine.owner === this; }

    /** this view waits for the engine (another player has it) */
    get queued() { return engine.queue.includes(this); }

    // the kernels' settings (module-wide uniforms) may be written by this view: it owns the engine or nobody does
    _mayWrite() {
        return !engine.owner || engine.owner === this;
    }

    // this view's settings in the kernels' uniforms (glass shadow, refractions while standing still)
    _applyKernelSettings() {
        if (!this._mayWrite()) return;
        this._applyGlassShadow();
        PT_MOTION.glassBounces.value = this.refractionBounces;
        this._lamps = null;
        this._applyClamp();
    }

    // clampIndirect of the library from the mode and the scene's light (firefly-clamp.js); lamps = measure lamps and
    // glowing materials again (scene, lights, materials changed) – the environment part is cheap and always read
    _applyClamp({ lamps = false } = {}) {
        const pt = this.pathTracer;
        if (!pt || !this._mayWrite()) return;
        const scene = pt.scene;
        if (lamps || !this._lamps) this._lamps = lampLight(scene, this._sceneCenter, (this.sceneSize ?? 1) / 2);
        // the environment's part: the sum of its sampling table, read back from the GPU once per map (again once it is there)
        const envSum = this._envSum ??= new EnvironmentSum();
        envSum.update(this.renderer, pt._lightsInfo?.envInfo, () => this._applyClamp());
        const envIrradiance = environmentIrradiance(envSum, scene?.environmentIntensity ?? 1);
        const value = fireflyClamp(this.fireflyClamp, { envIrradiance, lamps: this._lamps });
        if (Math.abs(pt.clampIndirect - value) > 1e-6 * Math.max(value, 1)) {
            pt.clampIndirect = value;   // restarts the picture
            debugLog(`[Pathtracer] firefly clamp ${this.fireflyClamp}: ${value.toPrecision(4)} (environment ${envIrradiance.toPrecision(3)}, lamps ${this._lamps.irradiance.toPrecision(3)}, peak ${this._lamps.peak.toPrecision(3)})`);
        }
    }

    /** Texture filtering by ray cones on/off (texture-lod.js) */
    setTextureLod(on) {
        this.textureLod = !!on;
        this.reset();
    }

    /** Firefly clamp of indirect light: 'auto' | 'fixed' | 'off' (firefly-clamp.js) */
    setFireflyClamp(mode) {
        this.fireflyClamp = mode;
        this._applyClamp();
    }

    /**
     * Take the page's engine (this player shows HQ): the previous owner's view stops – not ready, its settings kept, its
     * scene set again once it gets the engine back (onAttach). While the owner still needs it (its HQ picture not finished)
     * this view waits in the queue and gets it when the owner is done or leaves HQ (several HQ players: one after the
     * other) – unless `force` (the user works with this player: it comes first; the owner, if not finished, waits next).
     * false while it waits or the owner may not give it up (locked: a render, export … of that player).
     */
    claim({ force = false } = {}) {
        if (engine.owner === this) return true;
        const prev = engine.owner;
        if (prev && (prev.locked || (!force && prev._wantsEngine()))) {
            this._enqueue();
            return false;
        }
        const pos = engine.queue.indexOf(this);
        if (pos >= 0) engine.queue.splice(pos, 1);
        if (prev && force && prev._wantsEngine()) engine.queue.unshift(prev);   // its picture continues afterwards
        prev?._detach();
        engine.owner = this;
        if (engine.pathTracer) {
            this._attach();
            this.onAttach?.();
        }
        return true;
    }

    // waiting for the engine: in the order of the players on the page (element = the player's, set by the viewer)
    _enqueue() {
        const q = engine.queue;
        if (q.includes(this)) return;
        const after = q.findIndex(v => v.element && this.element && (this.element.compareDocumentPosition(v.element) & Node.DOCUMENT_POSITION_FOLLOWING));
        if (after < 0) q.push(this); else q.splice(after, 0, this);
    }

    /** the player can be seen (viewer: IntersectionObserver) – out of sight it gives the engine to a waiting one; back in
     *  sight it takes it when it waits and the owner no longer needs it */
    setVisible(visible) {
        this.visible = visible;
        if (!visible) { this._handOver(); return; }
        const owner = engine.owner;
        if (engine.queue.includes(this) && (!owner || (!owner.locked && !owner._wantsEngine()))) this.claim();   // (claim: onAttach)
    }

    // this view's HQ picture still needs the engine: in HQ and in sight, its scene being set up or its picture not finished
    _wantsEngine() {
        if (!this.enabled || this.error || this.suspended || !this.visible) return false;
        if (this.building) return true;
        if (!this.ready) return false;
        return !this._isDone() || !this._fadeSettled();
    }

    // the owner no longer needs the engine: the next waiting view takes it
    _handOver() {
        if (engine.owner !== this || this.locked || this._wantsEngine()) return;
        const next = engine.queue.find(v => v.visible);   // (an unseen one waits until it is in sight)
        if (next) next.claim();
    }

    // the engine goes to another view: this one's picture ends (reduced orbit settings and its light mix back first)
    _detach() {
        const status = this.ready && this._isDone() && this._fadeSettled() ? this.getStatus() : null;
        this.finished = status?.phase === 'done' ? status : null;
        this._exitMotion();
        if (this.lightMix) this.setLightMix(null);
        this.ready = false;
        this._restarted = false;
        this._holdShown = this._holdCover = false;
        this._fullFirst = false;
        this.onDetach?.();
    }

    // the engine came to this view (created before for another one): its settings into the path tracer, the kernels'
    // uniforms and the parts; what belonged to the previous scene starts over (setScene follows – onAttach)
    _attach() {
        const pt = engine.pathTracer, s = this._settings;
        this.finished = null;
        this._maxSamplesLater = null;
        pt.maxSamples = s.maxSamples;
        pt.renderScale = s.renderScale;
        pt.maxBounces = this.bounces;
        pt.minSamples = engine.minSamples;
        pt.filterGlossyFactor = s.filterGlossyFactor;
        engine.upscaler.sharpness = s.sharpness;
        pt.setDenoiser(this.denoiseEnabled ? engine.denoiser : null);
        this._applyKernelSettings();
        PT_MOTION.mirrors.value = 0;
        PT_MOTION.fixedJitter.value = 0;
        // the previous scene's emitter table and photons
        engine._emittersVersion = -1;
        if (engine._caustics) engine._caustics.signature = '';
        // this view's caches of its last picture (the parts' textures meanwhile showed another player's)
        this._filterState.w = 0;
        this._filterState.out = null;
        this._blend.last = -Infinity;
        this._adaptiveTask = null;
        this._frameMs = 0;
        if (this._noiseMap) engine.adaptiveSampler.prepare();
    }

    /** the engine stays with this view until the returned release is called (a render, export … of this player: claim() of
     *  another view fails meanwhile) */
    hold() {
        this._holds = (this._holds || 0) + 1;
        let released = false;
        return () => { if (!released) { released = true; this._holds--; this._handOver(); } };   // (its picture finished: no further frame would hand it over)
    }

    /** the engine may not go to another view now (held, or a bucket / light pass compile running) */
    get locked() {
        return this._holds > 0 || !!this.regionBusy;
    }

    /**
     * The player is gone: this view leaves the engine for good. The next waiting view takes it; without one the engine's
     * scene is replaced by a tiny one – its buffers hold the removed player's models otherwise.
     */
    dispose() {
        for (const key of Object.keys(this)) if (typeof this[key] === 'function') this[key] = null;   // (its hooks into the viewer)
        this.element = null;
        this.enabled = false;
        const pos = engine.queue.indexOf(this);
        if (pos >= 0) engine.queue.splice(pos, 1);
        if (engine.owner !== this) return;
        this._detach();
        engine.owner = null;
        const next = engine.queue.find(v => v.visible);
        if (next) next.claim();
        else if (engine.pathTracer) engine._emptied = emptyEngine().catch(err => debugLog('[Pathtracer] not emptied:', err));
    }

    /** debug (tests): give the engine up and take it back – the steps of handing it to another player and back */
    debugReattach() {
        if (engine.owner !== this) return false;
        this._detach();
        engine.owner = null;
        return this.claim();
    }

    // Large compute shaders (megakernel ~110 KB WGSL) via createComputePipelineAsync. three.js creates compute
    // pipelines synchronously: Chrome compiles them on the GPU process main thread (Windows/DXC without shader
    // cache: ~4 s) – no frame at all meanwhile, the whole page freezes. The async variant compiles on a
    // worker thread of the GPU process; until it is ready the dispatch is skipped and render() shows the raster
    // image. Applies only to calls from render() (_tracing) – a skipped dispatch would break one-off computes.
    _installAsyncCompile() {
        const backend = this.renderer.backend;
        const create = backend.createComputePipeline.bind(backend);
        const compute = backend.compute.bind(backend);
        backend.createComputePipeline = (pipeline, bindings, promises = null) => {
            // own kernels (denoiser guides, _prepareMotionDenoiser): asynchronously, the caller waits for the list
            if (this._ownCompile && !promises) return create(pipeline, bindings, this._ownCompile);
            const bytes = pipeline.computeProgram.code.length;
            if (promises || !this._tracing || bytes < PATHTRACING.asyncCompileMinChars) {
                const before = promises?.length;
                const result = create(pipeline, bindings, promises);
                // the library compiles its kernel itself (compileComputeAsync): named in the status while it does
                if (promises && bytes >= PATHTRACING.asyncCompileMinChars && promises.length > before) {
                    this._trackCompile(kernelFeatures.passes ? 'kernelPasses' : 'kernel', Promise.all(promises.slice(before)), bytes);
                }
                return result;
            }
            const list = [];
            create(pipeline, bindings, list);
            const t0 = performance.now();
            if (!this._compiling) this._compileStart = t0;   // status: time compiling so far
            this._compiling++;
            // the path tracer's kernel – its variant with the light passes or the normal one
            this._trackCompile(kernelFeatures.passes ? 'kernelPasses' : 'kernel', Promise.all(list), pipeline.computeProgram.code.length);
            Promise.all(list).then(() => {
                this._compiling--;
                this._compiled = true;
                debugLog(`[Pathtracer] kernel compiled asynchronously in ${(performance.now() - t0).toFixed(0)} ms`);
                if (backend.get(pipeline).error) engine.owner?.fail(t('render.gpuError'));
            });
        };
        // pipeline not ready yet (async compile running): skip
        backend.compute = (group, node, bindings, pipeline, dispatchSize) => {
            if (backend.get(pipeline).pipeline) compute(group, node, bindings, pipeline, dispatchSize);
            else {
                this._skips = (this._skips || 0) + 1;   // timing of these frames is meaningless (_readTimestamps)
                this._skipFailed = !!backend.get(pipeline).error;   // it will not come any more (renderRegion)
            }
        };
    }

    // a shader compiling (key: pathtracing.compile.<key> in the status, bytes: its WGSL) until the promise settles
    _trackCompile(key, promise, bytes = 0) {
        const job = { key, bytes, since: performance.now() };
        this._compileJobs.add(job);
        Promise.resolve(promise).catch(() => {}).finally(() => this._compileJobs.delete(job));
    }

    /** Prepare a new environment in advance – a no-op: the library builds its importance-sampling table on the GPU */
    prepareEnvironment() {
        return Promise.resolve();
    }

    /** Load and create the path tracer (once; later calls return the same promise). false = not supported */
    load() {
        if (!this.supported) return Promise.resolve(false);
        if (!engine.owner) engine.owner = this;   // the first view to load it owns the engine (a single player: always)
        this._loading ??= Promise.all([import('three-gpu-pathtracer/webgpu'), import('oidn-webgpu'), import('@pmndrs/upscaler'), import('./pt-guides.js'), import('./pt-shading.js')])
            .then(([ptLib, oidn, upscalerLib, guidesLib, shadingLib]) => { this._create(ptLib, oidn, upscalerLib, guidesLib, shadingLib); return true; })
            .catch(err => { this._loading = null; throw err; });
        return this._loading;
    }

    // the engine's parts, once per page – set up with this view's settings (the view that loaded first: the owner then;
    // another owner meanwhile gets its own applied right after). Every hook into the parts acts for the view owning the
    // engine at that moment (engine.owner), not for the one creating them.
    _create({ WebGPUPathTracer, OIDNDenoiser }, { loadDenoiser }, { Upscaler }, { GuideKernel }, { RindrShadingModel }) {
        const t0 = performance.now();
        const s = this._settings;
        const owner = () => engine.owner ?? this;
        this._loadDenoiser = loadDenoiser;
        const renderer = this.renderer;
        const pt = engine.pathTracer = new WebGPUPathTracer(renderer);
        pt.setShadingModel(new RindrShadingModel());   // stand-ins, RINDR's kernel features, our special materials (pt-shading.js)
        engine.minSamples = pt.minSamples;
        pt.renderScale = s.renderScale;
        // the traced size is RINDR's (_syncSize before every sample: renderScale × the HiDPI reduction sizeFactor,
        // buckets/injected pictures their own) – the library's sync from the canvas knows only renderScale
        pt.synchronizeRenderSize = false;
        pt.maxSamples = s.maxSamples;
        pt.maxBounces = this.bounces;
        pt.filterGlossyFactor = s.filterGlossyFactor;
        // No low-res preview and no cross-fade: until the first sample per pixel is available,
        // the raster image is drawn over the path tracer (see render()).
        pt.dynamicLowRes = false;
        pt.renderDelay = 0;
        pt.fadeDuration = 0;
        // frame budget and preview size are RINDR's own (_adapt from the GPU time of the dispatches, _readTimestamps);
        // the library would otherwise adapt both itself. Its timing is off too: a timer over the whole update puts
        // queries on every pass in it (every backend it creates – useMegakernel makes a new one)
        pt.adaptiveFrameBudget = false;
        const untimed = () => { pt._pathTracer.canMeasureFrameTime = () => false; };
        untimed();
        const useMegakernel = pt.useMegakernel.bind(pt);
        pt.useMegakernel = value => { useMegakernel(value); untimed(); };

        const denoiser = engine.denoiser = new OIDNDenoiser({
            // the library's loader slot (it names oidn-webgpu's deprecated initUNetFromURL): our _initUNet with loadDenoiser
            initUNetFromURL: (url, backend) => owner()._initUNet(url, backend),
            auxWeightsUrl: this._denoiseWeightsUrl,
            // the guides come from our own kernel (denoiseGuides, see the update below): the library does not gather
            // its albedo / normal in the megakernel then (0.0.28)
            useAuxiliaryBuffers: false,
        });
        const fsr = engine.upscaler = new FsrUpscale({ Upscaler });
        fsr.sharpness = s.sharpness;
        engine.kuwahara = new KuwaharaFilter(renderer, PATHTRACING.kuwahara);
        engine.motionDenoiser = new MotionDenoiser(renderer, PATHTRACING.denoiseMotion);
        engine.motionUpscaler = new MotionUpscaler(renderer, PATHTRACING.motionUpscale);
        engine.guides = new GuideKernel(PATHTRACING.denoiseMotion);   // its guide buffers, traced like the image
        // OIDN's albedo/normal guides from the same kernel instead of the library's raster pass (perspective camera:
        // did not fit the fisheye – noise stayed, ghost edges –, nor depth of field or mirrors/glass)
        engine.denoiseGuides = new GuideKernel({ ...PATHTRACING.denoiseMotion, samples: PATHTRACING.denoiseGuideSamples });
        this._GuideKernel = GuideKernel;   // helper passes of a light pass render (helperPasses)
        engine.imageFade = new ImageFade(renderer);
        engine.adaptiveSampler = new AdaptiveSampler(renderer);
        setAdaptiveHandler((backend, completed, task) => owner()._adaptiveCycle(backend, completed, task));
        // the path tracer's "upscaler" slot: image filter while orbiting and while the image refines (Kuwahara or
        // denoiser, see _filter), then the upscale (_upscale: with history while orbiting, else FSR if switched on),
        // then the soft transition to the shown image (_fade)
        // (the library calls upscale(texture, camera, width, height) – the size to draw at – and draws `texture` afterwards)
        let chainOutput = null;
        engine._imageChain = {
            init: r => fsr.init(r),
            get texture() { return chainOutput; },
            dispose: () => { fsr.dispose?.(); engine.adaptiveSampler.dispose(); engine.kuwahara.dispose(); engine.motionDenoiser.dispose(); engine.motionUpscaler.dispose(); engine.guides.dispose(); engine.denoiseGuides.dispose(); engine._helpers?.dispose(); engine.imageFade.dispose(); engine._emitters?.dispose(); },
            upscale: (texture, camera, width, height) => {
                const view = owner();
                // light mix of a render with light passes (light-mix.js): its picture instead of the path tracer's
                if (view.lightMix) texture = view.lightMix.texture() ?? texture;
                texture = view._filter(texture);
                texture = view._upscale(texture, camera, width, height);
                texture = view._fade(texture, camera);
                // noise map of adaptive sampling over the picture (not while orbiting: no map of that image)
                chainOutput = view.noiseMap && engine.adaptiveSampler.hasHeat && !view._motion ? engine.adaptiveSampler.overlay(texture) : texture;
                return chainOutput;
            },
        };
        // the denoise waits until the guide kernel is compiled (_prepareDenoiser)
        denoiser.update = target => {
            const view = owner();
            if (engine._denoisePrep && !engine._denoisePrep.done) return denoiser.texture;
            // never while orbiting: with the camera still the reduced image reached the sample limit and got denoised –
            // a finished-looking picture at a third of the resolution (user: stuck in the low-res mode)
            if (view._motion) return denoiser.texture;
            // light passes: each pass is denoised instead of the image (the mix is made of them)
            if (view.lightMix) { view._denoiseLightMix(); return denoiser.texture; }
            if (denoiser.complete || denoiser.running || denoiser._failed) return denoiser.texture;
            // the finished picture is still coming from the program (_finishAccelerated)
            if (view._accelerator()?.busy) return denoiser.texture;
            // a picture for a file: started by the next frame, which it holds (holdsFrame) – the image chain's targets at
            // the picture's size are freed before the guides and the network take their memory
            if (view.exportPicture) { view._denoiseQueued = target; return denoiser.texture; }
            view._startDenoise(target);
            return denoiser.texture;
        };
        pt.setDenoiser(this.denoiseEnabled ? denoiser : null);
        pt.setUpscaler(engine._imageChain);
        // restart while the image is shown (environment, materials, lights, objects …): the raster image used to cover
        // the path tracer until the first sample was complete – a jump to the raster view and back. Instead the first
        // sample is computed at once (_renderFirstSample) and fades in over the previous image (_fade).
        const reset = pt.reset.bind(pt);
        pt.reset = () => {
            const view = owner();
            // samples of the settings back after a render with its own count (setMaxSamplesLater) – from this restart on
            if (view._maxSamplesLater != null) { const v = view._maxSamplesLater; view._maxSamplesLater = null; pt.maxSamples = v; }
            reset();
            view._restarts = (view._restarts || 0) + 1;   // image filter cache (_filter)
            view._restartAt = performance.now();         // (tracesOnly)
            view._denoiseQueued = null;
            // another picture (materials, environment, scene …): the orbit history no longer fits – a new view is
            // checked when blending (_seedWeight), while orbiting the neighbourhood clamp follows changes
            if (!view._motion && !view._cameraReset) engine.motionUpscaler.dropHistory();
            if (view.lightMix) view.setLightMix(null);   // a new picture: the mix is over
            view._adaptiveTask = null;   // its noise map and counts belong to the old picture
            view._frameMs = 0;   // dispatches per frame: measured anew (_renderPathTraced)
            engine.adaptiveSampler.hasHeat = false;
            if (view.ready && !view._motion && !view.interacting) {
                view._restarted = true;
                view.onRestart?.();
            }
        };
        const updateCamera = pt.updateCamera.bind(pt);
        pt.updateCamera = () => {
            const view = owner();
            view._cameraReset = true;
            try { updateCamera(); } finally { view._cameraReset = false; }
        };
        // another view took the engine while it was loading: its settings, not this one's
        if (engine.owner && engine.owner !== this) engine.owner._attach();
        debugLog(`[Pathtracer] created in ${(performance.now() - t0).toFixed(0)} ms`);
    }

    /** FSR sharpness (setup menu) */
    get sharpness() { return this.upscaler?.sharpness ?? this._settings.sharpness; }
    set sharpness(v) { this._settings.sharpness = v; if (this.upscaler) this.upscaler.sharpness = v; }

    // Keep the library's network cache and reset lifecycle. We feed the network directly so that
    // large pictures never need a full-sized auxiliary pair or a full-sized float32 output buffer.
    async _initUNet(url, backend) {
        this.denoiseLoading = true;
        let unet;
        try {
            // time per GPU submission (PATHTRACING.denoiseSubmitMs) – the library's default in cautious mode
            unet = await this._loadDenoiser(await keptFile(url, isWeights), { device: backend?.device ?? this.renderer.backend.device, hdr: true,
                ...(this.gpuCautious ? {} : { targetSubmitMs: PATHTRACING.denoiseSubmitMs }) });
        } finally {
            this.denoiseLoading = false;
        }
        return unet;
    }

    _renderMemory() {
        return renderMemory(this.renderer?.backend?.device, getAccelerator(), this.gpuCautious);
    }

    _denoisePlan(w, h) {
        const plan = denoisePlan(this._renderMemory(), w, h, PATHTRACING.denoiseTiles.max);
        if (this.denoiseInput === 'window') plan.stream = true;
        if (this.denoiseInput === 'texture' || this.denoiseInput === 'buffer') plan.stream = false;
        return plan;
    }

    // One picture or light pass. Inputs and the packed result of the fast path live on the GPU.
    async _denoisePass(unet, source, plan, signal, light) {
        const { width, height } = source;
        const { renderer, pathTracer: pt, denoiseGuides: guides } = this;
        const backend = renderer.backend, device = backend.device;
        const held = this._denoiseHolds();
        this.denoiseProgress = 0;
        const guideTextures = () => ({ normal: backend.get(guides.normal).texture, albedo: backend.get(guides.albedo).texture });
        if (!plan.stream) {
            const packed = [];
            try {
                const inputs = await checkedGpuWork(device, () => {
                    if (!plan.traced) {
                        guides.trace(renderer, pt, width, height, pt.camera);
                        plan.traced = true;
                    }
                    const { normal, albedo } = guideTextures();
                    const image = data => ({ data, width, height });
                    return this._denoiseInputs({ color: image(source), albedo: image(albedo), normal: image(normal) }, width, height, packed);
                });
                signal.throwIfAborted();
                const { output, stats } = await unet.denoise(inputs, {
                    signal, scheduling: held ? 'event-loop' : 'animation-frame',
                    progress: ({ index, count }) => { this.denoiseProgress = count ? (index + 1) / count : 0; },
                });
                signal.throwIfAborted();
                debugLog(`[Pathtracer] denoised ${width} × ${height}: ${stats.route}, ${stats.parts} parts, ${stats.durationMs.toFixed(0)} ms`);
                return { output };
            } catch (err) {
                signal.throwIfAborted();
                if (!maybeOutOfMemory(err)) throw err;
                debugLog(`[Pathtracer] whole denoise ${width} × ${height} failed, windows instead:`, err.message);
                plan.stream = true;
                plan.edge = Math.min(plan.edge, 256);
                limitWholeDenoise(device, width * height);
            } finally {
                for (const buffer of packed) buffer.destroy();
            }
        }
        // Drop the previous view's cache before the first window. Reuse tile allocations across light passes.
        if (!plan.started) {
            await this._releaseDenoiseMemory(unet);
            signal.throwIfAborted();
            plan.started = true;
        }
        // One aligned network shape across the whole light mix. Changing sizes between passes
        // would keep several network workspaces resident in the library's shape cache.
        if (!plan.windowEdge) {
            const cfg = PATHTRACING.denoiseTiles;
            const budget = this.gpuCautious ? 16 : held ? cfg.heldMs : PATHTRACING.denoiseSubmitMs;
            plan.pace = () => pacedEdge(plan.edge, unet.getRuntimeInfo().lastExecution, budget, unet._session?.defaultTileOverlap ?? 96, cfg.initial);
            plan.windowEdge = plan.pace();
        }
        const edge = Math.min(plan.windowEdge, this._renderMemory().edge);
        debugLog(`[Pathtracer] windowed denoise ${width} × ${height}, core ${edge}`);
        const texture = await denoiseWindowed({
            unet, source, edge, signal, light,
            pace: plan.pace && (() => { const { pace } = plan; plan.pace = null; return plan.windowEdge = Math.max(plan.windowEdge, Math.min(pace(), this._renderMemory().edge)); }),
            progress: p => { this.denoiseProgress = p; },
            release: () => this._releaseDenoiseMemory(unet),
            guides: tile => {
                this.onUse?.();
                guides.trace(renderer, pt, tile.width, tile.height, pt.camera, undefined,
                    { x: tile.left, y: tile.top, fullW: width, fullH: height });
                return guideTextures();
            },
        });
        return { texture };
    }

    // Only for the fast path (budget checked before prewarming and when denoising).
    // For comparisons denoiseInput forces 'texture', 'buffer' or the windowed path ('window').
    _denoiseInputs(images, width, height, packed) {
        if (this.denoiseInput === 'texture') return images;
        const inputs = {};
        const device = this.renderer.backend.device;
        const encoder = device.createCommandEncoder({ label: 'Denoise inputs' });
        for (const [key, image] of Object.entries(images)) {
            if (!image) continue;
            const buffer = device.createBuffer({ label: `Denoise ${key}`, size: width * height * 16,
                usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
            packed.push(buffer);
            this._packTexture(encoder, image.data, buffer, width, height);
            inputs[key] = { data: buffer, width, height };
        }
        device.queue.submit([encoder.finish()]);
        return inputs;
    }

    _packTexture(encoder, texture, buffer, width, height) {
        const device = this.renderer.backend.device;
        if (!engine._packPipeline) {
            const layout = device.createBindGroupLayout({ entries: [
                { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
                { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
            ] });
            const module = device.createShaderModule({ label: 'Denoise pack', code: /* wgsl */`
                @group( 0 ) @binding( 0 ) var src : texture_2d<f32>;
                @group( 0 ) @binding( 1 ) var<storage, read_write> dst : array<vec4f>;
                @compute @workgroup_size( 8, 8 )
                fn main( @builtin( global_invocation_id ) gid : vec3u ) {
                    let dims = textureDimensions( src );
                    if ( gid.x >= dims.x || gid.y >= dims.y ) { return; }
                    dst[ gid.y * dims.x + gid.x ] = textureLoad( src, gid.xy, 0 );
                }
            ` });
            engine._packPipeline = device.createComputePipeline({ label: 'Denoise pack', layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                compute: { module, entryPoint: 'main' } });
        }
        const pipeline = engine._packPipeline;
        const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
            { binding: 0, resource: texture.createView() },
            { binding: 1, resource: { buffer } },
        ] });
        const pass = encoder.beginComputePass({ label: 'Denoise pack' });
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, bind);
        pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
        pass.end();
    }

    // A picture for a file (exportPicture: the canvas at the picture's size, viewer.js applyExportScale) being denoised:
    // nothing in it changes until the denoiser is done (the noisy picture stays), so the view draws no frames meanwhile
    // (viewer.js renderFrame asks holdsFrame()) – its image chain at the picture's size (FSR, lens target, canvas) would
    // otherwise be drawn every frame and share the GPU memory with the denoiser: at 50 MP that no longer fitted the
    // memory of a 10 GB card, everything paged and a tile took seconds instead of tens of milliseconds. Not for the light
    // passes (their sum changes with every denoised pass).
    _denoiseHolds() {
        return this.exportPicture && !this.lightMix && (!!this._denoiseQueued || !!this.denoiser?.running);
    }

    // A picture for a file refining (exportPicture): its image chain at the picture's size – the library's input copy,
    // FSR, the lens target, three.js' output pass, the canvas (up to 50 MP each) – cost about as much GPU time per frame
    // as the samples (8192 × 6144, 8 samples: ~3 of 13.6 s; with adaptive sampling's cheap dispatches far more). Frames between two shown ones only
    // trace: the samples, nothing drawn (the canvas keeps the last picture, the status shows the progress); one is drawn
    // after a restart and then every exportShowMs – straight from the path tracer's output (_bareOutput). The frames of
    // a restart, compiling, finished, denoising, light passes and the HQ accelerator draw as usual. Frames without a
    // picture are not held back by presenting – the GPU queue grew to seconds (cancel and the page's other GPU work
    // waited): at most two frames of samples queued, a frame beyond that waits.
    /** true: this frame traced the picture for a file without drawing (or waits for the GPU) – the view draws nothing else */
    tracesOnly() {
        const pt = this.pathTracer;
        if (this._untracked) { this._untracked = false; this._trackFrame(); }
        if (!this.exportPicture || !(this.exportShowMs > 0) || !pt || this.lightMix || this._motion || this.interacting) return false;
        if (!this.enabled || !this.ready || this.error || this.suspended || this.regionBusy || this.holdKernel) return false;
        if (this._compiling || this._compiled || this._restarted || this._fullFirst) return false;
        if (this._injected === this._restarts || this._accelerator() || this._isDone()) return false;
        if (this.getStatus().phase !== 'rendering') return false;
        if (this._inFlight >= 2) return true;
        const now = performance.now();
        if (now - this._shownAt >= this.exportShowMs || this._shownAt <= this._restartAt) {
            this._shownAt = now;
            this._untracked = true;   // its work is counted at the next call (submitted by then)
            return false;
        }
        const toCanvas = pt.renderToCanvas;
        pt.renderToCanvas = false;
        try {
            this.render(() => {});
        } finally {
            pt.renderToCanvas = toCanvas;
        }
        this._trackFrame();
        return true;
    }

    // a picture for a file still refining (tracesOnly): drawn without the image chain – the library draws its output
    // as it is. FSR at scale 1 only sharpens, seen scaled down; the chain's targets at the picture's size (library input
    // copy 16, FSR 16 bytes per pixel – 1.6 GB at 50 MP) are only made for the finished picture
    _bareOutput() {
        return this.exportPicture && this.exportShowMs > 0 && !this.lightMix && !this.noiseMap && !this._motion && !this._isDone()
            && this._injected !== this._restarts;
    }

    // the GPU work submitted so far counts as one frame in flight until it is done (tracesOnly)
    _trackFrame() {
        const queue = this.renderer.backend?.device?.queue;
        if (!queue) return;
        this._inFlight++;
        const done = () => { this._inFlight = Math.max(this._inFlight - 1, 0); };
        queue.onSubmittedWorkDone().then(done, done);
    }

    /**
     * The view draws no frame now (see _denoiseHolds). The first held frame of a denoise frees FSR's working textures
     * (allocated again by the next upscale) and calls `release` (the viewer's targets at the picture's size), then starts
     * the denoise the last frame queued (denoiser.update) – so the guides and the network's buffers find that memory free.
     */
    holdsFrame(release) {
        const hold = this._denoiseHolds();
        if (hold && !this._heldDenoise) {
            this.upscaler?.init(this.renderer);
            release?.();
        }
        this._heldDenoise = hold;
        const queued = this._denoiseQueued;
        if (hold && queued) {
            this._denoiseQueued = null;
            this._startDenoise(queued);
        }
        return hold;
    }

    _startDenoise(target) {
        const d = this.denoiser, backend = this.renderer.backend;
        const abort = new AbortController();
        const { signal } = abort;
        d._running = true;
        d._abort = () => abort.abort();
        const plan = this._denoisePlan(target.width, target.height);
        (async () => {
            const unet = await d._initUNet(true);
            signal.throwIfAborted();
            this.renderer.initTexture(target);
            const { texture, output } = await this._denoisePass(unet, backend.get(target).texture, plan, signal, false);
            if (signal.aborted) { texture?.destroy(); return; }
            if (texture) {
                d._rawTexture = texture;
                d._texture = new ExternalTexture(texture);
                d._texture.image = { width: target.width, height: target.height };
            } else d._copyOutputToTexture(output, target.width, target.height);
            if (plan.stream || this._denoiseHolds()) this._releaseDenoiseMemory(unet);
            d._complete = true;
        })().catch(err => {
            if (signal.aborted) return;
            console.warn('[Pathtracer] denoise failed:', err);
            this._denoiseFailed();
        }).finally(() => {
            if (!signal.aborted) { d._running = false; d._abort = null; }
        });
    }

    // The path traced picture is fine without the denoiser (weights not loaded, no memory even for the smallest window):
    // it stays as it is and counts as finished, or an export would wait forever. The next picture tries again (reset).
    _denoiseFailed() {
        const d = this.denoiser;
        d._failed = d._complete = true;
        this.onDenoiseFailed?.();
    }

    // after a held denoise: the library's buffers at the picture's size – its output (16 bytes per pixel) and conversion
    // (rectangular tiles: GPUDataProcess, created again by the next denoise), the strips' workspace with their output, the
    // network's buffers per tile shape (it keeps them for the next image of that size) – oidn-webgpu 0.7 has no public
    // call for that (only dispose(), which drops the network too): internal fields, checked at updates; missing, the
    // memory stays until the next picture of another size. Then the guides (traced again for the next denoise).
    _releaseDenoiseMemory(unet) {
        const session = unet._session, native = session?.native;
        this.denoiseGuides?.release();
        return unet.getDevice().queue.onSubmittedWorkDone().catch(() => {}).then(() => {
            if (unet.getRuntimeInfo().activeExecutionCount) return;   // a new denoise meanwhile
            session?.tiles?.releaseConversion?.();
            native?.retireLayered?.();
            native?._retainTileShapes?.([]);
            engine._denoiseSize = null;   // prepared again for the view (_prepareDenoiseImage)
        });
    }

    get samples() {
        return this.pathTracer ? this.pathTracer._lastSampleCounts.avg : 0;
    }

    get maxSamples() { return this._maxSamplesLater ?? this.pathTracer?.maxSamples ?? this._settings.maxSamples; }
    set maxSamples(v) { this._maxSamplesLater = null; this._settings.maxSamples = v; if (this.pathTracer) this.pathTracer.maxSamples = v; }

    /** the count the picture in the view is rendered with (maxSamples: the settings') */
    get activeSamples() { return this.pathTracer?.maxSamples ?? 0; }

    /**
     * The settings' sample count again, but only from the next restart: the image shown keeps the samples it was rendered
     * with (render window with its own count – it would otherwise go on accumulating up to the settings)
     */
    setMaxSamplesLater(v) {
        this._settings.maxSamples = v;
        if (this.pathTracer?.maxSamples === v) { this._maxSamplesLater = null; return; }
        this._maxSamplesLater = v;
    }

    /** the finished accumulation as it is (linear RGBA + size + samples) – put back later with injectImage */
    async snapshotImage() {
        const backend = this.pathTracer._pathTracer, size = backend.getSize(new Vector2());
        return { data: await this._readOutput(backend.outputTarget, size.x, size.y), w: size.x, h: size.y, samples: this.pathTracer.maxSamples };
    }

    // during motion this shows/changes the standing-still resolution (reduction is internal only)
    get renderScale() { return this._motion?.saved.renderScale ?? this.pathTracer?.renderScale ?? this._settings.renderScale; }
    set renderScale(v) {
        this._settings.renderScale = v;
        if (!this.pathTracer) return;
        if (this._motion) this._motion.saved.renderScale = v; else this.pathTracer.renderScale = v;
    }

    get filterGlossyFactor() { return this.pathTracer?.filterGlossyFactor ?? this._settings.filterGlossyFactor; }
    set filterGlossyFactor(v) {
        this._settings.filterGlossyFactor = v;
        if (this.pathTracer) { this.pathTracer.filterGlossyFactor = v; this.reset(); }
    }

    setDenoise(enabled) {
        this.denoiseEnabled = enabled;
        this.pathTracer?.setDenoiser(enabled ? this.denoiser : null);
    }

    /** Shadows of glass: { mode: 'transparent' | 'opaque' | 'caustics', fringe 0–1, range (share of the scene size),
     *  photons (caustics, millions per picture), beams (caustics: light beams in the air 0–1, light-beams.js) } */
    setGlassShadow(options) {
        const mode = this.glassShadow.mode;
        // the beams lie over the picture: no restart
        if (options.beams != null) this.onBeams?.();
        if (Object.keys(options).every(k => k === 'beams')) { Object.assign(this.glassShadow, options); return; }
        // another photon count: the grid starts over (the picture shows what is set, also with fewer)
        if (options.photons != null && options.photons !== this.glassShadow.photons && this.owner && this._caustics) this._caustics.signature = '';
        Object.assign(this.glassShadow, options);
        this._applyGlassShadow();
        // the kernel has the code of one mode (photon grid lookup, walk or the library's test) – the materials collect it again
        if (this.glassShadow.mode !== mode) this.updateMaterials();
        this.reset();
    }

    setSceneSize(size, center) {
        this.sceneSize = size > 0 ? size : 1;
        if (center) this._sceneCenter.copy(center);
        this._applyGlassShadow();
        this._applyClamp({ lamps: true });
    }

    _applyGlassShadow() {
        if (!this._mayWrite()) return;   // applied when this view gets the engine (_attach)
        const g = this.glassShadow;
        GLASS_SHADOW.mode.value = g.mode === 'opaque' ? 0 : g.mode === 'caustics' ? 2 : 1;
        kernelFeatures.caustics = g.mode === 'caustics';
        kernelFeatures.opaque = g.mode === 'opaque';
        GLASS_SHADOW.fringe.value = Math.max(g.fringe, 0) * GLASS_FRINGE_SPREAD;
        GLASS_SHADOW.falloff.value = Math.max(g.range, 1e-3) * this.sceneSize;
    }

    setUpscale(enabled) {
        this.upscaleEnabled = enabled;   // _imageChain reads it
    }

    // Take over the scene. The BVHs must already be attached to the geometries (geometry.boundsTree),
    // otherwise the path tracer builds them synchronously on the main thread.
    async setScene(scene, camera) {
        if (!this.supported) return;
        this.ready = false;
        this.building = true;
        this.error = null;
        try {
            // the page's engine for this view (another player's HQ stops; not while that one holds it – stays not ready)
            if (!this.claim()) return;
            // path tracer usually preloaded already (the library builds the environment table on the GPU)
            await this.load();
            await engine._emptied;   // a removed player's scene being taken out
            // wait one frame so the status display becomes visible (hidden tab – render client: no frames, no display)
            if (!document.hidden) await new Promise(resolve => requestAnimationFrame(resolve));
            if (!this.owner) return;   // another player took the engine meanwhile
            const t0 = performance.now();
            // (async since 0.0.29: the scene data are written once its BVHs are built – the steps below need the new scene)
            kernelFeatures.lamps = opaqueLamps(scene);
            await this.pathTracer.setScene(scene, camera);
            if (!this.owner) return;
            this._causticsVersion++;
            this._motionReady = false;   // new scene data: Kuwahara until the denoiser's shaders are compiled for it
            // switch only now: useMegakernel() needs the camera and BVH data of the scene
            if (PATHTRACING.megakernel && !this._megakernel) {
                this._megakernel = true;
                this.pathTracer.useMegakernel(true);
                this.pathTracer.updateMaterials();   // useMegakernel() does not carry over textures
            }
            this.pathTracer.maxBounces = this.bounces;
            this._applyClamp({ lamps: true });
            this.pathTracer.frameBudget = this._startBudget();
            this._firstSample = performance.now();
            debugLog(`[Pathtracer] scene set up in ${(this._firstSample - t0).toFixed(0)} ms (main thread)`);
        } finally {
            this.building = false;
        }
        this.ready = true;
    }

    // GPU error with the current scene: no more path tracing until the next setScene()
    fail(message) {
        if (!this.error) console.warn('[Pathtracer] disabled:', message);
        this.error = message || t('render.gpuError');
        this._handOver();
    }

    setEnabled(enabled) {
        this._exitMotion();
        this.enabled = enabled && this.supported;
        this.reset();
        if (!this.enabled) {
            const pos = engine.queue.indexOf(this);   // no longer waiting
            if (pos >= 0) engine.queue.splice(pos, 1);
            this._handOver();
        }
    }

    // Temporarily rasterize only (e.g. section view); start over when resuming
    setSuspended(suspended) {
        if (this.suspended === suspended) return;
        this._exitMotion();
        this.suspended = suspended;
        if (!suspended) this._pendingCameraUpdate = true;
        this.reset();
        if (suspended) this._handOver();
    }

    setBounces(bounces) {
        this.bounces = bounces;
        if (this.ready && !this._motion) {
            this.pathTracer.maxBounces = bounces;
            this.reset(); // also discards an already denoised image
        }
    }

    /** Refractions through glass that do not count as bounces (pt-motion.js) */
    setRefractionBounces(bounces) {
        this.refractionBounces = bounces;
        if (this._motion || !this._mayWrite()) return;   // taken over when the motion ends / the view gets the engine
        PT_MOTION.glassBounces.value = bounces;
        if (this.ready) this.reset();
    }

    // Scene has changed (e.g. retessellated) – no path tracing until the next setScene().
    invalidate() {
        this._exitMotion();
        this.ready = false;
    }

    // Camera movement begins: pause path tracing (rasterizer takes over).
    beginInteraction() {
        this._dragging = true;
    }

    // Camera movement ended: restart with the new camera – but only if the camera
    // actually moved (a plain click, e.g. for selecting, restarts nothing).
    endInteraction() {
        this._dragging = false;
        if (this._motion) this._motion.end = performance.now();   // return to full quality in render()
        if (this.interacting) {
            this.interacting = false;
            this._pendingCameraUpdate = true;
        }
    }

    // Camera changed: while the mouse is pressed -> pause path tracing, otherwise restart
    updateCamera() {
        if (this._dragging && this._canMotion()) {
            // keep path tracing reduced: every frame from scratch with the new camera
            this._enterMotion();
            this._motion.moved = performance.now();
            this._pendingCameraUpdate = true;
        } else if (this._dragging) {
            // Movement begins: abort running denoising immediately (otherwise OIDN keeps working
            // during the raster view – with glass this led to "Destroyed texture" errors)
            if (!this.interacting && this.ready) this.pathTracer.reset();
            this.interacting = true;
        } else this._pendingCameraUpdate = true;
    }

    // Camera projection changed without a drag (e.g. fisheye toggle/number field): restart, but show the
    // first full sample at once like after orbiting instead of the raster view in between
    restartCamera() {
        if (!this.ready || this._dragging || this._motion) return this.updateCamera();
        if (!this._fullFirst) {
            this._fullFirst = true;
            this._fullFirstMin = this.pathTracer.minSamples;
            this.pathTracer.minSamples = 0;
        }
        this._pendingCameraUpdate = true;
    }

    // Visibility (object.visible incl. parents) or transforms changed
    updateTransforms() {
        if (!this.ready) return;
        this._causticsVersion++;
        this.pathTracer.updateTransforms();
    }

    // Object is being edited via gizmo: pause path tracing (raster view)
    pauseForEdit() {
        if (!this.interacting && this.ready) this.pathTracer.reset();
        this.interacting = true;
    }

    // Editing finished: update scene data and restart
    resumeAfterEdit(kind) {
        this.interacting = false;
        if (kind === 'light') this.updateLights();
        else if (kind === 'camera') this._pendingCameraUpdate = true;
        else this.updateTransforms();
    }

    // Light toggled or changed
    updateLights() {
        if (!this.ready) return;
        this._causticsVersion++;
        this.pathTracer.updateLights();
        this._applyClamp({ lamps: true });
        // an opaque area light switched on or off: the kernel with or without their code (the materials are packed anew –
        // kernel-features.js collects the features there)
        const lamps = opaqueLamps(this.pathTracer.scene);
        if (lamps !== kernelFeatures.lamps) { kernelFeatures.lamps = lamps; this.updateMaterials(); }
    }

    // scene.environment / background changed: the library builds the importance-sampling table on the GPU (fast also
    // for a 4K HDRI – the worker of 0.0.28 times is gone)
    updateEnvironment() {
        if (!this.ready) return;
        this.pathTracer.updateEnvironment();
        this._applyClamp();
    }

    // Only intensity/rotation of environment and background changed: the library's updateEnvironment() rebuilds a
    // texture only when it changed (its importance table on the GPU), the parameters always – cheap while dragging
    updateEnvironmentParams() {
        if (!this.ready) return;
        this._applyClamp();
        this.pathTracer.updateEnvironment();   // (restarts the picture)
    }

    updateMaterials() {
        if (!this.ready) return;
        this._causticsVersion++;
        this.pathTracer.updateMaterials();
        this._applyClamp({ lamps: true });   // glowing materials
        this._updateFeatures();
    }

    // the kernels for the features the materials need now (kernel-features.js – collected while updateMaterials packed
    // them): RINDR's shading model reports them to the library (RINDR_<NAME>), which rebuilds its kernels itself when the
    // set changed – another combination is another shader (compiled asynchronously, the browser caches each). The ray
    // test's fibre and hair code is in or out the same way (rindrFeature, built with each kernel); the denoiser guides
    // rebuild their kernel on a changed set themselves (pt-guides.js).
    _updateFeatures() {
        const key = kernelFeatures.key();
        if (key !== this._featureKey) {
            // the guide kernels follow (the ray test, the surface record): precompiled anew like for new scene data
            if (this._featureKey !== undefined) {
                this._denoisePrep = null;
                this._motionPrep = null;
                this._motionReady = false;
            }
            this._featureKey = key;
            // the dispatch size so far was measured with the cheaper materials before
            if (this._heavy()) { this.pathTracer.frameBudget = Math.min(this.pathTracer.frameBudget, this._startBudget()); this._heavyUnmeasured = true; }
            debugLog(`[Pathtracer] kernel features: ${key}`);
        }
    }

    reset() {
        if (!this.ready) return;
        this.pathTracer.reset();
    }

    /**
     * Render one bucket of a larger image (distributed rendering, notes/distributed.md): the camera's view offset
     * narrows the projection to the rectangle, the path tracer renders it as an image of its own with `samples`
     * samples; noise and fisheye follow the full image (distributed/bucket.js) – the result equals that part of a
     * full-frame render. Normal rendering pauses meanwhile (render() returns false). Several samples per round as
     * far as the frame budget allows, paced by the GPU finishing its work (not by animation frames – a client in a
     * background tab gets none); async kernel compile like render(). Returns the accumulated linear RGBA,
     * rows top to bottom (Float32Array, w × h × 4).
     * region = { x, y, w, h, fullW, fullH } (pixels, y from the top); signal: AbortSignal; onProgress(0…1);
     * onPartial(pixels, samplesSoFar): intermediate states at 1, 2, 4, 8 … samples (user's wish: a preview of the bucket
     * sooner than its last sample – doubling keeps the readbacks few: 7 for 128 samples)
     * passes: also the light passes (light-passes.js) – returns { data, passes } then (passes: means, pixel-major
     * w·h·PASS.COUNT·rgb, rows top to bottom; 'matte': only MATTE_PASSES of a transparent PNG)
     */
    async renderRegion(region, samples, options = {}) {
        const edge = this.localBucketEdge(options.passes);
        return renderLocalTiles(region, edge, options, (part, hooks) => this._renderRegion(part, samples, hooks));
    }

    // During a job with light passes the edge stays: its own pass buffer and textures, allocated on the way, would
    // otherwise shrink it below the buckets it was chosen for.
    localBucketEdge(passes) {
        const job = passes && this._passHold === true;
        if (job && this._jobEdge) return this._jobEdge;
        const edge = bucketEdge(this._renderMemory(), passes ? PASS_BYTES_PER_PIXEL : 0);
        if (job) this._jobEdge = edge;
        return edge;
    }

    async _renderRegion(region, samples, { signal, onProgress, onPartial, passes = false }) {
        if (!this.ready) throw new Error('path tracer not ready');
        const { x, y, w, h, fullW, fullH } = region;
        const pt = this.pathTracer, backend = pt._pathTracer, camera = pt.camera;
        const device = this.renderer.backend.device;
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
        const before = { aspect: camera.aspect, maxSamples: backend.maxSamples };
        this.regionBusy = true;
        try {
            // renderSample() initialises the material on its first call – a region may come first (kernel nodes)
            this.onUse?.();
            { const shading = pt.getShadingModel(); if (!shading.initialized) { shading.init(this.renderer); shading.initialized = true; } }
            camera.aspect = fullW / fullH;
            camera.setViewOffset(fullW, fullH, x, y, w, h);
            setTextureLodCamera(camera, this.textureLod, fullH);   // a pixel of the full picture
            setBucketRegion(region);
            backend.setSize(w, h);
            backend.maxSamples = samples;
            await this.prepareCaustics({ signal });   // (a client's page has no render loop that would trace the photons)
            // the kernel variant with the passes (or back to the normal one) – a new node: compiled asynchronously
            // the first time (the loop below waits)
            this._usePassKernel(!!passes);
            if (passes) { preparePassBuffer(w * h); setPassesEnabled(true); }
            pt.updateCamera();   // projection with the offset, reset (seed from the start like a full-frame render)
            // (rindr-progress: 0 after the reset above – absent before the first render task, NaN would end the loop at once)
            const progress = () => (backend._completedSamples ?? 0) + (backend._tileProgress ?? 0);
            let nextPartial = 1;
            // HQ accelerator: the dispatches go there – light passes too, over a window's channel (the kernel writes them into
            // the bucket buffer there; readPasses' read-back of it is filled from there – accelerator.js mapAsync). Over a
            // socket the passes' sums of every bucket (up to 44 MB) came back slower than the browser traced them itself
            const accel = passes && !getAccelerator()?.fastChannel ? null : this._accelerator();
            // a compile started by this loop (kernel variant) skips the dispatches but counts them: go on until it is done
            // – likewise the megakernel's dispatches left out while only the program has it (render(), accelerator.js _early)
            const hooks = getAccelerator();
            while (progress() < samples || this._compiling || this._compiled) {
                if (signal?.aborted) throw new DOMException('Bucket aborted', 'AbortError');
                // kernel compiling asynchronously, or only the program has it and cannot take the samples yet: wait
                if (this._compiling || hooks?.waitsHere(!!accel)) { await wait(50); continue; }
                if (this._compiled) { this._compiled = false; pt.reset(); }   // skipped dispatches counted as samples
                if (accel?.busy) { await wait(20); continue; }   // the scene going over to the accelerator
                // as many samples this frame as the budget allows (a small bucket is one tile per sample)
                const perFrame = Math.max(1, Math.floor(backend.frameBudget / (w * h)));
                this.onUse?.();   // other players drew meanwhile
                this._tracing = true;
                this._accelScope = !!accel?.usable;
                const skipped = hooks?.skippedHere, skips = this._skips;
                try {
                    for (let i = 0; i < perFrame && progress() < samples; i++) backend.update();
                } finally {
                    this._tracing = false;
                    this._accelScope = false;
                }
                const left = !!hooks && hooks.skippedHere !== skipped;
                // one round on the GPU at a time (no queue piling up)
                if (accel?.forwardedThisRound) await accel.endRound().catch(() => {});
                else await device.queue.onSubmittedWorkDone();
                if (left) { this._compiled = true; continue; }   // counted, not traced: start over
                // the same while the library compiles the kernel itself, begun by the view before the job (_compiling does not
                // count that one): without this the buckets came back empty, a black picture that counted as finished
                if (this._skips !== skips) {
                    if (this._skipFailed) throw new Error(t('render.gpuError'));
                    this._compiled = true;
                    await wait(50);
                    continue;
                }
                onProgress?.(Math.min(progress() / samples, 1));
                const done = Math.floor(progress());
                if (onPartial && done >= nextPartial && done < samples) {
                    onPartial(await this._readOutput(backend.outputTarget, w, h), done);
                    while (nextPartial <= done) nextPartial *= 2;
                }
            }
            const data = await this._readOutput(backend.outputTarget, w, h);
            return passes ? { data, passes: await readPasses(this.renderer, w, h, samples, passes === 'matte') } : data;
        } finally {
            setPassesEnabled(false);
            camera.clearViewOffset();
            // the aspect from before – unless it was set meanwhile (window resized while this bucket ran: the old one
            // would distort the view until the next resize)
            if (camera.aspect === fullW / fullH) camera.aspect = before.aspect;
            camera.updateProjectionMatrix();
            setBucketRegion(null);
            backend.maxSamples = before.maxSamples;
            this.regionBusy = false;
            pt.updateCamera();   // back to the view (size follows in the next render())
        }
    }

    /** float RGBA of a storage texture (rows top to bottom; the copy pads rows to 256 bytes) */
    async _readOutput(texture, w, h) {
        // the library's output: one float layer per channel (r, g, b, a – three-gpu-pathtracer 0.0.29+) – read each
        // layer and interleave them to RGBA
        const there = this._acceleratedOutput(texture);
        if (there) {
            const layers = new Float32Array((await there.accel.readTexture(there.gpu, w, h, false, 4)).slice().buffer);
            const out = new Float32Array(w * h * 4);
            for (let c = 0; c < 4; c++) for (let i = 0; i < w * h; i++) out[i * 4 + c] = layers[c * w * h + i];
            return out;
        }
        const backend = this.renderer.backend;
        const layers = await Promise.all([0, 1, 2, 3].map(l => backend.copyTextureToBuffer(texture, 0, 0, w, h, l)));
        const out = new Float32Array(w * h * 4);
        const row = Math.ceil(w * 4 / 256) * 64;   // floats per padded row (should three return the row padding)
        layers.forEach((raw, c) => {
            const padded = raw.length !== w * h;
            for (let y = 0; y < h; y++) {
                const from = padded ? y * row : y * w;
                for (let x = 0; x < w; x++) out[(y * w + x) * 4 + c] = raw[from + x];
            }
        });
        return out;
    }

    /**
     * Distributed rendering: an image assembled from buckets (linear RGBA, rows top to bottom, w × h = the path
     * tracer's size) becomes the finished accumulation of `samples` samples – the rest of the chain (denoiser,
     * upscaler, image fade, lens effects, export) treats it like an own render. Every pixel's sample count is set to the
     * maximum and the sample rounds are played through without the kernel (one tile per round – the budget covers the
     * image) until the counters say done: it would skip every pixel anyway, so it need not be compiled – this computer
     * does not wait for its kernel before a job it does not render along (it compiles only once the view restarts). A
     * compile still running or finished meanwhile neither covers nor restarts the picture (render(), _injected).
     */
    async injectImage(data, w, h, samples) {
        if (!this.ready) throw new Error('path tracer not ready');
        this.onUse?.();
        const pt = this.pathTracer, backend = pt._pathTracer, gpu = this.renderer.backend;
        const shading = pt.getShadingModel();
        if (!shading.initialized) { shading.init(this.renderer); shading.initialized = true; }
        // what the next frame would take over and restart with (the view traced nothing yet – holdKernel): the kernel
        // variant render() picks (a pass job's – holdPassKernel), the camera, the size
        this._usePassKernel(this._passHold === true);
        this._applyCamera();
        // the picture keeps the job's samples; the view's own count from its next restart (a light-pass or distributed job
        // left the view at the job's 16 samples – setMaxSamplesLater below)
        const own = this._maxSamplesLater ?? this._settings.maxSamples;
        this._maxSamplesLater = null;
        pt.maxSamples = samples;
        pt.setSize(w, h);
        backend.setSize(w, h);
        pt.reset();   // clears the targets (creates them on the GPU) and the denoiser
        const write = (texture, array, bytesPerTexel, layer = 0) => gpu.device.queue.writeTexture({ texture: gpu.get(texture).texture, origin: { x: 0, y: 0, z: layer } }, array,
            { bytesPerRow: w * bytesPerTexel, rowsPerImage: h }, { width: w, height: h });
        // the output: one float layer per channel (three-gpu-pathtracer 0.0.29+)
        const channel = new Float32Array(w * h);
        for (let c = 0; c < 4; c++) {
            for (let i = 0; i < w * h; i++) channel[i] = data[i * 4 + c];
            write(backend.outputTarget, channel, 4, c);
        }
        // every pixel dispatched and at the sample count (the library's tally counts it finished – denoiser, complete)
        write(backend.sampleCountTarget, new Uint32Array(w * h).fill((SAMPLE_DISPATCHED_FLAG | samples) >>> 0), 4);
        const budget = backend.frameBudget;
        backend.frameBudget = w * h;
        this.renderer.compute = () => {};   // the rounds' only dispatch is the kernel's
        this._injecting = true;
        try {
            for (let i = 0; i < samples + 2 && (backend._completedSamples ?? 0) + (backend._tileProgress ?? 0) < samples; i++) backend.update();
        } finally {
            delete this.renderer.compute;
            this._injecting = false;
            backend.frameBudget = budget;
        }
        // the library compiles its kernels only while it has no render task (compileKernels) and renders nothing – not
        // even the denoise – while it counts them as compiling: a compile it began for the view before the job (stage
        // compiling) would never be seen finished with the rounds' task – drop the task then (the counts above stay; with
        // the samples complete the library starts no new one). Without a compile of its own the task stays: no kernel
        // build for a picture it does not trace
        if (backend.compiling) backend._renderTask = null;
        pt._lastSampleCounts = { min: samples, max: samples, avg: samples, finished: 1, samplesPerSecond: 0, renderTime: 0, elapsedTime: 0 };
        this.setMaxSamplesLater(own);
        this._injected = this._restarts;
        this._restarted = false;   // no first sample (it would build the kernel)
        this._holdShown = false;
        await gpu.device.queue.onSubmittedWorkDone();
    }

    /** adaptive sampling needs the megakernel (Vite patch rindr-adaptive) */
    get adaptiveSupported() {
        return this.supported && PATHTRACING.megakernel;
    }

    /** light passes need the megakernel (its patched variant – light-passes.js) */
    get lightPassesSupported() {
        return this.supported && PATHTRACING.megakernel;
    }

    /**
     * Light mix of a render with light passes (light-mix.js) – shown instead of the path tracer's picture until the next
     * restart; the denoiser denoises its passes (_denoiseLightMix) instead of the image. null ends it. Set right after
     * injectImage (that restart would end it).
     */
    setLightMix(mix) {
        const before = this.lightMix;
        this.lightMix = mix || null;
        this._mixDenoise = null;
        if (before && before !== mix) { this._mixAbort?.abort(); before.disposeTextures(); this.onLightMixEnd?.(); }
        if (mix) this.denoiser.reset();   // denoise again: its passes instead of the image
    }

    // The light passes through OIDN, one after the other, with full-size or windowed guides. The
    // denoiser counts as running meanwhile (status, pass segments), complete at the end; a restart aborts (reset)
    _denoiseLightMix() {
        const d = this.denoiser, mix = this.lightMix;
        if (d._running || d._complete || !mix) return;
        d._running = true;
        const abort = this._mixAbort = new AbortController();
        d._abort = () => abort.abort();
        this._mixDenoise = { n: 0, total: 1 };
        (async () => {
            const unet = await d._initUNet(true);
            if (abort.signal.aborted) return;
            const plan = this._denoisePlan(mix.width, mix.height);
            try {
                await mix.denoise(source => this._denoisePass(unet, source, plan, abort.signal, true), {
                    signal: abort.signal,
                    onProgress: (p, n, total, index) => { this._mixDenoise = { n, total, index }; },
                });
            } finally {
                if (!abort.signal.aborted) await this._releaseDenoiseMemory(unet);
            }
        })().catch(err => {
            if (abort.signal.aborted) return;
            console.warn('[Pathtracer] light pass denoise failed:', err);
            this._denoiseFailed();   // the passes left are saved as they are
        }).finally(() => {
            if (abort.signal.aborted || this.lightMix !== mix) return;
            d._running = false;
            d._complete = true;
            d._abort = null;
            this._mixDenoise = null;
        });
    }

    /**
     * A job with light passes: from now on the kernel variant with the passes for everything (the view's first sample,
     * the buckets, injectImage) – the normal kernel is not compiled for it. on = false (job over): the variant stays
     * for the picture shown until the next restart.
     */
    holdPassKernel(on) {
        this._jobEdge = 0;
        if (on) this._passHold = true;
        else if (this._passHold === true) this._passHold = this._restarts;
    }

    /**
     * The kernel with the light passes or the normal one – RINDR's kernel feature 'passes' (light-passes.js): reported to
     * the library by RINDR's shading model (RINDR_PASSES), its kernel is built anew (compiled asynchronously; the
     * browser's cache keeps both). True if it changed.
     */
    _usePassKernel(on) {
        on = !!on;
        if (kernelFeatures.passes === on) return false;
        kernelFeatures.passes = on;
        const pt = this.pathTracer;
        if (pt.getShadingModel().updateFeatures()) pt._pathTracer.rebuild();
        return true;
    }

    /**
     * The kernel variant with the light passes compiled (asynchronously, once per scene data) before a job – its buckets
     * would otherwise wait for it one by one. Returns when it is ready (holdPassKernel: usually already there).
     */
    async prepareLightPasses(cancelled = () => false) {
        this.onUse?.();
        const pt = this.pathTracer, backend = pt._pathTracer;
        { const shading = pt.getShadingModel(); if (!shading.initialized) { shading.init(this.renderer); shading.initialized = true; } }
        this.regionBusy = true;
        try {
            if (!this._usePassKernel(true)) return;   // already the variant (its node compiled)
            // one dispatch creates its pipeline (a finished image dispatches nothing – start over)
            backend.reset();
            this._tracing = true;
            try { backend.update(); } finally { this._tracing = false; }
            for (let i = 0; this._compiling && i < 6000 && !cancelled(); i++) await new Promise(resolve => setTimeout(resolve, 50));
            this._compiled = false;
        } finally {
            this.regionBusy = false;
        }
    }

    // Compile on a tiny surface. The encoder asks for consecutive bands, sharing one trace between
    // depth, IDs, albedo and normal. The full-image camera and random sequence are kept for each band. A restart in between
    // (scene changed) ends them with HelperPassesLost: the bands left would show another scene than the picture.
    async helperPasses(w, h) {
        this.onUse?.();
        const pt = this.pathTracer, version = this._restarts;
        const helpers = this._helpers ??= new this._GuideKernel({ ...PATHTRACING.denoiseMotion, samples: PATHTRACING.helperPassSamples, aov: true });
        const own = this._ownCompile = [];
        try {
            const { kernel, dispatch } = helpers.update(pt, 8, 8, pt.camera);
            this.renderer.compute(kernel, dispatch);
        } finally {
            this._ownCompile = null;
        }
        const compiled = Promise.all(own);
        this._trackCompile('helperPasses', compiled);
        await compiled;
        let first = -1, count = 0;
        return {
            band: (y, rows) => {
                if (this.pathTracer !== pt || version !== this._restarts) throw Object.assign(new Error('Render changed'), { name: 'HelperPassesLost' });
                if (y !== first || rows !== count) {
                    this.onUse?.();
                    helpers.trace(this.renderer, pt, w, rows, pt.camera, undefined, { x: 0, y, fullW: w, fullH: h });
                    first = y;
                    count = rows;
                }
                return helpers;
            },
            release: () => helpers.release(),
        };
    }

    // Render one frame. Returns false if path tracing is not possible (yet).
    // rasterize: draws the raster image. As long as the path tracer has no complete image yet
    // (fadeState < 1), it is drawn AFTER the path tracer and covers it completely.
    // Background: the path tracer's blit is not transparent at opacity 0 (colour is
    // added), and right after a reset its buffer still contains the old image – both let
    // the previous rendering in the old perspective shine through.
    render(rasterize) {
        if (!this.enabled || !this.ready || this.interacting || this.error || this.suspended || this.regionBusy) return false;
        // nothing to trace: the canvas a pixel or two small (window squeezed, e.g. by docked dev tools; screenshots in
        // headless tests shrink it to 1 × 1) – × renderScale rounds down to 0, and the library's size sync dispatched
        // its clear and tile kernels with 0 workgroups (WebGPU warning "workgroup count of 0"). The raster draws instead
        const size = this.traceSize();
        if (!size.w || !size.h) return false;
        const pt = this.pathTracer;
        // a job with light passes renders everything with their kernel variant (passes off it traces the same as the
        // normal one) – compiled once instead of both; its picture stays, the next restart goes back to the normal kernel
        const hold = this._passHold === true || (this._passHold !== null && this._passHold === this._restarts);
        if (!hold) this._passHold = null;
        if (this._usePassKernel(hold)) pt.reset();
        const injected = this._injected === this._restarts;
        if (this.holdKernel && !injected) { rasterize(); return true; }
        // kernel compiling asynchronously: raster image meanwhile; afterwards start over (the frames without
        // dispatch were counted as samples) – not for an injected picture (until the next restart)
        if (this._compiling && !injected) { rasterize(); return true; }
        if (this._compiled && !injected) {
            this._compiled = false;
            pt.reset();
            this._firstSample ||= performance.now();
        }
        // HQ accelerator (native/accelerator.js): its round still running or the picture coming back – the picture shown,
        // nothing traced (the denoiser waits too: it needs the program's last picture)
        const accel = this._accelerator();
        // the samples of this picture went to the accelerator, its first picture not back yet: the browser's output is still
        // empty – the raster view covers it (else black for a moment after every restart)
        const accelCover = !!accel && this._accelRestart === this._restarts && this._accelPulled !== this._restarts && !this._motion;
        if (accel) this._finishAccelerated(accel, pt);
        // (not while orbiting: the browser traces those frames itself – waiting showed its empty picture for a frame)
        if (accel?.busy && !this._motion) {
            pt.pause = true;
            try { pt.renderSample(); } finally { pt.pause = false; }
            if (pt.fadeState < 1 || (this._holdShown && this._holdCover) || accelCover) rasterize();
            return true;
        }
        this._prepareDenoiser();
        this._prepareDenoiseImage();
        this._prepareMotionDenoiser();
        // the library's megakernel came from the program while the browser still compiles its own (accelerator.js
        // _early): nothing traces it until the program can take the samples (the scene going over) – or, orbiting or
        // without the program, until the browser's own is there. Raster view meanwhile, as while compiling
        // (orbiting over first – released, hold time elapsed: back to full quality, restart; the release missed – no end of
        // the interaction while orbiting: ended like a release. Standing still, the program takes the samples)
        const m = this._motion;
        if (m && !m.end && !this._dragging) m.end = performance.now();
        if (m?.end && performance.now() - m.end > this.motion.holdMs) this._exitMotion();
        const skipped = accel?.skippedHere;
        if (accel?.waitsHere(!this._motion) && !injected) { rasterize(); return true; }
        this._tracing = true;
        // the samples of a still camera go to the program (orbiting stays here: its picture is needed every frame)
        this._accelScope = !!accel?.usable && !this._motion;
        // a picture for a file still refining: the library's output as it is, without the image chain (its upscaler slot)
        const bare = this._bareOutput(), chain = pt._upscaler;
        if (bare) pt._upscaler = null;
        try {
            this._renderPathTraced(pt);
        } finally {
            this._tracing = false;
            this._accelScope = false;
            if (bare) pt._upscaler = chain;
        }
        if (bare) this._holdUntilFirst();   // (else in the chain: _fade)
        // dispatches of it left out: counted as samples by the library – start over once it traces (as after a compile)
        const left = !!accel && accel.skippedHere !== skipped;
        if (left) { this._compiled = true; this._skips = (this._skips || 0) + 1; }
        if (accel?.forwardedThisRound) this._acceleratedRound(accel, pt);
        else this._readTimestamps();
        // the scene's transfer put off for this picture: now that it is finished (denoised and faded in – not during the
        // denoiser: that slowed it down)
        if (accel?._deferred && this.getStatus().phase === 'done') accel.prefetch();
        if ((this._compiling || left) && !injected) { rasterize(); return true; }
        const accelCovers = !!accel && this._accelRestart === this._restarts && this._accelPulled !== this._restarts && !this._motion;
        if (pt.fadeState < 1 || (this._holdShown && this._holdCover) || accelCovers) rasterize();

        // update the sample count for the display occasionally (it is a GPU readback)
        const now = performance.now();
        if (!this._isDone() && now - this._lastCount > PATHTRACING.countInterval) {
            this._lastCount = now;
            pt.getSampleCountsAsync();
        }
        if (engine.queue.length) this._handOver();   // picture finished: the next HQ player (several on the page)
        return true;
    }

    // GPU time of the path tracer's dispatches – of the kernels that steer the budget only (the megakernel, the photon
    // kernel), each compute pass of them on its own: three.js' GPUTimer around the start of the pass (it writes its queries
    // there and is read back with the frame). The queue (onSubmittedWorkDone) measured latency incl. presenting, not GPU
    // work. Without the 'timestamp-query' feature the budget stays at PATHTRACING.startFrameBudget.
    _installTimestamps() {
        const backend = this.renderer.backend;
        if (!backend?.hasFeature?.('timestamp-query')) return;
        const timer = new GPUTimer(this.renderer);
        const begin = backend.beginCompute.bind(backend);
        backend.beginCompute = group => {
            const kind = !this._tracing ? null
                : group === this.pathTracer?._pathTracer?.kernel?.kernel ? 'kernel'
                : group === this._caustics?._kernel ? 'photons' : null;
            if (!kind) return begin(group);
            timer.begin();
            let result;
            try { begin(group); } finally { result = timer.end(); }
            this._timings.push({ kind, result, restart: this._restarts });
        };
        this._timings = [];
        this._timestamps = true;
    }

    // longest megakernel dispatch of the frames since the last read → paths per dispatch (refining) or the resolution
    // (orbiting: one dispatch per frame). Every device: aims at PATHTRACING.frameTargetMs per dispatch – fixed values
    // fitted one GPU at Full HD; at 4K / on slower GPUs single dispatches came close to the GPU watchdog (Windows TDR
    // ~2 s: DXGI_ERROR_DEVICE_HUNG, the WebGPU device is lost).
    _readTimestamps() {
        if (!this._timestamps || this._tsPending) return;
        // only frames in which the kernel really traced: while it compiles the dispatches are skipped, a finished image
        // returns at once – those near-zero times let the budget grow to the maximum before anything was measured
        const inner = this.pathTracer?._pathTracer;
        const traced = !this._compiling && !this._compiled && !this._isDone() && !(this.pathTracer.maxSamples > 0 && inner?._completedSamples >= this.pathTracer.maxSamples);
        // a skipped dispatch since the last read: its pass (empty) is among the queries – drop this read
        const skips = this._skips || 0, clean = skips === this._lastSkips;
        this._lastSkips = skips;
        // (a restart forgets them: the picture before may have been far cheaper – its times arriving late put up to 64
        // dispatches of wool into one frame, the GPU was busy for seconds and the browser gave its GPU process up)
        // – not while orbiting: every frame restarts there, with the same materials
        const motion = !!this._motion, restart = this._restarts;
        const timings = motion ? this._timings : this._timings.filter(t => t.restart === restart);
        this._timings = [];
        if (!traced || !clean || !timings.length) return;   // drop those times
        this._tsPending = true;
        Promise.all(timings.map(({ kind, result }) => result.then(r => ({ kind, ms: r?.delta ?? 0 })))).then(times => {
            this._tsPending = false;
            let ms = 0, photonMs = 0;
            for (const { kind, ms: d } of times) {
                if (kind === 'kernel') ms = Math.max(ms, d);
                else photonMs = Math.max(photonMs, d);
            }
            if (photonMs > 0) this._caustics.adapt(photonMs, PATHTRACING.frameTargetMs * (this.gpuCautious ? 0.5 : 1) * PATHTRACING.caustics.frameShare);
            if (ms > 0 && (motion || this._restarts === restart)) this._adapt(ms, motion);
        }, () => { this._tsPending = false; });
    }

    _adapt(ms, motion) {
        const pt = this.pathTracer;
        if (!pt || !this.ready || motion !== !!this._motion) return;
        const target = PATHTRACING.frameTargetMs * (this.gpuCautious ? 0.5 : 1);
        if (motion) {
            this._motionMs = ms;
            // in steps and at most twice a second – every resolution change reallocates the buffers
            const now = performance.now();
            if (now - this._motionScaleAt < 500) return;
            const want = Math.min(Math.max(this._motionScale * Math.sqrt(target / ms), 0.35), 1);
            if (Math.abs(want - this._motionScale) < 0.15 && want < 1) return;
            if (want === this._motionScale) return;
            this._motionScale = want > 0.95 ? 1 : want;
            this._motionScaleAt = now;
            pt.renderScale = Math.min(this.motion.renderScale, this._motion.saved.renderScale) * this._motionScale;
            return;
        }
        this._frameMs = this._lastFrameMs = ms;
        this._heavyUnmeasured = false;
        const set = f => { pt.frameBudget = Math.round(Math.min(Math.max(pt.frameBudget * f, PATHTRACING.minFrameBudget), PATHTRACING.frameBudget)); };
        // tiles cost very differently (empty background ~1 ms, the model many times that): shrink at once on a slow
        // one, grow only once a whole sample has run – by its most expensive tile
        if (ms > target) { set(Math.max(target / ms, 0.5)); this._sampleMax = 0; return; }
        this._sampleMax = Math.max(this._sampleMax || 0, ms);
        const done = pt._pathTracer?._completedSamples ?? 0;
        if (done === this._sampleSeen) return;
        this._sampleSeen = done;
        const worst = this._sampleMax;
        this._sampleMax = 0;
        set(Math.min(target / Math.max(worst, 0.5), worst < target / 3 ? 2 : 1.25));
    }

    // OIDN's guide kernel (pt-guides.js, see _create) – compiled asynchronously while the samples accumulate (its
    // first dispatch creates the pipeline, _ownCompile); the denoise waits for it. Once per scene data (pt._bvhData:
    // the kernel is built from it). Before, the library rasterized the guides with a shader variant of every material
    // (compiled here in advance, again with each material change).
    _prepareDenoiser() {
        if (!this.denoiseEnabled) return;
        const pt = this.pathTracer, key = pt._bvhData;
        if (!key || this._denoisePrep?.key === key) return;
        const prep = this._denoisePrep = { key, done: false };
        const t0 = performance.now();
        let job = null;
        try {
            const own = this._ownCompile = [];
            // Compilation needs only a scratch image, even for a very large export.
            const { kernel, dispatch } = this.denoiseGuides.update(pt, 8, 8, pt.camera);
            this.renderer.compute(kernel, dispatch);
            job = Promise.all(own);
            this._trackCompile('denoiseGuides', job);
        } catch (err) {
            console.warn('[Pathtracer] denoiser precompile failed:', err);
        } finally {
            this._ownCompile = null;
        }
        Promise.resolve(job).catch(err => console.warn('[Pathtracer] denoiser precompile failed:', err)).finally(() => {
            prep.done = true;
            debugLog(`[Pathtracer] denoiser guide kernel compiled in ${(performance.now() - t0).toFixed(0)} ms`);
        });
    }

    // oidn-webgpu compiles and allocates the row strips of an image size at its first denoise (~0.5–0.7 s on the
    // development GPU, 1600 × 900 and 4K) – prepared while the samples accumulate (prepareForImage; loads the network
    // then too). Once per size (the view's, a picture for a file, an injected one); not while orbiting (reduced size).
    _prepareDenoiseImage() {
        if (!this.denoiseEnabled || this._motion || this.regionBusy || this.holdKernel || this.denoiser.running
            || this.denoiser.complete || this.denoiseInput === 'texture') return;
        const size = this.pathTracer._pathTracer.getSize(new Vector2()), w = size.x, h = size.y;
        if (!(w > 0 && h > 0) || engine._denoiseSize === `${w}x${h}` || this._denoisePlan(w, h).stream) return;
        engine._denoiseSize = `${w}x${h}`;
        this.denoiser._initUNet(true).then(unet => unet.prepareForImage(w, h))
            .catch(err => console.warn('[Pathtracer] denoiser preparation failed:', err?.message || err));
    }

    // Image filter of the path traced image while orbiting and while it refines (motion.filter). The denoiser's
    // guides are traced with the path tracer's camera and scene (pt-guides.js) – fisheye, depth of field, mirrors,
    // glass, materials. Kuwahara only until its shaders are compiled for a new scene (_prepareMotionDenoiser).
    _filter(texture) {
        // a picture for a file: shown only scaled down while it refines – the filters' targets at its size (up to 50 MP)
        // would cost GPU memory and time every frame
        if (this.exportPicture) return texture;
        const mode = this.motion.filter;
        if (mode === 'denoise' && this._motionReady) {
            const iterations = this._denoiseIterations(texture);
            if (!iterations) { this.motionDenoiser.resetHistory(); return texture; }
            const pt = this.pathTracer, camera = pt.camera, s = this._filterState, lens = fisheyeParams();
            const spp = this._motion ? 0 : this._samplesNow();
            // refining: filter again only once a sample is complete (at 4K a sample takes several frames – filtering
            // every frame cost ~300 ms GPU per frame); the image chain keeps the last result meanwhile
            const whole = this._motion ? -1 : Math.floor(spp);
            if (!this._motion && s.out && s.whole === whole && s.restarts === this._restarts && s.input === texture && s.w === (texture.image?.width ?? texture.width)) return s.out;
            const w = texture.image?.width ?? texture.width, h = texture.image?.height ?? texture.height;
            // guide rays through the path tracer's offset of this frame (upscaling with history) or the pixel centre
            const jitter = this.guides.pixelJitter;
            if (PT_MOTION.fixedJitter.value) jitter.copy(PT_MOTION.jitter.value); else jitter.set(0.5, 0.5);
            // guides only when the view or the scene changed (restart = fewer samples: objects, materials, depth of
            // field …); while orbiting every frame
            if (this._motion || spp < s.spp || s.w !== w || s.h !== h || s.k !== lens.k || s.jx !== jitter.x || s.jy !== jitter.y
                || !s.view.equals(camera.matrixWorld) || !s.proj.equals(camera.projectionMatrix)) {
                this.guides.trace(this.renderer, pt, w, h, camera);
                s.view.copy(camera.matrixWorld);
                s.proj.copy(camera.projectionMatrix);
                Object.assign(s, { w, h, k: lens.k, jx: jitter.x, jy: jitter.y });
            }
            s.spp = spp;
            s.whole = whole;
            s.restarts = this._restarts;
            s.input = texture;
            return (s.out = this.motionDenoiser.render(texture, { guides: this.guides, camera, lens, iterations,
                temporal: Boolean(this._motion) && this.motion.temporal }));
        }
        if (mode !== 'kuwahara' && mode !== 'denoise') return texture;
        const radius = this._kuwaharaRadius(texture);
        return radius > 0 ? this.kuwahara.render(texture, radius) : texture;
    }

    // Upscaling with history while orbiting (motion-upscale.js, motion.taau, filter 'denoise'): every frame traced with
    // another known offset within the pixel and accumulated at screen size – edges and textures sharp after a few
    // frames instead of FSR's upscale of the reduced image. Otherwise FSR (if switched on), and as long as the image
    // that refines (or accumulates while the mouse is held still) has few samples, the history fades over it
    // (_seedWeight) – the samples of orbiting are not thrown away at the release.
    _upscale(texture, camera, width, height) {
        const up = this.motionUpscaler;
        if (this._taauActive() && this._taauFresh()) {
            return up.accumulate(texture, { guides: this.guides, camera: this.pathTracer.camera, lens: fisheyeParams(),
                jitter: PT_MOTION.jitter.value });
        }
        if (this.upscaleEnabled) texture = this.upscaler.upscale(texture, camera, width, height);
        const seed = this._seedWeight(camera);
        return seed > 0 ? up.blend(texture, seed) : texture;
    }

    _taauActive() {
        return Boolean(this._motion) && this.motion.taau && this.motion.filter === 'denoise' && this._motionReady && !this.lightMix;
    }

    // a new picture of this frame (camera moved: restarted) – not one accumulated over several frames while the mouse
    // is held still (traced with several offsets, then it refines like after the release)
    _taauFresh() {
        const inner = this.pathTracer._pathTracer;
        return !('_completedSamples' in inner) || inner._completedSamples <= this.motion.samples;
    }

    // share of the orbit history over the refining image: (H / (H + samples))² – after H samples a quarter, gone after
    // ~8 H; never in the final image, only for the view it was accumulated in
    _seedWeight(camera) {
        const up = this.motionUpscaler;
        if (!up.hasHistory) return 0;
        if (!this.motion.taau || this.motion.filter !== 'denoise' || this.lightMix || this._injected === this._restarts
            || !up.sameView(camera)) { up.dropHistory(); return 0; }
        if (this._isDone()) return 0;
        const n = up.seedSamples;
        const seed = (n / (n + this._samplesNow())) ** 2;
        if (seed < 0.01) { if (!this._motion) up.dropHistory(); return 0; }
        return seed;
    }

    // Soft transition (image-fade.js, user's wish: no jumps between the orbit preview and the sample stages): the
    // shown image moves towards the new one with time constant PATHTRACING.fadeMs. Cut (show at once): while
    // orbiting, after a new view (camera changed, e.g. fly-to – no cross-fade between two views) and after a
    // pause of the path tracer (raster preview while editing – the old image shows the old state).
    // without a fade: a restart's first sample still incomplete – the raster image covers it (render())
    _holdUntilFirst() {
        if (!this._holdShown) return;
        this._holdCover = !this._firstSampleDone();
        if (!this._holdCover) this._holdShown = false;
    }

    _fade(texture, camera) {
        const b = this._blend, tau = PATHTRACING.fadeMs;
        // no fade (or a picture for a file – two more targets at its size): the picture as it is; a restart's first
        // sample still incomplete – the raster image covers it meanwhile (render())
        if (!(tau > 0) || this.exportPicture) {
            b.rest = 0;
            this._holdUntilFirst();
            return texture;
        }
        const now = performance.now(), dt = now - b.last;
        const moved = !b.view.equals(camera.matrixWorld) || !b.proj.equals(camera.projectionMatrix);
        const cut = Boolean(this._motion) || dt > 100 || moved;
        const k = cut ? 1 : 1 - Math.exp(-dt / tau);
        // the image shown before is outdated: the path tracer was not shown in the last frame (paused, other view
        // mode, parts fading in) or the view changed – by frames, not time (slow frames of large scenes are no pause)
        const frame = this.renderer.info.frame, stale = moved || frame - b.frame > 1;
        b.frame = frame;
        b.last = now;
        b.view.copy(camera.matrixWorld);
        b.proj.copy(camera.projectionMatrix);
        // the final image is reported done only once the earlier ones have faded out (export/AI take the next frame)
        b.rest = this._isDone() ? b.rest * (1 - k) : 1;
        if (!b.prepared) {   // first use: compile asynchronously, show the image as it is meanwhile
            b.prepared = true;
            b.ready = false;
            this.imageFade.compile(texture).catch(err => console.warn('[Pathtracer] fade precompile failed:', err))
                .finally(() => { b.ready = true; });
        }
        if (!b.ready) { b.rest = 0; return texture; }
        const size = this.renderer.getDrawingBufferSize(new Vector2());
        // restart whose first sample is still being computed: keep the image shown before (k 0) instead of a half
        // tiled one; then it fades in as usual. Unless that image is outdated (stale, e.g. back to HQ after playing
        // an animation) – it flashed up before the new one; the raster image covers the path tracer meanwhile
        // (render()) and the first sample fades in over it (onRestart)
        let cover = false;
        if (this._holdShown) {
            if (stale) this._holdCover = true;
            if (!this._firstSampleDone()) {
                if (this._holdCover) return texture;
                return this.imageFade.render(texture, 0, Math.max(size.x, 1), Math.max(size.y, 1));
            }
            this._holdShown = false;
            cover = this._holdCover;
            this._holdCover = false;
        }
        if (cover) this.onRestart?.();
        return this.imageFade.render(texture, cover ? 1 : k, Math.max(size.x, 1), Math.max(size.y, 1));
    }

    /** the next frame shows the picture at once (no fade – the transparent PNG captures a changed mix right away) */
    showNow() {
        this._blend.last = -Infinity;
    }

    _fadeSettled() {
        // (shown without the upscaler so far – fsr-upscale.js: the next frames bring it)
        return this._blend.rest < 1 / 256 && !(this.upscaleEnabled && this.upscaler?.waiting);
    }

    // samples per pixel so far – from the megakernel's tile progress (CPU, no readback)
    _samplesNow() {
        const pt = this.pathTracer, inner = pt._pathTracer;
        return Math.max(1, '_completedSamples' in inner ? inner._completedSamples + inner._tileProgress : pt._lastSampleCounts.avg);
    }

    // à-trous passes of the denoiser: all while orbiting, afterwards fewer with the samples (the noise halves every
    // 4 samples, one pass less per doubling) but at least 2 until the final image (1 left visible grain); 0 = none
    _denoiseIterations(texture) {
        const n = PATHTRACING.denoiseMotion.iterations;
        if (this._motion) return n;
        if (texture === this.denoiser.texture || this._isDone()) return 0;   // final image
        return Math.min(Math.max(Math.ceil(n - Math.log2(this._samplesNow())), 2), n);
    }

    // The motion denoiser's shaders (guide kernel, full-screen passes) – compiled asynchronously while the image
    // accumulates; built on the first orbit they blocked the main thread and the GPU process. Once per scene data
    // (pt._bvhData, new with setScene): until then the image filter is Kuwahara, afterwards the denoiser stays on –
    // the filter must not change by itself (user). Material/environment changes need no new kernel (the scene
    // data's buffers are updated in place; with them in the key the filter fell back to Kuwahara on each HDRI
    // change).
    _prepareMotionDenoiser() {
        if (this.motion.filter !== 'denoise') return;
        const pt = this.pathTracer, key = pt._bvhData;   // guide kernel per scene data
        if (!key || this._motionPrep?.key === key) return;
        const prep = this._motionPrep = { key, done: false };
        const t0 = performance.now();
        let job = null;
        try {
            const output = pt._pathTracer.outputTarget;
            const w = Math.max(output.image?.width ?? output.width ?? 1, 1), h = Math.max(output.image?.height ?? output.height ?? 1, 1);
            // compiled for the texture the image chain gets (the library's input target: a 2D half float picture). Not
            // the output target – a layered texture with the same cache key in three gives the shaders a 2D-array
            // binding, which the 2D input then no longer fits (render pipeline invalid, HQ switched off)
            const source = pt._inputTarget?.texture
                ?? (this._chainStandIn ??= new RenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false })).texture;
            // the guide kernel: its first dispatch creates the pipeline – asynchronously (_ownCompile), skipped meanwhile
            const own = this._ownCompile = [];
            const { kernel, dispatch } = this.guides.update(pt, w, h, pt.camera);
            this.renderer.compute(kernel, dispatch);
            this._ownCompile = null;
            this._filterState.w = 0;   // trace the guides again at the first use
            job = Promise.all([Promise.all(own), this.motionDenoiser.compile(source, this.guides), this.motionUpscaler.compile(source, this.guides)]);
            this._trackCompile('motionDenoiser', job);
        } catch (err) {
            console.warn('[Pathtracer] motion denoiser precompile failed:', err);
        } finally {
            this._ownCompile = null;
        }
        Promise.resolve(job).catch(err => console.warn('[Pathtracer] motion denoiser precompile failed:', err)).finally(() => {
            prep.done = true;
            if (this._motionPrep === prep) this._motionReady = true;
            debugLog(`[Pathtracer] motion denoiser shaders compiled in ${(performance.now() - t0).toFixed(0)} ms`);
        });
    }

    // Kuwahara brush radius in pixels of the path traced image (0 = no filter). While orbiting the configured size
    // on the reduced image. Afterwards the same size on screen at first, shrinking with the samples (noise ∝
    // 1/√samples, towards maxSamples another factor down to ½) but at least 1 px until the final image (denoised,
    // or maxSamples without denoiser) – the painted image gets finer and finer up to the final one instead of
    // showing the noisy accumulation (user's wish).
    _kuwaharaRadius(texture) {
        const base = PATHTRACING.kuwahara.radius;
        if (this._motion) return base;
        const pt = this.pathTracer;
        if (texture === this.denoiser.texture || this._isDone()) return 0;   // final image
        const scale = pt.renderScale / Math.min(this.motion.renderScale, pt.renderScale);
        const spp = this._samplesNow();
        const radius = base * scale / Math.sqrt(spp);
        // endless accumulation (maxSamples 0): fades out on its own
        if (pt.maxSamples <= 0) return radius >= 0.75 ? radius : 0;
        return Math.max(1, radius * (1 - 0.5 * Math.min(spp / pt.maxSamples, 1)));
    }

    // the page's HQ accelerator once it is there (its loss restarts the picture here)
    // Its scope is the library's sample step only (backend.update: the megakernel, the adaptive sampler it calls) – not
    // the image chain drawn in the same frame (filters, fade: they stay here)
    _accelerator() {
        const accel = getAccelerator();
        if (!accel) return null;
        if (!this._accelHooked) {
            this._accelHooked = true;
            accel.lostListeners.add(() => { if (this.pathTracer && this.ready) this.pathTracer.reset(); });
            // the scene's first transfer only when the browser would not finish this picture sooner (its pace measured by
            // the accelerator: ≈ 60 MB/s over a socket – a short picture of a large scene was slower with it –, ≈ 400 MB/s in
            // a window of the program); else after the picture (prefetch in render)
            // (the browser's pace measured here over ≥ 1 s from its second sample – the library's samplesPerSecond counts from
            // the restart with the kernel's compile in it, and the first samples run slower (warming up): both far too slow,
            // the transfer always seemed worth it and slowed the browser's picture down)
            let pace = null;
            accel.worthIt = bytes => {
                const pt = this.pathTracer;
                if (this.regionBusy || !pt || !(pt.maxSamples > 0)) return true;   // buckets, endless samples
                const inner = pt._pathTracer;
                const done = (inner?._completedSamples ?? 0) + (inner?._tileProgress ?? 0), now = performance.now();
                if (done < 2) return null;
                if (!pace || done < pace.samples) { pace = { samples: done, at: now }; return null; }   // (restart: anew)
                if (now - pace.at < 1000 || done <= pace.samples) return null;   // the browser's pace not known yet
                const rate = (done - pace.samples) / (now - pace.at);   // samples per ms
                const remainingMs = (pt.maxSamples - done) / rate;
                return remainingMs > 2 * bytes / accel.bytesPerMs;
            };
        }
        const backend = this.pathTracer?._pathTracer;
        if (backend && !backend.__accelScoped) {
            backend.__accelScoped = true;
            const update = backend.update;
            backend.update = (...a) => {
                accel.scope = !!this._accelScope;
                try { return update.apply(backend, a); } finally { accel.scope = false; }
            };
            // the sample counts (progress, done): since 0.0.29 a kernel tallies the per-pixel counts on the GPU – where
            // the program holds them, it tallies there (in scope: a kernel reading its data runs there; the read-back
            // is filled from there). Its dispatches are submitted before the first await
            const measure = backend._measureSampleCounts;
            if (measure) backend._measureSampleCounts = (...a) => {
                accel.scope = true;
                try { return measure.apply(backend, a); } finally { accel.scope = false; }
            };
        }
        return accel;
    }

    // a frame's samples ran on the program: its GPU time steers the budget (the browser's timestamps saw empty passes);
    // the picture comes back into the output texture every so often and after the last sample (before the denoiser)
    _acceleratedRound(accel, pt) {
        this._skips = (this._skips || 0) + 1;   // drop the browser's timestamp read of this frame
        const backend = pt._pathTracer;
        const output = this.renderer.backend.get(backend.outputTarget)?.texture;
        // this picture's first one from there at once (soon) – shown only if this picture is still the one (not orbiting,
        // not restarted meanwhile); until then the raster view covers the empty output (render: accelCover)
        const restart = this._restarts;
        this._accelRestart = restart;
        const pull = output && accel.holds(output) ? [output] : [];
        if (!pull.length) this._accelPulled = restart;   // (nothing there to bring back – nothing to cover)
        accel.endRound({ pull, final: this._isDone(), soon: this._accelPulled !== restart,
            wanted: () => !this._motion && this._restarts === restart }).then(r => {
            if (r?.ms > 0 && this._restarts === restart) this._adapt(r.ms, false);
            if (r?.pulled) this._accelPulled = restart;
        }, () => { this._accelPulled = restart; /* lost: lostListeners restart */ });
    }

    // All samples there (known from the counts, frames after the last round): the finished picture from the program before
    // the denoiser starts – else it took the last intermediate one (up to PULL_MS old, or only the first tile)
    _finishAccelerated(accel, pt) {
        if (accel.busy || this._motion || !(pt.maxSamples > 0) || !(pt._lastSampleCounts?.min >= pt.maxSamples)) return;
        const output = this._pictureAway(accel), restart = this._restarts;
        if (!output) return;
        accel.bringBack().catch(() => {}).then(() => {   // (lost: lostListeners restart)
            this._accelPulled = restart;
            if (accel.newer(output)) this._accelFinal = restart;   // could not be read: on with what is here
        });
    }

    // the output texture while the program has a newer picture of it than the browser, else null
    _pictureAway(accel) {
        const output = accel && this.renderer.backend.get(this.pathTracer._pathTracer.outputTarget)?.texture;
        return output && accel.newer(output) && this._accelFinal !== this._restarts ? output : null;
    }

    /** the accelerator holds the up-to-date output (buckets: read there) */
    _acceleratedOutput(texture) {
        const accel = getAccelerator(), gpu = this.renderer.backend.get(texture)?.texture;
        return accel && gpu && accel.holds(gpu) ? { accel, gpu } : null;
    }

    _renderPathTraced(pt) {
        // (orbiting over: render(), before it waits for a kernel)
        // camera (or dragged slider) still while the mouse stays pressed: full quality already – every sample from now
        // on counts for the final image (before, the reduced ones accumulated meanwhile were thrown away at the
        // release); the orbit history fades over the new image (_seedWeight), the next move orbits again. At least a
        // few frames without a change, not only the time: a slow frame is no standstill
        const m = this._motion;
        if (m && !m.end && this._dragging && this.motion.stillMs > 0) {
            if (m.seen !== m.moved) { m.seen = m.moved; m.still = 0; } else m.still++;
            if (m.still >= 3 && performance.now() - m.moved > this.motion.stillMs) this._exitMotion();
        }
        // outside orbiting the resolution of the settings – should anything have left a reduced one behind
        if (!this._motion && pt.renderScale !== this._settings.renderScale) {
            console.warn(`[Pathtracer] resolution ${pt.renderScale} left behind, back to ${this._settings.renderScale}`);
            pt.renderScale = this._settings.renderScale;
        }
        const traced = this._syncSize();
        setTextureLodCamera(pt.camera, this.textureLod, traced.h);   // ray cones of the texture filtering (texture-lod.js)
        // three-gpu-pathtracer 0.0.29+: an image within the frame budget takes budget ÷ pixels samples per update – RINDR
        // sets the samples per frame itself (orbiting: motion.samples; refining: the extra updates from the GPU time of a
        // dispatch), so one each. Without this the orbit budget (the whole image in one tile) ran every sample up to the
        // maximum in each orbit frame, and the timing saw a finished picture (no GPU time read while orbiting). Again
        // before the sample below: a camera change may start orbiting in between (_applyCamera → _enterMotion)
        const oneSample = () => { if (pt.frameBudget > traced.w * traced.h) pt.frameBudget = Math.max(traced.w * traced.h, 1); };
        oneSample();
        // upscaling with history: one known offset within the pixel per frame (motion-upscale.js)
        const fixed = this._taauActive();
        PT_MOTION.fixedJitter.value = fixed ? 1 : 0;
        if (fixed) PT_MOTION.jitter.value.copy(this.motionUpscaler.nextJitter());
        // while orbiting possibly several samples per frame (the whole image is one tile then)
        if (this._motion && !this._pendingCameraUpdate && !pt._pathTracer.compiling) {
            for (let i = 1; i < this.motion.samples; i++) pt._pathTracer.update();
        }
        // restart in the render loop, right before the next sample
        if (this._applyCamera() && this._fullFirst && pt.getShadingModel()?.initialized) { this._renderFirstSample(); this._restarted = false; }
        // (not before the library's first renderSample(): it initialises the material the kernel is built from)
        if (this._restarted && !this._motion && pt.getShadingModel()?.initialized) {
            this._restarted = false;
            if (!this._fullFirst) {
                this._fullFirst = true;
                this._fullFirstMin = pt.minSamples;
                pt.minSamples = 0;
            }
            this._renderFirstSample();
        }
        // glowing meshes as the caustics' photon sources (emitters.js): their triangles once per scene version
        this._updateEmitters(pt);
        // other GPU work waiting (yieldTo): the picture is shown, no sample – their readbacks queued behind the samples'
        // dispatches (user: no performance left for the material previews in HQ; a preview took 190 instead of 63 ms on
        // the dev GPU, the first one 0.8 instead of 0.08 s). Only over a picture with samples and a still camera: while
        // orbiting or right after a restart there is nothing to show – the view stayed black (user: "die kamera … bleibt
        // dann schwarz")
        const yielding = !this._motion && (pt._pathTracer?._completedSamples ?? 0) >= 1 && !!this.yieldTo?.();
        if (yielding) this._skips = (this._skips || 0) + 1;   // no kernel time in this frame (_readTimestamps)
        // caustics behind the samples: a frame with photons only (the picture is shown, no sample)
        const photonsOnly = !yielding && this._traceCaustics(pt);
        if (photonsOnly || yielding) pt.pause = true;
        oneSample();
        pt.renderSample();
        pt.pause = false;
        // cheap samples (adaptive sampling with most pixels finished, small images): several per frame up to the GPU time
        // target – with one per frame the GPU idled most of the frame (60 samples/s at most, a finished-looking image
        // at 2 ms per sample still took as long as before). The last measured dispatch sets the count; a restart
        // forgets it (the new picture may cost far more per sample – one frame must stay below the GPU watchdog)
        if (!photonsOnly && !yielding && !this._motion && !this._compiling && !pt._pathTracer.compiling && this._frameMs > 0 && !this._isDone()) {
            // a picture for a file: nobody watches its frames – more samples per frame (each dispatch a submit of its own
            // within frameTargetMs – the GPU watchdog sees no longer submit); fewer frames, fewer images drawn at its size
            const big = this.exportPicture && this.exportFrameMs > 0;
            const target = (big ? Math.max(this.exportFrameMs, PATHTRACING.frameTargetMs) : PATHTRACING.frameTargetMs) * (this.gpuCautious ? 0.5 : 1);
            const most = big ? Math.ceil(this.exportFrameMs / PATHTRACING.frameTargetMs) * PATHTRACING.maxDispatchesPerFrame : PATHTRACING.maxDispatchesPerFrame;
            // (not ahead of the caustics' photons, _traceCaustics)
            const extra = Math.min(Math.floor(target / Math.max(this._frameMs, 0.5)) - 1, most - 1,
                this._causticsLead());
            for (let i = 0; i < extra; i++) pt._pathTracer.update();
        }
        if (this._fullFirst) {   // first full-quality image is on screen: normal gate again
            this._fullFirst = false;
            pt.minSamples = this._fullFirstMin;
        }
        if (this._firstSample) {   // timing of the first frame (console, for comparisons on a real GPU)
            // The JS call only hands off the work; shader compilation + computation run afterwards in the
            // GPU process – only onSubmittedWorkDone() shows when the GPU is really done.
            const start = this._firstSample;
            this._firstSample = 0;
            debugLog(`[Pathtracer] first sample submitted after ${(performance.now() - start).toFixed(0)} ms (main thread)`);
            this.renderer.backend?.device?.queue.onSubmittedWorkDone()
                .then(() => debugLog(`[Pathtracer] first sample finished on the GPU after ${(performance.now() - start).toFixed(0)} ms (incl. shader compilation)`));
        }
    }

    // Caustics (caustics.js): photons of this frame into the grid before the samples that read it. The photon kernel is
    // loaded and compiled (asynchronously) with the mode; until then, and without glass or light from above, the glass
    // shadow stays transparent (CAUSTICS.on 0). Switching the lookup on restarts the picture. The grid survives camera
    // moves; a finished picture or the photons set (glassShadow.photons) stop the pass.
    // A photon costs about as much as a camera path: batches sized by their measured GPU time (caustics.frameShare of
    // the frame target), and the samples never ahead of the photons: until all of them are traced at most 1/caustics.lead
    // of the samples, in step with the photons – adaptive sampling may finish early, and its last samples are cheap
    // (with the photons in step over all samples it ended at 43 % of them); the GPU time in all is the same either way.
    // Behind: frames with photons only (two batches, true = no sample this frame).
    _traceCaustics(pt) {
        if (this._injected === this._restarts) return false;   // (a picture from buckets: switching the lookup would restart it)
        const on = this.glassShadow.mode === 'caustics' && kernelFeatures.current.has('caustics');
        const k = on ? this._causticsKernel() : null;
        const ready = !!k?.ready && k.prepare({ pathTracer: pt, env: this._envSum, version: this._causticsVersion,
            emitters: this._emitters?.info ? this._emitters : null });
        if ((CAUSTICS.on.value === 1) !== ready) {
            CAUSTICS.on.value = ready ? 1 : 0;
            pt.reset();
        }
        const target = this._causticsTarget();
        if (!ready || k.photons >= target || this._isDone() || this._motion) return false;   // (orbiting: frame rate first)
        k.trace(this.renderer, Math.min(k.batch, target - k.photons));
        // (with the HQ accelerator all photons first: it gets their table – tens of MB – once instead of with every frame)
        const behind = this._causticsLead() < 0 || (!!this._accelerator()?.usable && k.photons < target);
        if (behind && k.photons < target) k.trace(this.renderer, Math.min(k.batch, target - k.photons));
        return behind;
    }

    // Glowing meshes (emitters.js): the table of their triangles for the caustics' photons (as lights the library samples
    // them itself) – rebuilt when the scene data, transforms, materials or lights changed (the same version as the
    // caustics); a change restarts the picture.
    _updateEmitters(pt, restart = true) {
        if (restart && this._injected === this._restarts) return;
        const need = this.glassShadow.mode === 'caustics' && kernelFeatures.current.has('caustics');
        if (!need) {
            if (EMITTERS.count.value !== 0) { EMITTERS.count.value = 0; this._emittersVersion = -1; if (restart) pt.reset(); }
            return;
        }
        if (this._emittersVersion === this._causticsVersion) return;
        this._emittersVersion = this._causticsVersion;
        (this._emitters ??= new EmitterTable()).update(pt.scene);
        if (restart) pt.reset();
    }

    /**
     * The caustics for a picture outside the render loop, which otherwise prepares and traces them frame by frame
     * (_traceCaustics): photon kernel compiled, casters and lights taken over, CAUSTICS.on. Before a bucket all photons
     * (the first bucket of a scene waits for them, the others find them); photons = false: before a picture from buckets is
     * injected – only the source of the light beams. The caller restarts the picture (renderRegion, injectImage).
     */
    async prepareCaustics({ photons = true, signal } = {}) {
        const pt = this.pathTracer, device = this.renderer.backend.device;
        const check = () => { if (signal?.aborted) throw new DOMException('Bucket aborted', 'AbortError'); };
        this.onUse?.();
        this._updateEmitters(pt, false);
        let k = null;
        if (this.glassShadow.mode === 'caustics' && kernelFeatures.current.has('caustics')) {
            // (compiled within seconds; should that fail, the picture goes on without – transparent glass shadows)
            for (let i = 0; i < 4000 && !(k = this._causticsKernel()); i++) { check(); await new Promise(resolve => setTimeout(resolve, 15)); this.onUse?.(); }
        }
        const take = () => {
            this.onUse?.();   // other players drew meanwhile
            const ready = !!k?.ready && k.prepare({ pathTracer: pt, env: this._envSum, version: this._causticsVersion, emitters: this._emitters?.info ? this._emitters : null });
            CAUSTICS.on.value = ready ? 1 : 0;
            return ready;
        };
        if (!take() || !photons) return;
        const target = this._causticsTarget(), budget = PATHTRACING.frameTargetMs * (this.gpuCautious ? 0.5 : 1);
        while (k.photons < target) {
            // one batch on the GPU at a time, sized by the time it took
            while (k.photons < target) {
                check();
                const t0 = performance.now();
                k.trace(this.renderer, Math.min(k.batch, target - k.photons));
                await device.queue.onSubmittedWorkDone();
                k.adapt(performance.now() - t0, budget);
                if (!take()) return;   // (table too full: larger cells, the photons start over)
            }
            await k.checkedFill(this.renderer);
            if (!take()) return;
        }
    }

    // photons of the caustics per picture (glassShadow.photons in millions), 0 = off
    _causticsTarget() {
        return CAUSTICS.on.value === 1 && this._caustics ? Math.max(this.glassShadow.photons, 1) * 1e6 : 0;
    }

    // samples that may still run now without getting ahead of the photons (-1: wait; large without caustics)
    _causticsLead() {
        const target = this._causticsTarget(), max = this.pathTracer?.maxSamples ?? 0;
        if (!target || max <= 0 || this._caustics.photons >= target) return 1e9;
        const done = this.pathTracer._pathTracer?._completedSamples ?? this.samples;
        return Math.floor(this._caustics.photons / target * max / PATHTRACING.caustics.lead - done) - 1;
    }

    /** photons of the caustics so far (0 while they are off) */
    get causticPhotons() {
        return CAUSTICS.on.value === 1 && this.owner && this._caustics ? this._caustics.photons : 0;
    }

    // the photon pass: module loaded, kernels compiled asynchronously for the current scene data – null until ready
    _causticsKernel() {
        if (!this._causticsLib) {
            this._causticsLoad ??= import('./caustics-kernel.js').then(m => { this._causticsLib = m; });
            return null;
        }
        const k = this._caustics ??= new this._causticsLib.CausticsKernel(PATHTRACING.caustics);
        const bvhData = this.pathTracer._bvhData;
        if (k.compiledFor === bvhData && bvhData.fns.raycastFirstHit === k.compiledRay) return k;
        if (k.compiling) return null;
        k.ready = false;
        k.compiling = true;
        k.prepare({ pathTracer: this.pathTracer, env: null, version: -1 });
        const own = this._ownCompile = [];
        try {
            k.params.count.value = 0;
            for (const kernel of k.kernels) this.renderer.compute(kernel, [1, 1, 1]);
        } finally {
            this._ownCompile = null;
        }
        this._trackCompile('caustics', Promise.all(own));
        Promise.all(own).then(() => {
            k.compiling = false;
            k.compiledFor = bvhData;
            k.compiledRay = bvhData.fns.raycastFirstHit;
            k.ready = true;
            k.signature = '';   // clear again (the compile dispatch did nothing)
        });
        return null;
    }

    /** light beams (light-beams.js): the photon kernel with its beam pass – null while they are off or it is not ready
     *  (compiled asynchronously on first use) */
    get beamSource() {
        const k = this._beamsOn() ? this._caustics : null;
        if (!k?.ready || k.beamCompiling) return null;
        if (k.beamsFor === k.beamKernel) return k;
        k.beamCompiling = true;
        const own = this._ownCompile = [], kernel = k.beamKernel;
        try {
            k.params.count.value = 0;
            this.renderer.compute(kernel, [1, 1, 1]);
        } finally {
            this._ownCompile = null;
        }
        const ready = Promise.all(own);
        this._trackCompile('caustics', ready);
        ready.then(() => { k.beamsFor = kernel; }).finally(() => { k.beamCompiling = false; this.onBeams?.(); });
        return null;
    }

    /** light beams belong to the picture (a file waits until they are drawn – viewer.js beamsBusy) */
    get beamsWanted() { return this._beamsOn() && !!this._caustics?.ready; }

    // (the scene's own need too: CAUSTICS.on follows only with the next traced frame – while the kernel for changed materials
    // compiled, the beams went on through the new scene, through wool until the GPU was reset)
    _beamsOn() {
        return this.glassShadow.beams > 0 && this.owner && this.ready && CAUSTICS.on.value === 1
            && this.glassShadow.mode === 'caustics' && kernelFeatures.current.has('caustics');
    }

    // a camera change pending (restartCamera) taken over – true if there was one
    _applyCamera() {
        if (!this._pendingCameraUpdate) return false;
        this._pendingCameraUpdate = false;
        const pt = this.pathTracer;
        // the background's rotation follows the camera (updateEnvironment: only the parameters, the textures stayed)
        if (this.backgroundFollowsCamera) pt.updateEnvironment();
        pt.updateCamera();
        return true;
    }

    _canMotion() {
        return this.motion.enabled && this.enabled && this.ready && !this.error && !this.suspended;
    }

    // reduced settings for motion (once per motion; changing the resolution reallocates buffers)
    _enterMotion() {
        this._holdShown = this._holdCover = false;   // orbiting shows every frame anew
        if (this._motion) { this._motion.end = 0; return; }
        const pt = this.pathTracer;
        // what to return to: the settings, not the path tracer's current values – those may still be the reduced ones
        // or the first full sample's (minSamples 0, see _exitMotion); taken from there a reduced resolution became
        // the standing-still one for good (user: stuck at a fraction of the resolution, also after orbiting again)
        const saved = { renderScale: this._settings.renderScale, bounces: this.bounces,
            minSamples: this._fullFirst ? this._fullFirstMin : pt.minSamples,
            frameBudget: pt.frameBudget === MOTION_FRAME_BUDGET ? this._startBudget() : pt.frameBudget };
        this._motion = { saved, end: 0, moved: performance.now(), seen: 0, still: 0 };   // last change / frames since (_renderPathTraced: standstill)
        pt.renderScale = Math.min(this.motion.renderScale, saved.renderScale) * this._motionScale;   // learned from the GPU time
        pt.maxBounces = Math.min(this.motion.bounces, this.bounces);
        // glass and smooth mirrors keep the bounces of standing still (within this budget they are not counted, pt-motion.js)
        PT_MOTION.glassBounces.value = Math.max(this.bounces - pt.maxBounces, 0) + this.refractionBounces;
        PT_MOTION.mirrors.value = 1;
        pt.minSamples = 0;   // show immediately (otherwise the raster image covers it until the first sample is counted)
        // every frame starts over: the whole image in one dispatch. With the refining budget (learned per tile, small
        // for large scenes / 4K) the image was split into tiles and only the first one (bottom left) was ever traced
        // before the next camera change – the rest stayed black (quarters, black half)
        pt.frameBudget = MOTION_FRAME_BUDGET;
    }

    _exitMotion() {
        const m = this._motion;
        if (!m) return;
        this._motion = null;
        const pt = this.pathTracer;
        pt.renderScale = m.saved.renderScale;
        pt.frameBudget = m.saved.frameBudget;
        pt.maxBounces = this.bounces;
        PT_MOTION.glassBounces.value = this.refractionBounces;
        PT_MOTION.mirrors.value = 0;
        PT_MOTION.fixedJitter.value = 0;
        // show the first full sample immediately instead of the raster image (see _renderFirstSample)
        this._fullFirst = true;
        this._fullFirstMin = m.saved.minSamples;
        pt.minSamples = 0;
        this._pendingCameraUpdate = true;
    }

    // Wool: a path costs many times that of any other material (fibres in the ray test). Its first dispatches, unmeasured,
    // are the smallest and one per frame – with the size learned from the material before and several at once the GPU was
    // busy for > 2 s: the browser gave its GPU process up ("vkAcquireNextImageKHR hangs"), Windows would reset the GPU
    _heavy() { return kernelFeatures.current.has('wool'); }

    // paths per dispatch before anything is measured
    _startBudget() {
        return this.gpuCautious || this._heavy() ? PATHTRACING.minFrameBudget : PATHTRACING.startFrameBudget;
    }

    // Back from motion to full quality: the first sample at full resolution needs several frames
    // (megakernel: one tile per frame), until it is counted the raster image covered the path tracer –
    // the raster view "blipped" in between motion and full quality. Instead compute all tiles of the
    // first sample right away (one longer frame) and show it immediately (minSamples 0 for this frame).
    _renderFirstSample() {
        const pt = this.pathTracer, inner = pt._pathTracer;
        if (!('_tileProgress' in inner)) { this._fullFirst = false; pt.minSamples = this._fullFirstMin; return; }   // wavefront
        // the library compiles its kernel (0.0.29+: compileKernels in renderSample): no sample of our own meanwhile – an
        // update() now starts its render task, and with one running it never checks the compile again (stage stays
        // "compiling", nothing traces: HQ hung after a restart during a long compile, e.g. a material change while the
        // accelerator compiled too). The first sample then comes from renderSample once the kernel is ready
        if (inner.compiling) return;
        // the inner size change otherwise happens only in renderSample()
        const { w, h } = this._syncSize();
        const current = inner.getSize(new Vector2());
        if (current.x !== w || current.y !== h) inner.setSize(w, h);
        inner.lowResMode = false;
        // as many tiles as fit into PATHTRACING.firstSampleMs (tile time measured while refining); the rest follows
        // in the next frames while the previous image stays (_holdShown, _fade) – all tiles at once took seconds of
        // GPU time in one frame on large scenes at 4K
        // (not measured since the restart: at least as slow as the last one measured – with the target assumed, six tiles of
        // wool at 0.4 s each went out in one frame)
        const tileMs = Math.max(this._frameMs || Math.max(PATHTRACING.frameTargetMs, this._lastFrameMs || 0), 1);
        const tiles = this._heavyUnmeasured && this._heavy() ? 1 : Math.max(1, Math.floor(PATHTRACING.firstSampleMs / tileMs));
        for (let i = 0; i < Math.min(tiles, 64); i++) {
            inner.update();
            if (inner._tileProgress === 1) break;
        }
        this._holdShown = inner._tileProgress < 1;
    }

    // Image size from the canvas and renderScale – before renderSample(): the library resizes inside it only after
    // its "first frame since the reset" check, so that frame counted as low-res and traced nothing (opacity 0 →
    // the raster image covered the path tracer: Default view flashed up when orbiting/zooming began and whenever
    // the orbit resolution changed)
    _syncSize() {
        const { w, h } = this.traceSize();
        // adaptive sampling: the megakernel records every sample's moments – room for them before the first one
        const adaptive = this._adaptiveOn();
        if (adaptive) this.adaptiveSampler.ensure(w * h);
        ADAPTIVE.on.value = adaptive ? 1 : 0;
        this.pathTracer.setSize(w, h);
        return { w, h };
    }

    get noiseMap() { return this._noiseMap; }
    set noiseMap(on) {
        this._noiseMap = on;
        if (on) this.adaptiveSampler?.prepare();   // its overlay shader compiled before the map is due
    }

    _adaptiveOn() {
        return this.adaptive.enabled && this.adaptive.threshold > 0 && PATHTRACING.megakernel;
    }

    /** adaptive sampling on/off, threshold – the image starts over (finished pixels stay finished within a render) */
    setAdaptive(options) {
        Object.assign(this.adaptive, options);
        if (this.pathTracer) this.reset();
    }

    // After every full sample of the megakernel's render task (Vite patch rindr-adaptive): from minSamples on the blocks
    // below the threshold are marked done (adaptive-sampling.js: their pixels at the maximum – the library skips them
    // and its tally counts them finished: denoiser, 'complete'); once the counters come back without an active block,
    // the next full sample returns the maximum – the render task stops dispatching. Not while orbiting, for buckets
    // (their light passes divide by one sample count) or while an image is injected.
    _adaptiveCycle(backend, completed, task) {
        const max = backend.maxSamples, a = this.adaptive;
        if (task.done) return Math.max(completed, max);
        if (!this._adaptiveOn() || this._motion || this.regionBusy || this._injecting || backend.lowResMode || max <= 0 || completed >= max) return completed;
        const min = Math.max(4, Math.min(a.minSamples, Math.floor(max / 2)));
        const size = backend.getSize(_adaptiveSize), pixels = size.x * size.y;
        if (ADAPTIVE.capacity.value < pixels) return completed;   // its moments were not recorded
        // noise map before minSamples: from the second sample on, only shown (the estimate is coarse – nothing finishes)
        if (completed < min) {
            if (this._noiseMap && completed >= 2) this.adaptiveSampler.run(backend.sampleCountTarget, size, { threshold: a.threshold, minSamples: 2, maxSamples: max, mark: false, fresh: !task.ran });
            task.ran ||= this._noiseMap && completed >= 2;
            return completed;
        }
        this.adaptiveSampler.run(backend.sampleCountTarget, size, { threshold: a.threshold, minSamples: min, maxSamples: max, fresh: !task.ran });
        task.ran = true;
        this._adaptiveTask = task;
        if (!task.pending) {
            task.pending = true;
            this.adaptiveSampler.readCounts().then(c => {
                task.pending = false;
                task.stats = { active: c.active / Math.max(c.blocks, 1), samples: c.samples / Math.max(c.pixels, 1) };
                if (c.active === 0 && c.samples > 0) task.done = true;   // (no samples: the pass did not run)
            }).catch(err => { task.pending = false; console.warn('[Adaptive] reading the counters failed:', err); });
        }
        return completed;
    }

    /** share of the canvas' drawing buffer traced on top of renderScale: < 1 on HiDPI screens (see `hidpi`) */
    get sizeFactor() {
        return this.hidpi || this.fullResolution ? 1 : Math.min(1, 1 / (window.devicePixelRatio || 1));
    }

    /** the traced image size for the canvas as it is now */
    traceSize() {
        const size = this.renderer.getDrawingBufferSize(_size), scale = this.pathTracer.renderScale * this.sizeFactor;
        return { w: Math.floor(scale * size.x), h: Math.floor(scale * size.y) };
    }

    // first sample of the restart complete? (megakernel tile progress)
    _firstSampleDone() {
        const inner = this.pathTracer._pathTracer;
        return !('_tileProgress' in inner) || inner._completedSamples >= 1 || inner._tileProgress === 1;
    }

    _isDone() {
        const pt = this.pathTracer;
        if (pt.maxSamples <= 0) return false;
        if (this.denoiseEnabled) return this.denoiser.complete;
        // (without the denoiser, which waits for it: the finished picture back from the accelerator – an export took the
        // last intermediate one)
        return pt._lastSampleCounts.min >= pt.maxSamples && !this._pictureAway(getAccelerator());
    }

    /** State for diagnostics after a GPU reset (viewer.js keeps the last one): budget, dispatch times, sizes */
    diagnostics() {
        const pt = this.pathTracer, size = pt?._pathTracer?.getSize?.(new Vector2());
        return {
            memory: this._renderMemory(),
            phase: this.getStatus().phase, samples: Math.round(this.samples * 10) / 10, motion: !!this._motion,
            frameBudget: pt?.frameBudget ?? null, lastDispatchMs: Math.round(this._frameMs * 10) / 10,
            motionDispatchMs: Math.round((this._motionMs || 0) * 10) / 10, motionScale: Math.round(this._motionScale * 100) / 100,
            traceSize: size ? `${size.x}x${size.y}` : null, renderScale: pt?.renderScale ?? null,
            filter: this.motion.filter, temporal: this.motion.temporal, taau: this.motion.taau, bounces: this.bounces,
            refractionBounces: this.refractionBounces, timestamps: !!this._timestamps, cautious: this.gpuCautious,
        };
    }

    // Current state for the status display.
    // phase: unsupported | off | waiting | queued | bvh | compiling | error | preview | rendering | denoise-loading | denoising | done
    getStatus() {
        const status = {
            phase: 'off',
            samples: 0,
            maxSamples: this.maxSamples,
            progress: 0,
            denoise: this.denoiseEnabled,
            photons: this.causticPhotons,
        };
        if (!this.supported) return { ...status, phase: 'unsupported' };
        if (!this.enabled) return status;
        if (this.building) return { ...status, phase: 'bvh' };
        // not ready: waiting for its scene – or for the engine, which another player has (several on the page)
        if (!this.ready) return { ...status, phase: engine.owner && engine.owner !== this ? 'queued' : 'waiting' };
        if (this.error) return { ...status, phase: 'error', error: this.error };
        if (this.suspended) return { ...status, phase: 'suspended' };

        const pt = this.pathTracer;
        if (this.interacting) return { ...status, phase: 'preview' };
        // RINDR's own compiles or the library's (its kernel – `compiling`, no samples meanwhile)
        if (this._compiling || pt._pathTracer?.compiling) {
            // which shaders (status text: one entry each, the kernel with its size) and for how long
            const since = Math.min(...[...this._compileJobs].map(j => j.since), this._compiling ? this._compileStart : Infinity);
            return { ...status, phase: 'compiling', compileMs: Number.isFinite(since) ? performance.now() - since : 0,
                jobs: [...this._compileJobs].map(j => ({ key: j.key, bytes: j.bytes })) };
        }
        // orbiting: the preview accumulates while the camera rests with the mouse still pressed – the noise gets finer
        // (user); progress = its samples of the maximum, resolution = the preview's relative to standing still
        if (this._motion) {
            const still = this._motion.saved.renderScale || 1;
            const samples = Math.floor(this._samplesNow());
            return { ...status, phase: 'motion', samples, progress: Math.min(samples / Math.max(pt.maxSamples, 1), 1),
                resolution: Math.min(pt.renderScale / still, 1) };
        }

        const counts = pt._lastSampleCounts;
        status.samples = counts.avg;
        status.progress = pt.maxSamples > 0 ? Math.min(counts.avg / pt.maxSamples, 1) : 0;
        // adaptive sampling: the mean over the pixels, progress at least the share of finished blocks
        const adaptive = this._adaptiveTask?.stats;
        if (adaptive) {
            status.samples = adaptive.samples;
            status.adaptive = true;
            status.progress = Math.max(status.progress, 1 - adaptive.active);
        }

        if (this._isDone()) {
            // all samples there, but data still coming restarts the picture: not done yet (the status names what it waits for)
            const pending = this.pendingData?.();
            if (pending) return { ...status, phase: 'rendering', progress: 1, pending };
            if (this._fadeSettled()) return { ...status, phase: 'done', progress: 1, denoise: this.denoiseEnabled && !this.denoiser._failed };
            // final image still fading in (_fade) or shown without the upscaler so far (fsr-upscale.js)
            return { ...status, phase: this.denoiseEnabled ? 'denoising' : 'rendering', progress: 1 };
        }
        // all samples there, the denoiser's shaders are still compiling
        if (this.denoiseEnabled && this._denoisePrep && !this._denoisePrep.done && counts.min >= pt.maxSamples) {
            return { ...status, phase: 'denoise-loading', progress: 0 };
        }
        if (this.denoiseEnabled && this.denoiser.running) {
            // light passes: one after the other (the tile progress is that of the current pass)
            const m = this._mixDenoise;
            const progress = m ? Math.min((m.n + this.denoiseProgress) / Math.max(m.total, 1), 1) : this.denoiseProgress;
            return this.denoiseLoading
                ? { ...status, phase: 'denoise-loading', progress: 0 }
                : { ...status, phase: 'denoising', progress, passes: m ? { done: m.n, total: m.total, index: m.index } : undefined };
        }
        status.phase = 'rendering';
        return status;
    }
}

// a view's fields that are the engine's: its parts only for the owner (null for every other view – it behaves as before
// the path tracer was loaded), its state the same for all
for (const key of OWNED) {
    Object.defineProperty(PathTracingView.prototype, key, {
        get() { return engine.owner === this ? engine[key] : null; },
        set(v) { engine[key] = v; },
    });
}
for (const key of SHARED) {
    Object.defineProperty(PathTracingView.prototype, key, {
        get() { return engine[key]; },
        set(v) { engine[key] = v; },
    });
}
