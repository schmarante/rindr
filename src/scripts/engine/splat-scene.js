// A Gaussian splat scene: loading it as the main model, its tone curve alone and together with models, where a model goes
// in the scan (notes/splats.md).

import * as THREE from 'three/webgpu';
import { t } from '../i18n.js';
import { SPLATS } from '../config.js';
import { loadSplatLoader } from '../importers.js';
import { viewAngle, setViewAngle } from '../fisheye.js';
import { debugLog } from '../log.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createSplatScene(ctx) {
    const {
        extraModels, viewModeBar, has, refreshSceneGraph, showProperties, splatVolume, tone, toUi, pathTracing,
        DEFAULT_TONE_MAPPING, markShadowsDirty, splatEnv, controls, camera, environment, hideStatus, stopAnimation,
        invalidatePathTracing, sceneGraph, clearModel, history, exploder, materialManager, showProgress, renderer,
        formatCount, loadRender, splatOpacity, slicer, updateSceneExtent, tessellated, fitCamera, DEFAULT_VIEW, streamFit,
        setViewMode, imports, cancelFlight, splatSpin, hideProgress, prepareSplatVolume, setupGUI, flashProgress, showError,
        disposeRoot,
    } = ctx;

    // UI for a splat scene alone: hidden what has no effect on splats – the explosion. View modes (HQ traces them as a
    // volume), lights and the material list stay (relit splats, override material by drag & drop). Called when a splat
    // scene is shown or removed and when models are added/removed (updateSplatMix).
    function splatsOnly() { return !!ctx.splatMesh && !extraModels.length; }
    function applySplatUi() {
        const on = splatsOnly();
        viewModeBar?.setHidden({ modes: !has('view-modes'), groups: on ? ['start'] : [] });   // 'start' = explosion
        refreshSceneGraph();
        showProperties();
    }
    let toneMappingBeforeSplats = null;   // splats switch tone mapping off; restored when they are removed
    let splatToneSet = null;              // the curve the splat scene set (restored only if still that one)
    // the splat scene is cleared away
    function forgetSplats() {
        ctx.splatMesh = null;
        splatVolume.attach(null);
        // tone mapping switched off for the splats: back to the previous curve (unless changed meanwhile)
        if (toneMappingBeforeSplats !== null && tone.toneMapping === splatToneSet) tone.toneMapping = toneMappingBeforeSplats;
        toneMappingBeforeSplats = splatToneSet = null;
        applySplatUi();
        toUi.mode(ctx.viewMode, { unavailable: pathTracing.supported ? [] : ['hq'] });   // HQ possible again
    }
    // Splat scene + PBR models: the models get their tone curve back – the splats bypass it in a pass of their own
    // (splatComposite in the render loop); alone again: no curve.
    function updateSplatMix() {
        if (!ctx.splatMesh) return;
        const mixed = extraModels.length > 0;
        if (mixed && tone.toneMapping === THREE.NoToneMapping && splatToneSet === THREE.NoToneMapping) {
            tone.toneMapping = splatToneSet = toneMappingBeforeSplats ?? DEFAULT_TONE_MAPPING;
        } else if (!mixed && tone.toneMapping === splatToneSet && splatToneSet !== THREE.NoToneMapping) {
            tone.toneMapping = splatToneSet = THREE.NoToneMapping;
        }
        markShadowsDirty();   // splat shadow maps, environment, models' bounds
        if (!mixed) splatEnv.reset();
        applySplatUi();
    }

    // where a model of bounds `box` goes into the scan: x/z in front of the first scanned point along camera → orbit centre
    // beyond the first 40 % of the way (a camera standing in tall grass hit the blades right in front of the lens – the
    // model landed at the scan's rim), backed off towards the camera by half the model's footprint, y = scanned floor below
    // (rays against the splats' pick sample; nothing hit: orbit centre / robust bottom)
    function scanSpotFor(box) {
        ctx.splatMesh.updateWorldMatrix(true, false);
        const ray = (origin, dir, far = Infinity) => {
            const hits = [];
            ctx.splatMesh.raycast(new THREE.Raycaster(origin, dir, 0, far), hits);
            return hits[0]?.point ?? null;
        };
        const toTarget = controls.target.clone().sub(camera.position);
        const distance = toTarget.length();
        const dir = toTarget.normalize();
        const skip = distance * 0.4;
        const hit = ray(camera.position.clone().addScaledVector(dir, skip), dir.clone(), distance * 1.1);
        const along = hit ? hit.distanceTo(camera.position) : distance;
        const size = box.getSize(new THREE.Vector3());
        const back = Math.min(Math.hypot(size.x, size.z) * 0.55, along * 0.8);
        const spot = camera.position.clone().addScaledVector(dir, along - back);
        const floor = ray(spot.clone(), new THREE.Vector3(0, -1, 0));
        spot.y = floor ? floor.y : environment.groundY;
        return spot;
    }

    async function loadSplatScene() {
        const root = new THREE.Group();
        let buildError = null;   // building in onBegin failed (e.g. too many splats) – shown instead of "aborted"
        try {
            // splat mesh and scan analysis: only loaded with the first Gaussian splat file
            const [{ SplatMesh }, { analyzeSplatScene }] = await Promise.all([import('../splat/splat-mesh.js'), import('../splat/splat-camera.js')]);
            hideStatus();
            stopAnimation();
            invalidatePathTracing();
            sceneGraph.select(null);
            clearModel();
            history.clear();
            exploder.reset();
            materialManager.pruneUnused();
            ctx.model.size ??= ctx.model.main?.size ?? null;   // matching of scene states
            showProgress(t('status.loadingSplats'), 0);
            const maxBinding = renderer.backend?.device?.limits?.maxStorageBufferBindingSize;
            const name = ctx.model.name.replace(/\.[^.]+$/, '');
            // Built as soon as the first splats are read (shared buffers, `begin`) – the scene appears while
            // loading, the reveal circle grows with the progress. Without SharedArrayBuffer only at the end.
            let splat = null;
            const center = new THREE.Vector3();
            const build = data => {
                if (maxBinding && data.count * 16 > maxBinding) throw new Error(t('status.splatsTooMany', { count: formatCount(data.count) }));
                splat = new SplatMesh(data, { onSorted: () => { loadRender.force = true; } });
                splat.name = name;
                splat.setOpacity(splatOpacity);
                splat.scale.setScalar(SPLATS.unitScale);
                splat.rotation.x = Math.PI;   // y down → y up
                splat.updateMatrix();
                const group = new THREE.Group();
                group.name = name;
                group.add(splat);
                root.add(group);
                root.userData.modelRoot = true;
                ctx.rootGroup = root;
                slicer.group.add(root);
                ctx.splatMesh = splat;
                // centre on the robust bounds (far floaters ignored)
                const bbox = splat.geometry.boundingBox.clone().applyMatrix4(splat.matrix);
                bbox.getCenter(center);
                root.position.copy(center).negate();
                root.updateMatrixWorld(true);
                root.userData.centerOffset = root.position.clone();
                root.userData.unmovedBox = bbox.clone().translate(root.position);
                environment.groundY = bbox.min.y + root.position.y;
                updateSceneExtent();
                ctx.currentMeshes = [];   // no material slots
                ctx.currentNodeGroups = [group];
                ctx.currentPlan = null;
                tessellated.solids = [];
                fitCamera(bbox.clone().translate(root.position), { animate: false, direction: DEFAULT_VIEW });
                streamFit.active = true;   // refit to the final bounds unless the user moves the camera meanwhile
                if (tone.toneMapping !== THREE.NoToneMapping) {
                    toneMappingBeforeSplats = tone.toneMapping;
                    tone.toneMapping = THREE.NoToneMapping;
                }
                splatToneSet = THREE.NoToneMapping;
                splatVolume.attach(splat);
                setViewMode(ctx.viewMode);
                ctx.model.missingTextures = [];
                ctx.primaryContent = { name, importNodes: [{ name, parent: -1 }], groups: [group], partCounts: [1], root };
                applySplatUi();   // includes refreshSceneGraph
            };
            const data = await (await loadSplatLoader()).loadSplats(ctx.model, {
                signal: imports.signal, onProgress: f => showProgress(t('status.loadingSplats'), f),
                onBegin: d => { try { build(d); } catch (err) { buildError = err; imports.abort(); } },
                onLoaded: (count, sh) => splat?.setLoaded(count, sh),
                maxShDegree: SPLATS.shDegree, shBudget: SPLATS.shBudgetMB * 2 ** 20, maxBinding, shared: true,
            });
            if (!data.count) throw new Error(t('status.noSplats'));
            if (!splat) build(data);
            splat.finish(data);
            // final bounds: centre again on the robust box – the camera moves along, nothing jumps
            const bbox = splat.geometry.boundingBox.clone().applyMatrix4(splat.matrix);
            const delta = bbox.getCenter(new THREE.Vector3()).sub(center);
            root.position.sub(delta);
            root.updateMatrixWorld(true);
            camera.position.sub(delta);
            controls.target.sub(delta);
            if (ctx.flight) { ctx.flight.fromPos.sub(delta); ctx.flight.fromTarget.sub(delta); ctx.flight.toPos.sub(delta); ctx.flight.toTarget.sub(delta); }
            controls.update();
            root.userData.centerOffset = root.position.clone();
            root.userData.unmovedBox = bbox.clone().translate(root.position);
            environment.groundY = bbox.min.y + root.position.y;
            updateSceneExtent();
            // camera: inside a room → on the free spot in it, otherwise fit (bounds were an estimate while
            // loading) – only if the user did not take the camera meanwhile; then circle slowly.
            // A scan around the camera (room, outdoor capture) is the environment: not selected by clicks, added models
            // are placed into it (scanSpotFor)
            const analysis = analyzeSplatScene(splat);
            splat.userData.environment = !!(analysis.indoor || splat.data.unbounded);
            // object splats (smoke, a figure) relit as a volume from the start – lights and HDRI act on them (user, Oct. 2026);
            // scans of rooms / outdoor captures keep their captured light
            if (!splat.userData.environment) {
                splat.setLook({ mode: 'volume' });
                splatOpacity.markDirty();
                // the ground where the splats start from below: the robust box leaves out the lowest 0.5 % – a smoke splat's
                // thin funnel reached 60 cm through the floor (a scanned room keeps its own floor)
                const lowest = splat.lowestVisible();
                if (lowest !== null) {
                    environment.groundY = lowest;
                    updateSceneExtent();
                }
            }
            const room = streamFit.active ? analysis : null;
            if (room?.indoor) {
                const lookAt = room.eye.clone().addScaledVector(room.direction, Math.max(room.clearance * 0.3, room.size * 0.002));
                if (viewAngle(camera) < 70) setViewAngle(camera, 70);   // inside a room: wider view
                camera.near = room.size * 0.0002;
                camera.far = room.size * 20;
                camera.updateProjectionMatrix();
                cancelFlight();
                ctx.flight = { t0: performance.now(), duration: 1200, quiet: true, fromPos: camera.position.clone(), fromTarget: controls.target.clone(), toPos: room.eye, toTarget: lookAt };
            } else if (room) fitCamera(root.userData.unmovedBox);
            if (room) debugLog(`[Splats] camera ${room.indoor ? 'inside (room)' : splat.data.unbounded ? 'around the core (outdoor capture)' : 'outside (object)'}`);
            const period = room && SPLATS.autoRotate?.[room.indoor ? 'indoor' : 'object'];
            if (period > 0) Object.assign(splatSpin, { active: true, period, last: 0 });
            streamFit.active = false;
            hideProgress();
            // opened while in HQ: the volume could not be baked during the streaming load (setViewMode came too early) –
            // without it the path traced image had no splats and the raster overlay stopped once the image was done
            if (ctx.viewMode === 'hq') prepareSplatVolume();
            setupGUI();
            ctx.qualityController?.enable(false);
            ctx.assetsWindow.refresh();
            debugLog(`[Splats] ${ctx.model.name}: ${data.count} splats (${data.format}), SH coefficients ${data.shCoeffs}/${data.fileShCoeffs}`);
            flashProgress(t('status.splatsLoaded', { count: formatCount(data.count) }), 4000);   // progress display bottom left
        } catch (err) {
            streamFit.active = false;
            hideProgress();
            if (buildError) err = buildError;
            if (err.name === 'AbortError') debugLog('[Load] aborted:', ctx.model.name);
            else showError(err, { name: ctx.model.name });
            if (root === ctx.rootGroup) clearModel(); else disposeRoot(root);
            if (!ctx.rootGroup) { ctx.primaryContent = null; refreshSceneGraph(); setViewMode(ctx.viewMode); }
        }
    }

    return {
        forgetSplats, loadSplatScene, scanSpotFor, updateSplatMix,
    };
}
