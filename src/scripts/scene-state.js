// Save/restore the scene state (JSON, without geometry).
// Contains everything that, together with the model file, uniquely defines an image – the basis
// for later offloading path tracing to a render server (server loads model + state + HDRI).
//
//   model          name, type, file size (association with the model file; geometry itself is not included)
//   tessellation   quality level (STEP)
//   camera         position, target, focal length, depth of field (aperture, focus plane, bokeh)
//   environment    HDRI file (public/hdr), intensity, rotation, background, ground projection
//   lights         per light: kind, name, position, strength, colour, visible, kind-specific values (scene-lights.js)
//   pathtracing    bounces, resolution, max. samples, glossy filter, denoise, upscaling, glass shadows
//   slicer         section plane
//   models         (version 2) every loaded model: file (name, type, size), placement, translations/rotations,
//                  hidden/deleted nodes, material assignments – keys without the runtime prefix of additional
//                  models ('x<id>:'); the first one is the main model. Version 1 only knew the main model
//                  (model/nodes/assignments at the top level – still read, see sceneModels)
//   assets         list of the external files the scene needs (models, HDRI, missing textures) – the asset
//                  window checks it when opening
//   materials      all materials of the scene (like the material export)
//   models[].paths (stage 4, notes/player.md) the node path (player/part-paths.js) of every node and mesh key the model's
//                  entries use – a variant of the file (nodes added or reordered) still finds its parts by name
//
// Mesh keys (mesh.userData.key) and material origin (def.origin) are stable across reloads and
// quality levels; material IDs of STEP/import materials, however, are not.
import { viewAngle, setViewAngle } from './fisheye.js';
import * as THREE from 'three/webgpu';
import { normalizeHdri } from './hdri/hdri-model.js';
import { normalizeQuality } from './step-shared.js';
import { t } from './i18n.js';
import { debugLog } from './log.js';
import { partPaths } from './player/part-paths.js';

export const SCENE_FORMAT = 'step-viewer-scene';

/** a background as saved / given by the host page → { type, colors } or null (the built-in dark vignette) */
export function normalizeBackdrop(b) {
    if (!b || !['radial', 'linear', 'solid'].includes(b.type) || !Array.isArray(b.colors) || !b.colors.length) return null;
    // a CSS colour (THREE.Color would turn an unknown one into white with a warning)
    const hex = c => {
        if (typeof c !== 'string' || (typeof CSS !== 'undefined' && !CSS.supports('color', c))) return null;
        try { return '#' + new THREE.Color(c).getHexString(); } catch { return null; }
    };
    const colors = b.colors.slice(0, b.type === 'solid' ? 1 : 2).map(hex);
    if (colors.some(c => !c)) return null;
    if (b.type !== 'solid' && colors.length < 2) colors.push(colors[0]);
    // the look the colours were picked with (tone curve key, exposure) – without: given now (viewer.js applyBackground)
    const look = b.look && typeof b.look.curve === 'string' && Number.isFinite(b.look.exposure) ? { curve: b.look.curve, exposure: b.look.exposure } : undefined;
    return { type: b.type, colors, ...(look ? { look } : {}) };
}
const VERSION = 2;

const vec = v => v.toArray().map(x => +x.toFixed(6));

/**
 * @param {object} ctx  see viewer.js (sceneStateContext)
 */
// keys of a model in the Scene Graph sets: 'model', 'n<i>', 's<mesh key>' – additional models carry a prefix
const stripKey = (key, prefix) => (!prefix ? key : key.startsWith('s' + prefix) ? 's' + key.slice(1 + prefix.length) : key.startsWith(prefix) ? key.slice(prefix.length) : null);
const addKey = (key, prefix) => (!prefix ? key : key[0] === 's' ? 's' + prefix + key.slice(1) : prefix + key);

// Names of a model's keys (stage 4): node 'n<i>' → its path, mesh key → path of its node + '#' + its place among the
// node's meshes. Keys without the runtime prefix, as in the scene file. Without import nodes (e.g. splats): none.
function keyPaths(rm) {
    if (!rm.importNodes?.length) return null;
    const paths = partPaths(rm.importNodes).map(p => (p.root ? null : p.path));
    const node = new Map(), mesh = new Map();
    rm.nodeGroups.forEach((g, i) => { if (g && paths[i] != null) node.set('n' + i, paths[i]); });
    const index = new Map(rm.nodeGroups.map((g, i) => [g, i]));
    const counts = new Map();
    for (const m of rm.meshes) {
        let i;
        for (let o = m.parent; o && i === undefined; o = o.parent) i = index.get(o);
        if (i === undefined || paths[i] == null || !m.userData.key) continue;
        const k = counts.get(i) || 0;
        counts.set(i, k + 1);
        mesh.set(stripKey(m.userData.key, rm.prefix), `${paths[i]}#${k}`);
    }
    return { node, mesh };
}

/** State of one loaded model (ctx.runtimeModels() entry) */
function modelState(rm, sceneGraph) {
    const vecs = v => v.toArray().map(x => +x.toFixed(6));
    const scaleOf = xf => (xf.scale && (xf.scale.x !== 1 || xf.scale.y !== 1 || xf.scale.z !== 1) ? { scale: vecs(xf.scale) } : {});
    const rot = xf => [xf.rotation.x, xf.rotation.y, xf.rotation.z].map(r => +THREE.MathUtils.radToDeg(r).toFixed(4));
    const transforms = {};
    const rootXf = rm.root.userData.xf;
    // root: translation relative to the automatic centring
    if (rootXf) transforms.model = { offset: vecs(rootXf.offset.clone().sub(rm.root.userData.centerOffset || new THREE.Vector3())), rotation: rot(rootXf), ...scaleOf(rootXf) };
    // parts: only moved ones (restoring a scene gives parts an untouched transform – thousands of empty entries)
    rm.nodeGroups.forEach((g, i) => {
        const xf = g.userData.xf;
        if (!xf) return;
        const tr = { offset: vecs(xf.offset), rotation: rot(xf), ...scaleOf(xf) };
        if (!tr.scale && [...tr.offset, ...tr.rotation].every(x => x === 0)) return;
        transforms['n' + i] = tr;
    });
    // UV mapping per object (uv-mapping.js): model root 'model', groups 'n<i>'
    const mappings = {};
    if (rm.root.userData.mapping) mappings.model = { ...rm.root.userData.mapping };
    rm.nodeGroups.forEach((g, i) => { if (g?.userData.mapping) mappings['n' + i] = { ...g.userData.mapping }; });
    // material assignments: only deviations from the import default
    const assignments = {};
    for (const m of rm.meshes) {
        const id = m.material?.userData?.materialId;
        if (!id || id === m.userData.defaultMaterialId || !m.userData.key) continue;
        (assignments[id] ||= []).push(stripKey(m.userData.key, rm.prefix));
    }
    const own = set => [...set].map(k => stripKey(k, rm.prefix)).filter(k => k !== null && (rm.prefix || !/^s?x\d+:/.test(k)));
    // instances (duplicate.js): the blocks in their order and the nodes made unique – replayed first when loading
    const duplicates = rm.root.userData.duplicates?.length ? rm.root.userData.duplicates.map(d => ({ ...d })) : null;
    const unique = rm.nodeGroups.flatMap((g, i) => (g?.userData.unique ? [i] : []));
    // the names of every key used above
    const named = keyPaths(rm);
    const paths = {};
    if (named) {
        const name = k => { const n = k[0] === 'n' ? named.node.get(k) : named.mesh.get(k[0] === 's' ? k.slice(1) : k); if (n != null) paths[k[0] === 's' ? k.slice(1) : k] = n; };
        [...Object.keys(transforms), ...Object.keys(mappings)].filter(k => k !== 'model').forEach(name);
        [...own(sceneGraph.hiddenModel), ...own(sceneGraph.deleted), ...own(sceneGraph.lockedModel)].filter(k => k !== 'model').forEach(name);
        Object.values(assignments).flat().forEach(name);
    }
    return {
        file: rm.file,
        placement: rm.holder ? vecs(rm.holder.position) : null,
        ...(duplicates ? { duplicates } : {}),
        ...(unique.length ? { unique } : {}),
        count: rm.nodeGroups.length,
        transforms,
        hidden: own(sceneGraph.hiddenModel),
        deleted: own(sceneGraph.deleted),
        ...(own(sceneGraph.lockedModel).length ? { locked: own(sceneGraph.lockedModel) } : {}),   // locked nodes ('model', 'n<i>')
        assignments,
        ...(Object.keys(mappings).length ? { mappings } : {}),
        ...(rm.morphs && Object.keys(rm.morphs).length ? { morphs: rm.morphs } : {}),
        ...(rm.animation ? { animation: rm.animation } : {}),
        ...(rm.pose ? { pose: rm.pose } : {}),   // skeleton: bones posed by hand (an empty object = pose at import)
        ...(rm.poses ? { poses: rm.poses } : {}),   // skeleton: own poses of the pose list [{ name, values }]
        ...(rm.splatLook ? { splatLook: rm.splatLook } : {}),   // Gaussian splats: light (baked/surface/volume), override material
        ...(rm.volumeLooks ? { volumes: rm.volumeLooks } : {}),   // grid volumes: density, colour, anisotropy, glow (volume-look.js)
        ...(Object.keys(paths).length ? { paths: sortKeys(paths) } : {}),
    };
}

// Saved keys → keys of the loaded model (stage 4). With names (chunk.paths): by name first; a key whose name is not found
// keeps its number only while the tree has the same size. Without names: as before – transforms only with the same tree
// size, mesh keys and hidden/deleted/locked keys as they are.
function keyRemap(rm, chunk) {
    const sameTree = chunk.count == null || chunk.count === rm.nodeGroups.length;
    if (!chunk.paths) return { named: false, sameTree, node: k => (sameTree ? k : null), mesh: k => k };
    const named = keyPaths(rm);
    const byPath = new Map();
    if (named) {
        for (const [k, path] of named.node) byPath.set(path, k);
        for (const [k, path] of named.mesh) byPath.set(path, k);
    }
    const look = k => { const path = chunk.paths[k]; return path != null && byPath.has(path) ? byPath.get(path) : sameTree ? k : null; };
    return { named: true, sameTree, node: look, mesh: look };
}
// a hidden/deleted/locked key ('model', 'n<i>', 's<mesh key>') through the remap
const remapKey = (remap, k) => (k === 'model' ? k : k[0] === 'n' ? remap.node(k) : k[0] === 's' ? (m => (m == null ? null : 's' + m))(remap.mesh(k.slice(1))) : k);

/** Models of a state (version 1: only the main model at the top level) */
export function sceneModels(state) {
    if (Array.isArray(state?.models)) return state.models;
    if (!state?.model) return [];
    return [{ file: state.model, placement: null, count: state.nodes?.count, transforms: state.nodes?.transforms || {},
        hidden: state.nodes?.hidden || [], deleted: state.nodes?.deleted || [], assignments: state.assignments || {} }];
}

/**
 * Apply the saved state of one model to a loaded model (ctx.runtimeModels() entry).
 * idMap: saved material id -> current id (materialManager.restore). Hidden/deleted keys are returned
 * (with the runtime prefix) – the caller sets them for all models at once.
 */
export function applyModelState(ctx, rm, chunk, idMap, warnings) {
    const { materialManager } = ctx;
    // instances first: their groups and meshes carry keys the rest of the state refers to
    if (chunk.duplicates?.length || rm.root.userData.duplicates?.length) ctx.replayInstances?.(rm, chunk.duplicates || [], chunk.unique || []);
    // materials: defaults first, then the saved deviations
    const byKey = new Map(rm.meshes.map(m => [m.userData.key, m]));
    for (const m of rm.meshes) { const def = materialManager.get(m.userData.defaultMaterialId); if (def) m.material = def.material; }
    const remap = keyRemap(rm, chunk);
    let missing = 0;
    for (const [id, keys] of Object.entries(chunk.assignments || {})) {
        const entry = materialManager.get(idMap?.get(id) ?? id);
        if (!entry) { missing += keys.length; continue; }
        for (const k of keys) { const to = remap.mesh(k); const mesh = to == null ? null : byKey.get(addKey(to, rm.prefix)); if (mesh) mesh.material = entry.material; else missing++; }
    }
    if (missing) warnings.push(t('sceneState.missingAssignments', { count: missing }));
    // morph targets (blend shapes); all others back to 0
    ctx.setModelMorphs?.(rm, chunk.morphs || {});
    // animation: clip + point in time
    if (chunk.animation) ctx.setModelAnimation?.(rm, chunk.animation);
    // skeleton: the saved pose (after the clip time – it may hold the clip's pose too); older scenes: as it is
    if (chunk.pose) ctx.setModelPose?.(rm, chunk.pose);
    ctx.setModelPoses?.(rm, chunk.poses || []);   // own poses (pose list)
    // Gaussian splats: their look (older scenes: the default of the loaded splats stays)
    if (chunk.splatLook) ctx.setSplatLook?.(chunk.splatLook);
    // grid volumes (VDB, pbrt media): their look per volume
    if (chunk.volumes) ctx.setVolumeLooks?.(rm, chunk.volumes);
    // placement (additional models)
    if (rm.holder && chunk.placement) { rm.holder.position.fromArray(chunk.placement); rm.holder.updateMatrixWorld(true); }
    // transforms
    if (!remap.named && !remap.sameTree) warnings.push(t('sceneState.treeMismatch'));
    else {
        const all = [['model', rm.root], ...rm.nodeGroups.map((g, i) => ['n' + i, g])];
        // the saved transforms and mappings on the keys of the loaded model (a name not found: told as a changed tree)
        let lost = 0;
        const onLoaded = saved => {
            const out = {};
            for (const [k, v] of Object.entries(saved || {})) { const to = k === 'model' ? k : remap.node(k); if (to == null) lost++; else out[to] = v; }
            return out;
        };
        const transforms = onLoaded(chunk.transforms), mappings = onLoaded(chunk.mappings);
        if (lost) warnings.push(t('sceneState.treeMismatch'));
        for (const [key, o] of all) {
            if (!o) continue;
            const tr = transforms[key];
            if (!tr && !o.userData.xf) continue;
            ctx.ensureTransform(o);
            const xf = o.userData.xf;
            const base = key === 'model' ? (rm.root.userData.centerOffset || new THREE.Vector3()) : new THREE.Vector3();
            if (tr) {
                xf.offset.fromArray(tr.offset).add(base);
                xf.rotation.set(...tr.rotation.map(THREE.MathUtils.degToRad));
                xf.scale.set(...(tr.scale || [1, 1, 1]));
            } else {
                xf.offset.copy(base);
                xf.rotation.set(0, 0, 0);
                xf.scale.set(1, 1, 1);
            }
            ctx.applyTransform(o);
        }
        // UV mappings (older scenes: none) – projected once for the whole model
        let mapped = false;
        for (const [key, o] of all) {
            if (!o) continue;
            const m = mappings[key];
            if (m) { o.userData.mapping = { ...m }; mapped = true; } else if (o.userData.mapping) { delete o.userData.mapping; mapped = true; }
        }
        if (mapped) ctx.applyMappings?.(rm.root);
    }
    // (without names as before: the saved keys as they are)
    const keys = list => (list || []).map(k => (remap.named ? remapKey(remap, k) : k)).filter(k => k != null).map(k => addKey(k, rm.prefix));
    return { hidden: keys(chunk.hidden), deleted: keys(chunk.deleted), locked: keys(chunk.locked) };
}

/**
 * @param {object} ctx  see viewer.js (sceneStateContext)
 */
export function captureState(ctx) {
    const { model, scene, camera, controls, environment: env, lights, lightsGroup, pathTracing: pt, slicer, sceneGraph, materialManager } = ctx;
    const models = ctx.runtimeModels().map(rm => modelState(rm, sceneGraph));
    // models whose files were missing when the scene was opened stay in the scene (at their position)
    for (const m of ctx.missingModels?.() || []) models.splice(Math.min(m.sceneIndex, models.length), 0, m.chunk);
    const assets = [
        ...models.map(m => ({ kind: 'model', name: m.file?.name, size: m.file?.size ?? null })),
        ...(env.hdri ? [{ kind: 'hdri', name: env.hdri }] : []),
    ];
    return {
        format: SCENE_FORMAT,
        version: VERSION,
        savedAt: new Date().toISOString(),
        model: model ? { name: model.name, type: model.type, size: model.size ?? null } : null,   // main model (older readers)
        models,
        assets,
        tessellation: { quality: ctx.settings.meshQuality, parts: { ...ctx.settings.partQuality } },
        view: { mode: ctx.getViewMode(), explode: ctx.exploder?.target || 0 },
        camera: {
            position: vec(camera.position), target: vec(controls.target),
            fov: viewAngle(camera), near: camera.near, far: camera.far, roll: camera.userData.roll || 0,
            dof: ctx.dof?.toJSON(),
            views: ctx.getCameraViews?.() || [],
            active: ctx.getActiveCamera?.() ?? null,   // id of the camera looked through (null: the free camera)
            lens: ctx.lens?.toJSON(),
        },
        renderer: {
            exposure: (ctx.tone ?? ctx.renderer).toneMappingExposure,
            toneMapping: ctx.toneMappingKey?.() ?? (Object.keys(ctx.toneMappings || {}).find(k => ctx.toneMappings[k] === (ctx.tone ?? ctx.renderer).toneMapping) || 'aces'),
        },
        environment: {
            on: env.on, hdri: env.hdri || null,
            intensity: env.intensity, lightBoost: env.lightBoost, rotation: +THREE.MathUtils.radToDeg(scene.environmentRotation.y).toFixed(3), mirror: env.mirror || undefined,
            background: env.background, ...(env.backdrop ? { backdrop: { type: env.backdrop.type, colors: [...env.backdrop.colors], ...(env.backdrop.look ? { look: { ...env.backdrop.look } } : {}) } } : {}), ground: env.ground, groundRadius: env.groundRadius, groundSoftness: env.groundSoftness, groundBounce: env.groundBounce, groundEnvShadow: env.groundEnvShadow, groundReflectBackdrop: env.groundReflectBackdrop || undefined, dome: env.dome, domeShift: env.domeShift, groundHeight: env.groundHeight, domeRadius: env.domeRadius,
            // ground reflection + bad weather (ground-reflection.js)
            reflection: env.reflection, reflectionStrength: env.reflectionStrength, reflectionBlur: env.reflectionBlur,
            wet: env.wet, puddles: env.puddles, puddleSize: env.puddleSize,
            // own HDRIs of the HDRI editor (descriptions, hdri-model.js)
            custom: env.custom?.size ? [...env.custom.values()] : undefined,
        },
        lights: {
            visible: lightsGroup.visible,
            // every light with its kind and settings (scene-lights.js lightState); restored by restoreLights
            items: lights().map(l => ctx.lightState(l)),
        },
        pathtracing: {
            enabled: pt.enabled, bounces: pt.bounces, renderScale: pt.renderScale, maxSamples: pt.maxSamples,
            filterGlossyFactor: pt.filterGlossyFactor, denoise: pt.denoiseEnabled, upscale: pt.upscaleEnabled,
            sharpness: pt.sharpness ?? 1, hidpi: pt.hidpi, adaptive: { ...pt.adaptive },
            motion: { ...pt.motion },
            glassShadow: { ...pt.glassShadow },
            refractionBounces: pt.refractionBounces, fireflyClamp: pt.fireflyClamp, textureLod: pt.textureLod,
        },
        slicer: {
            enabled: slicer.enabled, flipped: slicer.flipped,
            position: vec(slicer.object.position), quaternion: vec(slicer.object.quaternion),
            capColor: '#' + slicer.capMaterial.color.getHexString(),
        },
        materials: materialManager.toJSON(),
    };
}

/** Does the state match the loaded model? (name + file size) */
export function matchesModel(state, model) {
    if (!state?.model || !model) return false;
    return state.model.name === model.name && (state.model.size == null || model.size == null || state.model.size === model.size);
}

/**
 * Apply a state. The matching model must be loaded; a different quality level is re-tessellated
 * first (ctx.retessellate).
 * @returns {Promise<string[]>} warnings (e.g. HDRI not found)
 */
export async function applyState(ctx, state) {
    if (state?.format !== SCENE_FORMAT) throw new Error(t('sceneState.notSceneFile'));
    if (state.version > VERSION) throw new Error(t('sceneState.newerVersion', { version: state.version }));
    const warnings = [];
    const { scene, camera, controls, environment: env, lightsGroup, pathTracing: pt, slicer, sceneGraph, materialManager } = ctx;

    // quality first (replaces the geometry); part levels alone -> only their solids anew
    // normalizeQuality: also accepts the German level names of older scene files
    const quality = normalizeQuality(state.tessellation?.quality);
    const parts = Object.fromEntries(Object.entries(state.tessellation?.parts || {}).map(([k, q]) => [k, normalizeQuality(q)]).filter(([, q]) => q));
    if (ctx.model?.type === 'step') {
        const sameParts = JSON.stringify(sortKeys(parts)) === JSON.stringify(sortKeys(ctx.settings.partQuality));
        ctx.settings.partQuality = { ...parts };
        if (quality && quality !== ctx.settings.meshQuality) {
            ctx.settings.meshQuality = quality;
            await ctx.retessellate();
        } else if (!sameParts) {
            await ctx.retessellateParts();
        }
    }

    // materials, then per loaded model (rm.sceneIndex = its position in the saved list) its state
    const idMap = state.materials ? materialManager.restore(state.materials) : new Map();
    const chunks = sceneModels(state);
    const hidden = [], deleted = [], locked = [];
    for (const rm of ctx.runtimeModels()) {
        const chunk = chunks[rm.sceneIndex];
        if (!chunk) continue;
        const keys = applyModelState(ctx, rm, chunk, idMap, warnings);
        hidden.push(...keys.hidden);
        deleted.push(...keys.deleted);
        locked.push(...keys.locked);
    }
    sceneGraph.deleted = new Set(deleted);
    ctx.refreshSceneGraph?.();
    sceneGraph.setHiddenModel(hidden);
    sceneGraph.setLockedModel(locked);   // older scenes: none
    // the file's own materials that no part uses any more after the saved assignments (sample scene: the model has no
    // materials of its own – its parts got placeholders on import): out of the list, as after loading a model
    materialManager.pruneUnused();
    materialManager.dispatchEvent(new CustomEvent('change'));

    // camera
    // a camera flight still running from loading (fit/frame of a new model) would move it away again
    if (state.camera) ctx.stopCameraMotion?.();
    if (state.camera) {
        const c = state.camera;
        camera.position.fromArray(c.position);
        controls.target.fromArray(c.target);
        setViewAngle(camera, c.fov ?? viewAngle(camera));
        camera.near = c.near ?? camera.near;
        camera.far = c.far ?? camera.far;
        camera.userData.roll = c.roll || 0;   // older states: level
        if (c.dof) ctx.dof?.fromJSON(c.dof);
        ctx.setCameraViews?.(c.views || [], c.active ?? null);
        ctx.lens?.fromJSON(c.lens || {});   // older states: effects off
        camera.updateProjectionMatrix();
        controls.update();
    }
    if (state.renderer) {
        // the player's tone curve and exposure (viewer.js tone – on the shared renderer while the player is current)
        const tone = ctx.tone ?? ctx.renderer;
        tone.toneMappingExposure = state.renderer.exposure ?? 1;
        // older states: ACES (the only curve back then)
        tone.toneMapping = ctx.toneMappings?.[state.renderer.toneMapping] ?? ctx.toneMappings?.aces ?? tone.toneMapping;
    }

    // lights (viewer.js restoreLights): by name and kind, otherwise the next of the same kind, missing ones created,
    // others removed – older scenes (without kinds: only the fixed lights) adjust the existing lights and keep the rest;
    // names are those of the language the scene was saved in
    if (state.lights) {
        lightsGroup.visible = state.lights.visible !== false;
        await ctx.restoreLights(state.lights.items || [], warnings);
    }

    // path tracing settings
    if (state.pathtracing) {
        const p = state.pathtracing;
        if (p.bounces != null) pt.setBounces(p.bounces);
        if (p.renderScale != null) pt.renderScale = p.renderScale;
        if (p.hidpi != null) pt.hidpi = p.hidpi;
        if (p.maxSamples != null) pt.maxSamples = p.maxSamples;
        if (p.adaptive) pt.setAdaptive(p.adaptive);
        if (p.filterGlossyFactor != null) pt.filterGlossyFactor = p.filterGlossyFactor;
        if (p.denoise != null) pt.setDenoise(p.denoise);
        if (p.upscale != null) pt.setUpscale(p.upscale);
        if (p.sharpness != null) pt.sharpness = p.sharpness;   // stored until the path tracer is loaded
        if (p.glassShadow) pt.setGlassShadow(p.glassShadow);
        if (p.refractionBounces != null) pt.setRefractionBounces(p.refractionBounces);
        if (p.fireflyClamp != null) pt.setFireflyClamp(p.fireflyClamp);
        if (p.textureLod != null) pt.setTextureLod(p.textureLod);
        if (p.motion) {
            const { kuwahara, ...motion } = p.motion;   // older states: kuwahara on/off instead of filter
            if (kuwahara != null && motion.filter == null) motion.filter = kuwahara ? 'kuwahara' : 'off';
            Object.assign(pt.motion, motion);
        }
    }
    // view mode (older states: path tracing on -> HQ)
    const mode = state.view?.mode ?? (state.pathtracing?.enabled != null ? (state.pathtracing.enabled ? 'hq' : 'default') : null);
    if (mode) ctx.setViewMode(mode);
    if (ctx.exploder && ctx.root()) ctx.exploder.set(state.view?.explode || 0, { animate: false });

    // section plane
    if (state.slicer) {
        const s = state.slicer;
        slicer.object.position.fromArray(s.position);
        slicer.object.quaternion.fromArray(s.quaternion);
        slicer.object.updateMatrixWorld();
        if (!!s.flipped !== slicer.flipped) slicer.flip();
        if (s.capColor) slicer.capMaterial.color.set(s.capColor);
        slicer.update();
        ctx.setSlicerEnabled(!!s.enabled);
    }

    // environment (HDRI loads asynchronously)
    if (state.environment) {
        const e = state.environment;
        env.on = e.on !== false;
        env.background = !!e.background;
        env.backdrop = normalizeBackdrop(e.backdrop);   // (older scenes: the built-in dark vignette)
        env.ground = !!e.ground;
        if (e.groundRadius != null) env.groundRadius = e.groundRadius;
        if (e.groundSoftness != null) env.groundSoftness = e.groundSoftness;
        env.groundBounce = e.groundBounce ?? 1;
        env.groundEnvShadow = e.groundEnvShadow ?? true;
        env.groundReflectBackdrop = !!e.groundReflectBackdrop;
        env.reflection = !!e.reflection;
        env.wet = !!e.wet;
        for (const key of ['reflectionStrength', 'reflectionBlur', 'puddles', 'puddleSize']) if (e[key] != null) env[key] = e[key];
        if (e.dome != null) env.dome = !!e.dome;
        if (e.domeShift != null) env.domeShift = e.domeShift;
        if (e.groundHeight != null) env.groundHeight = e.groundHeight;
        if (e.domeRadius != null) env.domeRadius = e.domeRadius;
        if (e.intensity != null) env.intensity = e.intensity;
        env.lightBoost = e.lightBoost ?? 1;
        if (e.rotation != null) scene.environmentRotation.y = THREE.MathUtils.degToRad(e.rotation);
        // own HDRIs (HDRI editor): replaced by the scene's; the selected one is rendered again from its description
        if (env.custom) env.custom = new Map((Array.isArray(e.custom) ? e.custom : []).map(d => normalizeHdri(d)).map(d => [d.id, d]));
        const hdri = e.hdri || '';
        const own = !!env.customName?.(hdri);
        env.mirror = !!e.mirror;   // a newly loaded HDRI comes mirrored, the current one is mirrored below
        const known = env.hdris.includes(hdri) || own || !!env.hdriUrls?.[hdri];   // (hdriUrls: dropped, or from the host page)
        if (hdri !== env.hdri || own) {
            if (hdri && !known) warnings.push(t('sceneState.hdriMissing', { name: hdri }));
            try { await env.select(known ? hdri : ''); }   // progress: status monitor
            catch (err) { warnings.push(t('sceneState.hdriError', { name: env.customName?.(hdri) ?? hdri, message: err.message })); }
        }
        await env.setMirror?.(env.mirror);
        env.apply({ geometry: true });
    }

    ctx.afterRestore();
    return warnings;
}

function sortKeys(o) {
    return Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
}
