// Loading a model of any format into the scene: the main one (loadModel – opening and re-tessellating), further ones next to
// it (loadExtraModel), clearing away. One load at a time: engine/import-queue.js calls these.

import { setupCurveMesh } from '../curves/curve-mesh.js';
import * as THREE from 'three/webgpu';
import { volumeBounds } from '../volumes/volume-bounds.js';
import { MissingFilesError } from '../mesh-formats.js';
import { t } from '../i18n.js';
import { debugLog } from '../log.js';
import { setSoapSceneSize } from '../materials/soap.js';
import { clearFields } from '../materials/sss-field.js';
import { instancedModelMesh, localBox } from '../model-instances.js';
import { loadSplatLoader, meshModule, loadMeshImporter } from '../importers.js';
import { TESS_PRESETS, ImportLimitError } from '../step-shared.js';
import { IMPORT } from '../config.js';
import { ModelAnimation } from '../animation.js';
import { applyTransform } from '../transform-state.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createModelLoading(ctx) {
    const {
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
    } = ctx;

    let gridLoading = null;
    const ensureGridVolumes = () => (gridLoading ??= import('../volumes/grid-volumes.js').then(({ GridVolumeSystem }) => {
        ctx.gridVolumes = new GridVolumeSystem(gridSlot, renderer);
        ctx.gridVolumes.onChange = () => { pathTracing.updateTransforms(); pathTracing.updateMaterials(); loadRender.dirty = true; };
    }));

    const addHair = mesh => { setupCurveMesh(mesh); hairMeshes.add(mesh); };
    function placeVolumes(volumes, root, groups, partCounts) {
        ctx.gridVolumes.set(volumes, root, groups);
        for (const v of volumes) {
            const holder = groups[v.node] || root;
            holder.userData.volumeBox = (holder.userData.volumeBox || new THREE.Box3()).union(volumeBounds([v]));
            if (groups[v.node]) partCounts[v.node] = (partCounts[v.node] || 0) + 1;
        }
    }

    // A glTF could not be loaded because files are missing (.bin): it stays in the scene as an incomplete
    // placeholder (⚠ in the Scene Graph, its files listed in the asset window) – handing in the files reloads it
    // (also when reloading such a model fails otherwise – it must not vanish from the scene)
    function registerIncomplete(source, err, sceneIndex) {
        const files = err.files || source.missingFiles || [];
        source = { ...source, files: source.files || [], missingFiles: files, incomplete: false };
        // replace the earlier entry of the same model: same position in the scene – not the same name
        // (the same file can be in the scene twice; previously the second one removed the first)
        const index = Number.isFinite(sceneIndex) ? sceneIndex : Infinity;
        ctx.missingModels = ctx.missingModels.filter(m => Number.isFinite(index) ? m.sceneIndex !== index : m.source?.main !== source.main);
        // from a scene file: keep its saved state (placement, materials …) for the next save/relink
        const saved = Number.isFinite(index) && ctx.sceneChunks[index]?.file?.name === source.name ? ctx.sceneChunks[index] : null;
        ctx.missingModels.push({ sceneIndex: index, name: source.name, source, files,
            chunk: saved || { file: { name: source.name, type: source.type, size: source.main?.size ?? null }, placement: null, transforms: {}, hidden: [], deleted: [], assignments: {} } });
        ctx.missingModels.sort((a, b) => a.sceneIndex - b.sceneIndex);
        if (!(err instanceof MissingFilesError)) { refreshSceneGraph(); ctx.assetsWindow.show(); ctx.updateAssetsTool(); showError(err, { name: source.name }); return; }
        const names = files.map(f => f.uri.split(/[\\/]/).pop());
        showStatus(t('status.modelIncomplete', { name: source.name, files: names.slice(0, 3).join(', ') + (names.length > 3 ? ` (+${names.length - 3})` : '') }));
        refreshSceneGraph();
        ctx.assetsWindow.show();
        ctx.updateAssetsTool();
    }

    // shared timeline: a newly added animation jumps to the current time of the others (previously it started
    // at 0 and ran offset from then on)
    function addAnimation(anim, owner) {
        const time = clipAnims()[0]?.anim.time ?? 0;
        animations.push({ anim, owner });
        anim.setTime(time);
        updatePlaybar();
        precompileLive(anim);
    }

    function removeAnimations(owner) {
        finishPoseBlend();
        for (let i = animations.length - 1; i >= 0; i--) {
            if (owner !== undefined && animations[i].owner !== owner) continue;
            if (ctx.skeletonView.anim === animations[i].anim) hideSkeleton();
            animations[i].anim.dispose();
            animations.splice(i, 1);
        }
        if (!clipAnims().length) ctx.animPlaying = false;
        updatePlaybar();
    }

    // After loading, in idle time: the same compile ahead, so even the first play starts at once. The puppet hangs in
    // the scene only while three.js collects it (synchronously in the call) – no frame is drawn in between. Only models
    // with clips (play bar): with morph targets the compile also builds three's morph texture in one synchronous step
    // (head with 7 shapes: long tasks of 0.8 s + 3 × 0.15 s right after loading) – a morph-only model pays that at its
    // first slider move instead (goLive), when the user expects work; a model with clips and morphs pays it here.
    function precompileLive(anim) {
        if (!anim.clips.length) return;
        const run = () => {
            if (!animations.some(a => a.anim === anim)) return;   // model replaced meanwhile
            if (imports.loading || preparing() || anim.isLive) { setTimeout(() => whenIdle(run, 2000), 500); return; }
            anim.startLive();
            try {
                if (!anim.isLive) return;
                const key = liveCompileKey(anim);
                if (anim.compiledKey === key) return;
                anim.compiledKey = key;
                const t0 = performance.now();
                anim.compiling = compileLive([anim])
                    .then(() => debugLog(`[Animation] live shaders compiled in ${(performance.now() - t0).toFixed(0)} ms`))
                    .catch(err => { anim.compiledKey = null; console.warn('[Animation] shader precompile failed:', err); })
                    .finally(() => { anim.compiling = null; });
            } finally {
                anim.stopLive();
            }
        };
        whenIdle(run, 3000);
    }
    const whenIdle = (fn, timeout) => window.requestIdleCallback ? requestIdleCallback(fn, { timeout }) : setTimeout(fn, 500);

    // Extent of the whole scene (main + additional models, unmoved placement): the environment (projected floor,
    // dome, ground shadow), the lights' shadow cameras and the section plane are sized and centred on it.
    // Previously only on the main model – a much bigger second model next to a small STEP part stood outside
    // the dome, the camera zoomed out beyond the sphere and the floor appeared far too low.
    function updateSceneExtent() {
        const box = new THREE.Box3();
        for (const b of [ctx.rootGroup?.userData.unmovedBox, ...extraModels.map(x => x.unmovedBox)]) if (b) box.union(b);
        if (box.isEmpty()) return;
        const size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
        const sceneSize = Math.max(size.x, size.y, size.z);
        environment.modelSize = sceneSize;
        pathTracing.setSceneSize(sceneSize, center);   // glass shadow fringe fades relative to it; firefly clamp: lamps at the centre
        if (setSoapSceneSize(sceneSize)) pathTracing.updateMaterials();   // soap film swirls (cell size in the stand-ins)
        box.getBoundingSphere(shaftBounds);
        lens.volume.markDirty();
        environment.centerX = center.x;
        environment.centerZ = center.z;
        slicer.setModelSize(sceneSize);
        fitShadows(sceneSize, new THREE.Vector3(center.x, environment.groundY, center.z));
        environment.apply({ geometry: true });
        pathTracing.updateLights();
    }

    let extraSeq = 0;

    // Remove the model group (release geometries)
    function disposeRoot(root) {
        root.userData.bim?.dispose();   // IFC: close the web-ifc worker
        root.userData.bim = null;
        root.traverse(c => {
            if (!c.isMesh) return;
            if (c.isSplat) c.sorter.dispose();   // Gaussian splats: sort workers
            if (c.userData.dispBase) displacer.release(c);   // displaced: its moved geometry is freed with the last user
            if (c.userData.cadAnnotation) { c.material.userData.atlas?.dispose(); c.material.dispose(); }   // drawings: own materials
            c.geometry.boundsTree = null;
            c.geometry.dispose();
            const base = c.userData.uvBase;   // import geometry of a mesh with its own UV mapping (uv-mapping.js)
            if (base) { base.boundsTree = null; base.dispose(); }
            // three.js (WebGPU) keeps every render object in renderer._objects._renderObjects (Set) until
            // 'dispose' is fired on the object itself – geometry.dispose() is not enough. Without this the
            // whole old model stayed in memory on every re-tessellation/model change (+450 MB per pass).
            c.dispatchEvent({ type: 'dispose' });
        });
        root.removeFromParent();
    }
    function clearModel() {
        wake('clear');   // a frozen player draws the emptied view (several players – stage 3)
        clearFields([ctx.rootGroup, ...extraModels.map(x => x.root)]);   // SSS distance fields of the old geometries (the atlas is the page's)
        if (ctx.gridVolumes.active) ctx.gridVolumes.clear();
        splatSpin.active = false;
        fading.clear();
        removeAnimations();
        removeExtraModels();
        if (ctx.splatMesh) forgetSplats();
        if (!ctx.rootGroup) return;
        invalidatePathTracing();
        disposeRoot(ctx.rootGroup);
        ctx.rootGroup = null;
        ctx.currentMeshes = [];
        ctx.currentNodeGroups = [];
        ctx.currentPlan = null;
        tessellated.solids = [];
    }

    // A mesh of an import: one part, or one InstancedMesh for all copies of a part the file places very often
    // (`instances`, model-instances.js)
    function importMesh(m, geometry, material) {
        return m.instances ? instancedModelMesh(geometry, material, m.instances, !!renderer.backend?.isWebGPUBackend) : new THREE.Mesh(geometry, material);
    }

    // meshes of one import that fade in at most – a scene of 400 000 instance parts (vegetation) hung for over ten minutes
    // in three.js' render-object churn (removing each mesh's material listener walks one long list: quadratic)
    const FADE_MAX_MESHES = 5000;
    // an import with more meshes than this is not drawn mesh by mesh before its first grouping (render-batcher.js holdUngrouped)
    const HOLD_MESHES = 20000;

    function startFade(mesh) {
        mesh.userData.fade = 0;
        fading.set(mesh, performance.now());
    }

    // reload = re-tessellate the same STEP model (materials + transforms are kept). The old model stays
    // visible until the new one is done; when opening, the model builds up part by part.
    async function loadModel(reload = false, safe = false) {
        if (ctx.model.type === 'splat') {
            // a .ply can also be a plain mesh: then the mesh import
            if (await (await loadSplatLoader()).isSplatSource(ctx.model, imports.signal)) return loadSplatScene();
            ctx.model = meshSourceOf(ctx.model);
        }
        const root = new THREE.Group();
        try {
            hideStatus();
            stopAnimation();   // the live puppet must not be in the scene while loading
            if (ctx.model.type === 'step') await ensureStepContent();
            if (ctx.model.type === 'mesh' && !ctx.model.main) {
                showProgress(t('status.loadingFile'));
                const res = await fetch(ctx.model.url, { signal: imports.signal });
                if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
                ctx.model.main = await res.blob();
            }
            ctx.model.size ??= ctx.model.content?.byteLength ?? ctx.model.main?.size ?? null;   // matching of scene states

            // On re-tessellation remember material assignments and transforms
            // (structure and mesh order stay the same)
            let keep = null;
            if (reload && ctx.rootGroup) {
                keep = { materials: ctx.currentMeshes.map(m => m.material.userData.materialId), transforms: ctx.currentNodeGroups.map(g => g.userData.xf || null),
                    duplicates: ctx.rootGroup.userData.duplicates || [], unique: uniqueNodes(ctx.currentNodeGroups),
                    mappings: ctx.currentNodeGroups.map(g => g.userData.mapping || null), rootMapping: ctx.rootGroup.userData.mapping || null };
            }
            invalidatePathTracing();
            loadRender.active = true;
            if (!reload) {
                sceneGraph.select(null);
                clearModel();
                resetFromFile();   // the previous file's lamps and cameras out, the lights it switched off on again
                history.clear();   // steps refer to the old model
                exploder.reset();
                // show the new model immediately (grows while loading)
                ctx.rootGroup = root;
                root.userData.modelRoot = true;   // explosion per model
                slicer.group.add(root);
                streamFit.active = true;
            }

            // STEP: dummy material per colour (replaceable by library materials), otherwise material from the file
            const materialFor = m => (m.materialId ? materialManager.get(m.materialId) : materialManager.forStepColor(m.color));
            const threeGeometries = [];
            const meshByKey = new Map();   // mesh key (instance/colour) -> mesh (from streaming)
            let nodeGroups = [];
            const bbox = new THREE.Box3();
            const meshBox = new THREE.Box3();
            const streamed = [];   // meshes so far (robust camera fit while streaming, without stray objects)

            // One group per assembly/part (object tree). Groups have no transformation
            // of their own – the mesh matrices are already absolute.
            const setupNodes = nodes => {
                nodeGroups = nodes.map(n => { const g = new THREE.Group(); g.name = n.name; if (n.ifc) g.userData.ifc = n.ifc; return g; });
                nodes.forEach((n, i) => (n.parent >= 0 ? nodeGroups[n.parent] : root).add(nodeGroups[i]));
            };
            const addMesh = (m, geometries) => {
                const geometry = threeGeometries[m.geometry] ??= makeGeometry(geometries[m.geometry]);
                const entry = materialFor(m);
                const mesh = importMesh(m, geometry, entry.material);
                mesh.userData.key = m.key;                        // stable across reloads (scene state)
                mesh.userData.instance = m.instance;              // STEP: instance in the plan (part quality)
                mesh.userData.defaultMaterialId = entry.def.id;   // default from the file
                mesh.matrixAutoUpdate = false;
                mesh.matrix.fromArray(m.matrix);
                mesh.castShadow = true;
                // fade in softly when opening (re-tessellation swaps invisibly) – not beyond FADE_MAX_MESHES: a fading mesh is
                // drawn on its own (render-batcher.js), three.js builds and drops a render object per mesh and frame
                if (!reload && streamed.length < FADE_MAX_MESHES) startFade(mesh);
                mesh.receiveShadow = true;
                if (m.name) mesh.name = m.name;
                if (m.curves) addHair(mesh);   // hair/fur: path tracer pieces + raster lines (curves/curve-mesh.js)
                (nodeGroups[m.node] || root).add(mesh);
                mesh.updateMatrixWorld();
                bbox.union(meshBox.copy(localBox(mesh)).applyMatrix4(mesh.matrix));
                streamed.push(mesh);
                meshByKey.set(m.key, mesh);
                return mesh;
            };

            // Streaming: attach finished solids immediately, update camera + shadows now and then
            let lastFit = 0, first = true;
            const onSolid = (meshes, geometries) => {
                for (const m of meshes) addMesh(m, geometries);
                loadRender.dirty = true;
                const now = performance.now();
                if (reload || bbox.isEmpty() || now - lastFit < 250) return;
                lastFit = now;
                const fit = boundsWithoutStray(streamed).box;
                const size = fit.getSize(meshBox.min).length();
                fitShadows(size);
                // first view: default view without animation, then follow smoothly
                if (streamFit.active) fitCamera(fit, first ? { animate: false, direction: firstViewDirection() } : {});
                first = false;
            };

            // STEP with memory protection (IMPORT in config.js): opening chooses a coarser level by itself if
            // the estimate exceeds the budget; if the hard limit is hit while tessellating, the parts streamed
            // so far are discarded and it starts again one level coarser. A quality change by the user beyond
            // the limit is refused (ImportLimitError → catch below, old model stays).
            const tessellateWithLimits = async () => {
                const levels = Object.keys(TESS_PRESETS);
                // safe mode (the last load of this file ended the tab): start at the coarsest level
                if (safe && !reload) { settings.meshQuality = levels[0]; ctx.qualityController?.refresh(); basicForSize(); }
                const requested = settings.meshQuality;
                let quality = requested;
                const counted = {};   // level -> triangles counted until the limit stopped it
                for (;;) {
                    try {
                        const res = await tessellateCad(ctx.model.content, quality, showProgress, {
                            bvh: pathTracing.supported, instancing: IMPORT.instancing, onPlan: p => { plan = p; setupNodes(p.nodes); }, onSolid, onQuality: basicForSize,
                            // only part levels (null = global level – it may still become coarser)
                            solidQualities: p => solidQualities(p, quality).map(q => (q === quality ? null : q)),
                            limits: { auto: !reload, ...importLimits() },
                        });
                        usedQualities = plan ? solidQualities(plan, res.quality) : [];   // a drawing without bodies: no plan
                        if (res.quality !== requested) {
                            settings.meshQuality = res.quality;
                            ctx.qualityController?.refresh();
                            reducedQuality = { from: requested, to: res.quality, triangles: res.estimates[requested] ?? counted[requested] };
                        }
                        return res;
                    } catch (err) {
                        const coarser = levels[levels.indexOf(err.quality) - 1];
                        if (!(err instanceof ImportLimitError) || !err.during || reload || !coarser) throw err;
                        console.warn(`[Load] triangle limit reached at "${err.quality}" – retrying with "${coarser}"`);
                        basicForSize();
                        counted[err.quality] = err.triangles;
                        // discard what was streamed so far
                        for (const c of [...root.children]) disposeRoot(c);
                        fading.clear();
                        threeGeometries.length = 0;
                        meshByKey.clear();
                        streamed.length = 0;
                        bbox.makeEmpty();
                        first = true;
                        quality = coarser;
                    }
                }
            };
            let reducedQuality = null;
            if (!reload) settings.partQuality = {};
            // so large that a coarser level is taken (or safe mode): straight into Basic while it streams in – the slimmed-down
            // raster view (basic-view.js); from Default only, a restored scene's view mode comes after and wins
            let toBasic = false;
            function basicForSize() {
                if (reload || toBasic || ctx.viewMode !== 'default') return;
                toBasic = true;
                setViewMode('basic');
            }
            let plan = null, usedQualities = [];
            const result = ctx.model.type === 'step'
                ? await tessellateWithLimits()
                : await (meshModule ?? await loadMeshImporter()).importMeshFile(ctx.model, { renderer, materialManager, onStatus: showProgress, bvh: pathTracing.supported, checkSize: confirmLargeModel,
                    onLarge: basicForSize, largeAbove: importLimits().budget, limit: importLimits().limit, onNodes: setupNodes, onSolid });
            if (ctx.model.type === 'step' && ctx.model.extras) await mergeCadExtras(result, ctx.model.extras);   // a drawing (cad/)
            const { geometries, meshes, nodes, missing } = result;
            if (result.volumes?.length) await ensureGridVolumes();   // smoke, clouds, fire: the volume system with its first volume
            root.userData.bim = result.bim || null;   // IFC: property lookups (worker stays open, closed in disposeRoot)
            root.userData.ifcOrigin = result.bim?.origin || null;   // IFC: shift to the origin (metres) – alignment, BCF
            if (!nodeGroups.length) setupNodes(nodes);
            else if (nodeGroups.length < nodes.length) {
                // nodes a drawing's extras added to those of its STEP part (streamed already)
                for (let i = nodeGroups.length; i < nodes.length; i++) { const g = new THREE.Group(); g.name = nodes[i].name; nodeGroups.push(g); }
                for (let i = 0; i < nodes.length; i++) if (!nodeGroups[i].parent) (nodes[i].parent >= 0 ? nodeGroups[nodes[i].parent] : root).add(nodeGroups[i]);
            }
            // very many meshes (instanced vegetation): the raster draws the model only once the batcher has grouped it
            // (not after streaming – those parts are on screen already)
            if (!reload && meshes.length > HOLD_MESHES && !streamed.length) batcher.holdUngrouped = true;
            showProgress(t('status.buildingScene', { count: meshes.length }));
            await afterPaint();

            // Final mesh list in import order (reuse streamed meshes)
            const partCounts = new Array(nodes.length).fill(0);
            const countedInstances = new Set();
            const meshList = [];
            for (const [mi, m] of meshes.entries()) {
                const mesh = meshByKey.get(m.key) || addMesh(m, geometries);
                const kept = keep && materialManager.get(keep.materials[mi]);
                if (kept) mesh.material = kept.material;
                meshList.push(mesh);
                // counted per instance (STEP solid); IFC: per element (its geometries are separate instances)
                if (m.node >= 0 && !countedInstances.has(m.countId ?? m.instance)) {
                    countedInstances.add(m.countId ?? m.instance);
                    partCounts[m.node] += m.copies || 1;   // an instanced object: all its copies
                }
            }
            if (result.volumes?.length) bbox.union(volumeBounds(result.volumes));   // smoke, clouds, fire (a VDB file: only that)
            // a drawing: its lines, fills and texts (on the layer groups, counted as parts) and their extent
            const cad = result.cad;
            if (cad) {
                await addCadAnnotations(cad, nodeGroups, root, partCounts);
                const b = cad.extras.bounds;
                if (b) bbox.union(new THREE.Box3(new THREE.Vector3(b[0], b[1], b[2]), new THREE.Vector3(b[3], b[4], b[5])));
            }
            if (bbox.isEmpty()) throw new Error(t('status.noFaces'));
            // stray objects: out of the bounds (centre, camera, ground, shadows, scene size); hidden after the Scene Graph
            const fileHidden = hiddenByFile(meshes);
            const stray = boundsWithoutStray(meshList, fileHidden);
            if (stray.stray.size || stray.skipped) bbox.copy(stray.box).union(volumeBounds(result.volumes));
            if (stray.stray.size) console.warn(`[Load] ${stray.stray.size} stray object(s) left out (up to ${Math.round(stray.size)} mm)`);
            const shownMeshes = meshList.filter((_, i) => !stray.stray.has(i) && !stray.skipped?.has(i));
            // animated glTF/.fbx: play bar
            if (result.animation) addAnimation(new ModelAnimation(result.animation, meshList, root), 'main');

            // On re-tessellation, swap the old model for the new one now
            if (reload) {
                if (ctx.rootGroup) disposeRoot(ctx.rootGroup);
                ctx.rootGroup = root;
                root.userData.modelRoot = true;
                slicer.group.add(root);
            }
            ctx.currentMeshes = meshList;
            ctx.currentNodeGroups = nodeGroups;
            ctx.currentPlan = plan;
            tessellated.solids = usedQualities;

            // --- centre (move the camera along so nothing jumps) ---
            const center = bbox.getCenter(new THREE.Vector3());
            root.position.copy(center).negate();
            root.userData.centerOffset = root.position.clone();
            root.userData.unmovedBox = bbox.clone().translate(root.position);   // placement of further models
            root.updateMatrixWorld(true);
            const importedViews = reload ? [] : addImportedViews(result.cameras, root, center) || [];
            if (!reload) {
                addImportedLights(result.lights, root, center, bbox.getSize(new THREE.Vector3()).length() * new THREE.Vector3().setFromMatrixScale(root.matrixWorld).x)
                    .catch(err => console.warn('[Lights] import failed', err))
                    .then(() => { if (result.ownLight) ownLightOnly(!result.lights?.length); });
            }
            if (!reload) {
                camera.position.sub(center);
                controls.target.sub(center);
                if (ctx.flight) { ctx.flight.fromPos.sub(center); ctx.flight.fromTarget.sub(center); ctx.flight.toPos.sub(center); ctx.flight.toTarget.sub(center); }
                controls.update();
            }
            // instances first (their groups and meshes have to exist), with the materials they had
            root.userData.base = { nodes: nodes.length, meshes: meshList.length };
            if (keep?.duplicates.length) {
                replayInstances({ main: true, root, nodeGroups, meshes: meshList }, keep.duplicates, keep.unique, { nodes, partCounts });
                for (let i = root.userData.base.meshes; i < meshList.length; i++) {
                    const kept = materialManager.get(keep.materials[i]);
                    if (kept) meshList[i].material = kept.material;
                }
            }
            // reapply remembered moves/rotations
            keep?.transforms.forEach((xf, i) => {
                if (xf && nodeGroups[i]) { nodeGroups[i].userData.xf = xf; applyTransform(nodeGroups[i]); }
            });
            // and the UV mappings (uv-mapping.js)
            if (keep && (keep.rootMapping || keep.mappings.some(Boolean))) {
                if (keep.rootMapping) root.userData.mapping = keep.rootMapping;
                keep.mappings.forEach((mapping, i) => { if (mapping && nodeGroups[i]) nodeGroups[i].userData.mapping = mapping; });
                uvMapper.apply(root);
            }
            if (reload) exploder.refresh();   // new groups: recompute explode directions
            materialManager.pruneUnused();
            // ground = lowest vertex. Not bbox.min.y: the boxes of rotated meshes (glTF nodes, rotated STEP
            // instances) are rotated local boxes, i.e. larger than the mesh – a glTF car floated 127 mm.
            // Centre and size stay with bbox (scene states/camera positions relate to them).
            // a file with its own floor (MAX: the render plugin's infinite plane) – there, also while parts move
            environment.groundY = (result.environment?.floor ? result.environment.floor.y : lowestPoint(shownMeshes, bbox.min.y)) - center.y;
            // floor, dome, ground shadow, light shadows, section: sized for all models
            updateSceneExtent();

            if (!reload && streamFit.active) {
                const centered = bbox.clone().translate(center.clone().negate());
                // nothing streamed (glTF/.fbx, very small model) -> default view directly; a flat drawing from the top
                fitCamera(centered, first ? { animate: false, direction: cad?.extras.is2D ? TOP_VIEW : firstViewDirection() } : {});
            }
            streamFit.active = false;
            if (!reload) takeStudioFraming();
            if (!reload && cad?.extras.is2D) flyToDirection(new THREE.Vector3(0, 1, 0));   // nearly orthographic top view
            loadRender.active = false;
            // a render scene (pbrt): its environment (or none) and its camera with the film's exposure
            if (!reload && result.environment) await applyImportedEnvironment(result.environment);
            if (!reload && result.render) applyImportedRender(result.render);
            if (!reload && result.volumes?.length) placeVolumes(result.volumes, root, nodeGroups, partCounts);   // smoke, clouds, fire
            if (!reload && result.activateCamera && importedViews.length) activateCamera(importedViews[0], { record: false });

            // before the Scene Graph: its model row shows ⚠ for missing textures
            ctx.model.missingTextures = missing || [];
            ctx.primaryContent = { name: ctx.model.name.replace(/\.[^.]+$/, ''), importNodes: nodes, groups: nodeGroups, partCounts, root };
            refreshSceneGraph();
            if (fileHidden.size && !reload) hideFromFile(meshList, fileHidden);
            if (stray.stray.size && !reload) hideStray(meshList, stray.stray, { name: ctx.model.name, size: stray.size });
            if (cad && !reload) cadLoaded(cad, '', ctx.model.name);
            finishProgress();
            tessellated.quality = settings.meshQuality;
            tessellated.parts = { ...settings.partQuality };
            const toDefault = toBasic && ctx.viewMode === 'basic' ? [{ label: t('viewMode.default.label'), primary: true, onClick: () => setViewMode('default') }] : [];
            if (reducedQuality) {
                const q = reducedQuality;
                showNotice({ id: 'quality', icon: 'info', title: t('memory.reduced.title'), timeout: 12000, actions: toDefault,
                    message: t('status.qualityReduced', { triangles: formatCount(q.triangles), from: t(`tessellation.quality.${q.from}`), to: t(`tessellation.quality.${q.to}`) })
                        + (toDefault.length ? ` ${t('status.basicForSize')}` : '') });
            } else if (toDefault.length) {
                showNotice({ id: 'quality', icon: 'info', title: t('memory.reduced.title'), timeout: 12000, actions: toDefault, message: t('status.basicForSize') });
            }
            importNotices(result, ctx.model.name);
            ctx.assetsWindow.refresh();
            // missing textures: a notice with the way to the asset window (relink there or drop them into the window) –
            // not while that window is open (relinking some of them reloads the scene)
            if (missing?.length && !ctx.assetsWindow.isOpen) showNotice({ id: 'missing-textures', icon: 'warning', title: t('status.missingTexturesTitle', { count: missing.length }),
                message: t('status.missingTextures', { files: missing.slice(0, 3).map(u => u.split(/[\\/]/).pop()).join(', ') + (missing.length > 3 ? ` (+${missing.length - 3})` : '') }),
                actions: [{ label: t('status.openAssets'), primary: true, onClick: () => ctx.assetsWindow.show() },
                    ...(remoteTextureUrls().length ? [{ label: t('assets.loadRemote'), onClick: () => { ctx.assetsWindow.show(); loadRemoteTextures(); } }] : [])] });
            updatePathTracingScene();

            setupGUI();
            ctx.qualityController?.enable(ctx.model.type === 'step' && !!ctx.currentPlan);   // a drawing without bodies: nothing to tessellate
            await releaseLargeStep();
        } catch (err) {
            hideProgress();
            streamFit.active = false;
            loadRender.active = false;
            // aborted (new model dropped): clean up silently, the new one loads right away
            if (err.name === 'AbortError') debugLog('[Load] aborted:', ctx.model.name);
            else if (err instanceof MissingFilesError || ctx.model.incomplete) registerIncomplete(ctx.model, err, ctx.mainSceneIndex);
            else if (err instanceof ImportLimitError) showLimitError(err, reload ? 'reload' : 'open');
            else showError(err, { name: ctx.model.name });
            // discard the half-built model; on re-tessellation the old one stays
            if (root === ctx.rootGroup) clearModel(); else disposeRoot(root);
            // materials of the previous model (replaced) must not stay behind – a relinked model would otherwise
            // take over their settings
            if (!reload) materialManager.pruneUnused();
            if (ctx.rootGroup) updatePathTracingScene();
            else { ctx.primaryContent = null; refreshSceneGraph(); }
        }
    }

    // a model dropped into a studio scene: the active studio camera keeps its direction and view angle, framed to the new
    // model, and becomes that pose (its animation belonged to the studio's former product) – once
    function takeStudioFraming() {
        if (!ctx.studioScene) return;
        ctx.studioScene = false;
        if (ctx.activeView.free) return;
        ctx.activeView.position = camera.position.toArray();
        ctx.activeView.target = controls.target.toArray();
        delete ctx.activeView.track;
        ctx.trackShown = null;
        ctx.activeView.dirty = false;
        toUi.tree();
    }

    async function loadExtraModel(source, { sceneIndex, placement: savedPlacement } = {}) {
        const id = ++extraSeq, prefix = `x${id}:`;
        // unique name in the Scene Graph: the same file twice → "name (2)", "name (3)" …
        const base = source.name.replace(/\.[^.]+$/, '');
        const taken = new Set([ctx.primaryContent?.name, ...extraModels.map(x => x.name)]);
        let name = base;
        for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
        const root = new THREE.Group();
        root.name = name;
        root.userData.modelRoot = true;   // explosion per model
        try {
            stopAnimation();   // live puppet out of the scene (placement, material counts)
            showProgress(t('status.loadingFile'));
            const signal = imports.signal;
            let result, plan = null;
            if (source.type === 'step') {
                const content = await readCadContent(source, signal);
                result = await tessellateCad(content, settings.meshQuality, showProgress, {
                    bvh: pathTracing.supported, instancing: IMPORT.instancing, onPlan: p => { plan = p; }, limits: { auto: true, ...importLimits() },
                });
                if (source.extras) await mergeCadExtras(result, source.extras);   // a drawing (cad/)
            } else {
                if (!source.main) {
                    const res = await fetch(source.url, { signal });
                    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);
                    source.main = await res.blob();
                }
                result = await (meshModule ?? await loadMeshImporter()).importMeshFile(source, { renderer, materialManager, onStatus: showProgress, bvh: pathTracing.supported, checkSize: confirmLargeModel });
                importNotices(result, name);
            }
            const { geometries, meshes, nodes } = result;
            if (result.volumes?.length) await ensureGridVolumes();
            const groups = nodes.map(n => { const g = new THREE.Group(); g.name = n.name; if (n.ifc) g.userData.ifc = n.ifc; return g; });
            root.userData.bim = result.bim || null;   // IFC: property lookups (worker stays open)
            root.userData.ifcOrigin = result.bim?.origin || null;
            nodes.forEach((n, i) => (n.parent >= 0 ? groups[n.parent] : root).add(groups[i]));
            const threeGeometries = [], meshList = [], partCounts = new Array(nodes.length).fill(0), counted = new Set();
            const bbox = new THREE.Box3(), box = new THREE.Box3();
            for (const m of meshes) {
                const geometry = threeGeometries[m.geometry] ??= makeGeometry(geometries[m.geometry]);
                const entry = m.materialId ? materialManager.get(m.materialId) : materialManager.forStepColor(m.color);
                const mesh = importMesh(m, geometry, entry.material);
                mesh.userData.key = prefix + m.key;
                mesh.userData.defaultMaterialId = entry.def.id;
                mesh.userData.extra = id;
                if (plan) mesh.userData.closedSolid = !plan.solids[plan.instances[m.instance]?.solid]?.surface;
                mesh.matrixAutoUpdate = false;
                mesh.matrix.fromArray(m.matrix);
                mesh.castShadow = mesh.receiveShadow = true;
                if (m.name) mesh.name = m.name;
                if (m.curves) addHair(mesh);
                (groups[m.node] || root).add(mesh);
                bbox.union(box.copy(localBox(mesh)).applyMatrix4(mesh.matrix));
                meshList.push(mesh);
                if (m.node >= 0 && !counted.has(m.countId ?? m.instance)) { counted.add(m.countId ?? m.instance); partCounts[m.node] += m.copies || 1; }
                startFade(mesh);
            }
            if (result.volumes?.length) bbox.union(volumeBounds(result.volumes));
            if (result.cad) {
                await addCadAnnotations(result.cad, groups, root, partCounts);
                const b = result.cad.extras.bounds;
                if (b) bbox.union(new THREE.Box3(new THREE.Vector3(b[0], b[1], b[2]), new THREE.Vector3(b[3], b[4], b[5])));
            }
            if (bbox.isEmpty()) throw new Error(t('status.noFaces'));
            const fileHidden = hiddenByFile(meshes);
            const stray = boundsWithoutStray(meshList, fileHidden);   // stray objects: out of the bounds, hidden (see loadModel)
            if (stray.stray.size || stray.skipped) bbox.copy(stray.box).union(volumeBounds(result.volumes));
            const shown = (_, i) => !stray.stray.has(i) && !stray.skipped?.has(i);
            if (result.animation) addAnimation(new ModelAnimation(result.animation, meshList, root), id);
            // the model itself is centred on its own bounding box like the main model (as if loaded alone – its
            // zero point and position fields stay untouched); a placement group around it puts it to the right of
            // the existing models (as seen from the camera) on the ground – computed from their unmoved
            // layout, so later moves of other models do not shift it
            root.position.copy(bbox.getCenter(new THREE.Vector3())).negate();
            root.userData.centerOffset = root.position.clone();
            const centred = bbox.clone().translate(root.position);
            const right = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).setY(0);
            if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
            right.normalize();
            const along = (box, dir) => {   // min/max of a box along a horizontal direction
                const d = [box.min.x, box.max.x].flatMap(x => [box.min.z, box.max.z].map(z => x * dir.x + z * dir.z));
                return [Math.min(...d), Math.max(...d)];
            };
            const placed = [ctx.rootGroup?.userData.unmovedBox, ...extraModels.map(x => x.unmovedBox)].filter(Boolean);
            const placement = new THREE.Vector3();
            if (placed.length) {
                const [, oldMax] = placed.map(b => along(b, right)).reduce((a, b) => [Math.min(a[0], b[0]), Math.max(a[1], b[1])]);
                const [newMin, newMax] = along(centred, right);
                const gap = Math.max(...placed.map(b => { const [lo, hi] = along(b, right); return hi - lo; }), newMax - newMin) * 0.15;
                placement.copy(right).multiplyScalar(oldMax + gap - newMin);
            }
            placement.y = environment.groundY - (lowestPoint(meshList.filter(shown), bbox.min.y) + root.position.y);   // on the ground
            // IFC next to IFC: several files of one project (architecture, structure, MEP) share their coordinates →
            // placed exactly where they belong relative to the first IFC model instead of beside it
            const ref = root.userData.ifcOrigin && ifcReference();
            if (ref) placement.copy(ref.position).add(new THREE.Vector3(...ref.origin).sub(new THREE.Vector3(...root.userData.ifcOrigin)).multiplyScalar(1000)).sub(root.position);
            // into a splat scene: in front of what the camera looks at – the first scanned point on the line camera → orbit
            // centre, moved towards the camera by the model's size (the orbit centre often lies inside an object), on the
            // scanned floor below (ray down against the splats)
            if (ctx.splatMesh?.userData.environment && !ref) {
                const spot = scanSpotFor(centred);
                placement.set(spot.x, spot.y - (lowestPoint(meshList.filter(shown), bbox.min.y) + root.position.y), spot.z);
            }
            if (savedPlacement) placement.fromArray(savedPlacement);   // from the scene file
            root.userData.base = { nodes: nodes.length, meshes: meshList.length };   // instances are appended after (duplicate.js)
            const holder = new THREE.Group();
            holder.name = 'Placement';
            holder.position.copy(placement);
            holder.add(root);
            const unmovedBox = centred.clone().translate(placement);
            slicer.group.add(holder);
            holder.updateMatrixWorld(true);
            addImportedViews(result.cameras, root, bbox.getCenter(new THREE.Vector3()));
            addImportedLights(result.lights, root, bbox.getCenter(new THREE.Vector3()), bbox.getSize(new THREE.Vector3()).length() * new THREE.Vector3().setFromMatrixScale(root.matrixWorld).x).catch(err => console.warn('[Lights] import failed', err));
            if (result.volumes?.length) placeVolumes(result.volumes, root, groups, partCounts);   // smoke, clouds, fire of the model
            const size = source.file?.size ?? source.main?.size ?? null;
            extraModels.push({ id, name, source, size, sceneIndex, missingTextures: result.missing || [], root, holder, unmovedBox, meshes: meshList, nodeGroups: groups,
                content: { name, importNodes: nodes, groups, partCounts, root, id, warn: (result.missing || []).length } });
            updateSceneExtent();   // floor/dome/shadows for all models
            refreshSceneGraph();
            if (fileHidden.size) hideFromFile(meshList, fileHidden);
            if (stray.stray.size) hideStray(meshList, stray.stray, { name, size: stray.size });
            if (result.cad) cadLoaded(result.cad, prefix, name);
            exploder.refresh();   // exploded: the new model explodes too
            invalidatePathTracing();
            updatePathTracingScene();
            contactShadow.markDirty();
            updateSplatMix();
            frameObject(ctx.splatMesh?.userData.environment ? holder : slicer.group);   // in a scan: the new model (framing the scan left the room)
            finishProgress();
            flashStatus(t('status.modelAdded', { name }), 3000);
        } catch (err) {
            hideProgress();
            disposeRoot(root);
            if (err.name === 'AbortError') return;
            if (err instanceof MissingFilesError || source.incomplete) { registerIncomplete(source, err, sceneIndex); return; }
            if (err instanceof ImportLimitError) { console.error(err); showStatus(t('status.modelTooLarge', { triangles: formatCount(err.triangles), limit: formatCount(err.limit), quality: t(`tessellation.quality.${err.quality}`) })); }
            else showError(err, { name });
        }
    }

    function removeExtraModels(id) {
        const remove = extraModels.filter(x => id === undefined || x.id === id);
        if (!remove.length) return;
        for (const x of remove) {
            removeAnimations(x.id);
            if (ctx.gridVolumes.volumesOf(x.root).length) ctx.gridVolumes.set([], x.root);
            disposeRoot(x.root);
            x.holder?.removeFromParent();
            extraModels.splice(extraModels.indexOf(x), 1);
        }
        if (id === undefined) return;   // part of clearing the whole model
        updateSplatMix();
        updateSceneExtent();
        // undo steps refer to meshes by index – after removing they would hit the wrong ones
        history.clear();
        if (ctx.selection && extraOf(ctx.selection) === id) sceneGraph.select(null);
        refreshSceneGraph();
        exploder.refresh();
        invalidatePathTracing();
        updatePathTracingScene();
        contactShadow.markDirty();
    }

    // node indices made unique (scene state) and their replay
    function uniqueNodes(groups) {
        return groups.flatMap((g, i) => (g.userData.unique ? [i] : []));
    }

    return {
        clearModel, removeExtraModels, updateSceneExtent, disposeRoot, loadModel, loadExtraModel,
    };
}
