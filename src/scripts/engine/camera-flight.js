// Moving the camera: activating saved views and their animation, flights to an object, a view or a direction, framing,
// nearly orthographic side views, roll (notes/camera-lens.md). The controls stay where they are: viewer.js.

import { t } from '../i18n.js';
import { LensEffects } from '../lens-effects.js';
import { viewAngle, setViewAngle, MIN_VIEW_ANGLE, PERSPECTIVE_LIMIT } from '../fisheye.js';
import * as THREE from 'three/webgpu';
import { localBox } from '../model-instances.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createCameraFlight(ctx) {
    const {
        sceneGraph, viewEntry, history, clipAnims, toUi, environment, roundMm, camera, controls, pathTracing, dof, tone,
        toneMappingKey, lens, cameraViews, FREE_CAMERA, refreshSceneGraph, splatSpin, streamFit, applyViewLook, modelBox,
        slicer,
    } = ctx;

    // make a camera the active one (Scene Graph click) and fly there (`to`: another state than its saved one – undo). The
    // free camera left: its view is kept; an own camera with unsaved changes: they are dropped, as an undo step that
    // brings it back with them (record false: called by undo/redo themselves)
    function activateCamera(view, { to = null, record = true } = {}) {
        if (view === ctx.activeView && !to) return;
        const pose = captureView();
        const left = ctx.activeView;
        if (left.free) ctx.freePose = pose;
        else if (left.dirty && left !== view) {
            left.dirty = false;
            if (record) {
                // the Scene Graph selection follows; its onSelect finds the camera already active
                const show = v => { if (ctx.selection?.kind === 'view' && ctx.selection.view !== v) sceneGraph.select(viewEntry(v)); };
                history.record({ label: t('viewer.undo.leaveCamera', { name: left.name }),
                    undo: () => { activateCamera(left, { to: pose, record: false }); show(left); },
                    redo: () => { activateCamera(view, { record: false }); show(view); } });
            }
        }
        ctx.activeView = view;
        if (view.track && !to) setTrackPose(view, clipAnims()[0]?.anim.time ?? 0);   // an animated camera: its pose at the current time
        ctx.trackShown = null;
        const target = to ?? (view.free ? ctx.freePose : view);
        if (target) flyToView(target);
        toUi.tree();
    }
    // two camera states alike (position/target within 1/10 000 of the scene size, angle, roll, depth of field – the focus
    // distance only without auto focus, which follows the camera; not for cameras saved without it, e.g. imported ones)
    function samePose(a, b) {
        const eps = Math.max(environment.modelSize, 1e-6) * 1e-4;
        const near = (p, q) => p && q && Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) <= eps;
        if (!near(a.position, b.position) || !near(a.target, b.target)) return false;
        if (Math.abs((a.fov ?? 0) - (b.fov ?? 0)) > 0.01 || Math.abs((a.roll || 0) - (b.roll || 0)) > 0.01) return false;
        // picture: only what the saved state has (cameras from before / imported ones: not part of them)
        if (b.exposure != null && Math.abs((a.exposure ?? 1) - b.exposure) > 1e-4) return false;
        if (b.toneMapping && a.toneMapping !== b.toneMapping) return false;
        if (b.lens && JSON.stringify(a.lens) !== JSON.stringify(LensEffects.complete(b.lens))) return false;
        if (!a.dof || !b.dof) return true;   // a camera saved without depth of field: the lens is not part of it
        const da = a.dof, db = b.dof;
        if (!da.enabled && !db.enabled) return true;   // both sharp (a pinhole from a file has no further lens values)
        if (!!da.enabled !== !!db.enabled || !!da.autoFocus !== !!db.autoFocus || da.fStop !== db.fStop || da.blades !== db.blades) return false;
        return !!da.autoFocus || Math.abs((da.focusDistance ?? 0) - (db.focusDistance ?? 0)) <= Math.max(Math.abs(db.focusDistance ?? 0) * 1e-3, eps);
    }

    function setTrackPose(view, time) {
        const tr = view.track, times = tr.times, n = times.length;
        let i = 0;
        while (i + 2 < n && times[i + 1] <= time) i++;
        const u = n > 1 ? Math.min(Math.max((time - times[i]) / Math.max(times[i + 1] - times[i], 1e-9), 0), 1) : 0;
        const j = Math.min(i + 1, n - 1);
        const lerp = (list, k) => roundMm(list[i * 3 + k] + (list[j * 3 + k] - list[i * 3 + k]) * u);
        view.position = [0, 1, 2].map(k => lerp(tr.position, k));
        view.target = [0, 1, 2].map(k => lerp(tr.target, k));
        const d = ((tr.roll[j] - tr.roll[i] + 540) % 360) - 180;
        view.roll = tr.roll[i] + d * u;
    }
    function followCameraTrack() {
        const view = ctx.activeView;
        if (!view?.track || ctx.flight) return;
        const time = clipAnims()[0]?.anim.time ?? 0;
        if (ctx.trackShown?.view === view && ctx.trackShown.time === time) return;
        ctx.trackShown = { view, time };
        setTrackPose(view, time);
        camera.position.fromArray(view.position);
        controls.target.fromArray(view.target);
        camera.userData.roll = view.roll;
        controls.update();
        applyCameraRoll();
        pathTracing.updateCamera();
    }
    // per frame: does the active camera still show its saved state? (not during a flight – it ends on the state flown to)
    let cameraDirtyFrame = 0;
    function updateCameraDirty() {
        if (ctx.activeView.free || ctx.flight || ++cameraDirtyFrame % 4) return;
        const dirty = !samePose(captureView(), ctx.activeView);
        if (dirty === !!ctx.activeView.dirty) return;
        ctx.activeView.dirty = dirty;
        toUi.tree();
        // only the hint and the Save/Reset buttons – rebuilding the panel broke a slider being dragged (focus distance)
        if (ctx.selection?.kind === 'view' && ctx.selection.view === ctx.activeView) toUi.viewState({ dirty: !!ctx.activeView.dirty });
    }
    // a camera's state: pose, angle, roll, depth of field and its picture – exposure, tone curve, lens effects, colour
    // grading, style filter (user: "DOF, bloom etc. belong to the context of each camera")
    const captureView = () => ({ position: camera.position.toArray(), target: controls.target.toArray(), fov: viewAngle(camera), roll: camera.userData.roll || 0, dof: dof.toJSON(),
        exposure: tone.toneMappingExposure, toneMapping: toneMappingKey(), lens: lens.toJSON() });

    // Roll (Dutch angle): the orbit controls keep the camera level; the roll (camera.userData.roll, degrees) is applied
    // every frame after them as a rotation about the view axis – raster, path tracer (reads the camera on its next
    // frame), fisheye, picking and gizmo all use the camera matrix and follow. Mouse orbiting stays level-based.
    function applyCameraRoll() {
        const roll = camera.userData.roll || 0;
        if (!roll) return;
        camera.rotateZ(THREE.MathUtils.degToRad(roll));
        camera.updateMatrixWorld();
    }
    function setCameraRoll(deg) {
        const v = ((((Number(deg) || 0) + 180) % 360) + 360) % 360 - 180;
        const roll = Math.abs(v) < 1e-6 ? 0 : v;
        if (roll === (camera.userData.roll || 0)) return;
        camera.userData.roll = roll;
        controls.update();
        applyCameraRoll();
        pathTracing.updateCamera();
    }
    // roll (degrees) that turns the level camera looking along `forward` so that its up vector becomes `up` (BCF)
    function rollFromUp(forward, up) {
        const f = forward.clone().normalize();
        const level = new THREE.Vector3(0, 1, 0).addScaledVector(f, -f.y);
        const want = up.clone().addScaledVector(f, -up.dot(f));
        if (level.lengthSq() < 1e-8 || want.lengthSq() < 1e-8) return 0;   // looking straight up/down: undefined
        level.normalize(); want.normalize();
        return THREE.MathUtils.radToDeg(Math.atan2(-f.dot(new THREE.Vector3().crossVectors(level, want)), level.dot(want)));
    }
    function setCameraViews(list, { select = null } = {}) {
        cameraViews.splice(0, cameraViews.length, ...list);
        sceneGraph.expanded.add('camera');
        if (!ctx.activeView.free && !cameraViews.includes(ctx.activeView)) ctx.activeView = FREE_CAMERA;   // the active one was deleted
        for (const v of cameraViews) if (v !== ctx.activeView) v.dirty = false;   // only the active camera can be unsaved
        refreshSceneGraph();
        if (select) sceneGraph.select(viewEntry(select));
        else if (ctx.selection?.kind === 'view' && !cameraViews.includes(ctx.selection.view)) sceneGraph.select(null);
    }

    // A different view angle (e.g. a nearly orthographic side view ↔ perspective, user: "switching between the two jumps
    // quite a bit" – the angle was set at once, the camera then flew straight from ~16× the distance): the angle blends like
    // in the view cube's flight, the distance follows it (the picture at the orbit centre keeps its size, blended between
    // the two views), the camera swings round the centre instead of flying straight (azimuth + elevation, as the cube). A saved side view at the minimum angle
    // becomes a nearly orthographic one again (turning away brings back the angle before).
    function flyToView(view) {
        splatSpin.active = false;
        cancelFlight();
        const fromPos = camera.position.clone(), fromTarget = controls.target.clone();
        const toPos = new THREE.Vector3().fromArray(view.position), toTarget = new THREE.Vector3().fromArray(view.target);
        const fromFov = viewAngle(camera), toFov = view.fov ?? fromFov;
        const userFov = orthoView?.fov ?? fromFov;
        orthoView = null;
        ctx.flight = {
            t0: performance.now(), duration: 600,
            fromPos, fromTarget, toPos, toTarget,
            fromRoll: camera.userData.roll || 0, toRoll: view.roll || 0, clip: view.near ?? null,
        };
        ctx.clipNear = null;
        if (Math.abs(lensScale(toFov) / lensScale(fromFov) - 1) > 0.01) {
            // direction in azimuth + elevation like the view cube (azimuth the shorter way) – a slerp along the great circle
            // reached a top view with the azimuth of the start and turned it round quickly in the last frames (user)
            const from = new THREE.Spherical().setFromVector3(fromPos.clone().sub(fromTarget));
            const to = new THREE.Spherical().setFromVector3(toPos.clone().sub(toTarget));
            const dTheta = ((to.theta - from.theta) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
            ctx.flight.zoom = { fromFov, toFov, fromTheta: from.theta, dTheta, fromPhi: from.phi, toPhi: to.phi,
                fromSize: from.radius * lensScale(fromFov), toSize: to.radius * lensScale(toFov) };
        } else {
            setViewAngle(camera, toFov);
        }
        if (toFov <= ORTHO_FOV + 1e-6 && userFov > ORTHO_FOV + 1e-6) {
            ctx.flight.ortho = { fov: userFov, dir: toPos.clone().sub(toTarget).normalize() };
        }
        streamFit.active = false;
        if (view.dof) { dof.fromJSON(view.dof); dof.apply(); }
        applyViewLook(view);
        flightInteraction = true;
        pathTracing.beginInteraction();
    }

    // A camera flight (double click, saved view) pauses path tracing (beginInteraction). It must be ended exactly
    // once – also when the flight is cancelled or replaced (scene restore, panel input, load fit). Previously
    // cancelling left the path tracer in "motion" for good: status "Bewegung – Pathtracing pausiert", HQ black.
    let flightInteraction = false;
    function endFlightInteraction() {
        if (!flightInteraction) return;
        flightInteraction = false;
        pathTracing.endInteraction();
    }
    function cancelFlight() {
        splatSpin.active = false;
        ctx.flight = null;
        endFlightInteraction();
    }

    function frameFit(object, fovDeg = camera.fov) {
        const box = new THREE.Box3();
        for (const o of object.isMeshSet ? object.members : [object]) {   // multi-selection
            o.updateMatrixWorld(true);
            o.traverseVisible(c => {
                if (c.userData.volumeBox) box.union(new THREE.Box3().copy(c.userData.volumeBox).applyMatrix4(c.matrixWorld));   // grid volumes
                if (!c.isMesh) return;
                box.union(new THREE.Box3().copy(localBox(c)).applyMatrix4(c.matrixWorld));
            });
        }
        if (box.isEmpty()) return null;
        const sphere = box.getBoundingSphere(new THREE.Sphere());
        const vFov = THREE.MathUtils.degToRad(fovDeg / 2);
        const fov = Math.min(vFov, Math.atan(Math.tan(vFov) * camera.aspect));
        const dist = Math.max(sphere.radius, 1e-3) / Math.sin(fov) * 1.15;
        const dir = camera.position.clone().sub(controls.target).normalize();
        return { position: sphere.center.clone().addScaledVector(dir, dist), target: sphere.center.clone(), dist };
    }
    // clipping planes for a camera at `position`, `dist` from what it frames: near matching the object (small parts are not
    // cut), far covering the whole scene from there – previously far stayed at the first model (small STEP part + building
    // added → everything clipped) and near only ever shrank (poor depth precision for large scenes)
    function fitClipping(dist, position) {
        const sceneBox = modelBox(slicer.group);
        const reach = sceneBox.isEmpty() ? 0 : position.distanceTo(sceneBox.getCenter(new THREE.Vector3())) + sceneBox.getSize(new THREE.Vector3()).length() / 2;
        camera.near = dist * 0.001;
        camera.far = Math.max(dist * 100, reach * 2);
        camera.updateProjectionMatrix();
    }
    function frameObject(object) {
        streamFit.active = false;
        splatSpin.active = false;
        const fit = frameFit(object);
        if (!fit) return;
        ctx.flight = {
            t0: performance.now(), duration: 450,
            fromPos: camera.position.clone(), fromTarget: controls.target.clone(),
            toPos: fit.position, toTarget: fit.target,
        };
        fitClipping(fit.dist, fit.position);
        flightInteraction = true;
        pathTracing.beginInteraction();
    }
    function updateFlight() {
        if (!ctx.flight) return;
        const u = Math.min((performance.now() - ctx.flight.t0) / ctx.flight.duration, 1);
        const k = u * u * (3 - 2 * u);
        if (ctx.flight.orbit) {   // view cube: azimuth and elevation around the orbit centre, the distance stays
            const o = ctx.flight.orbit;
            // view angle towards/away from nearly orthographic: the distance follows it (dolly zoom – the orbit centre's
            // plane keeps its size)
            let dist = o.dist;
            if (o.toFov !== o.fromFov) {
                const fov = blendFov(o.fromFov, o.toFov, k);
                dist *= lensScale(o.fromFov) / lensScale(fov);
                setViewAngle(camera, fov);
            }
            _flightDir.setFromSphericalCoords(dist, o.fromPhi + (o.toPhi - o.fromPhi) * k, o.fromTheta + o.dTheta * k);
            camera.position.copy(o.center).add(_flightDir);
        } else if (ctx.flight.zoom) {   // saved view with another view angle: angle blended, distance following it (flyToView)
            const z = ctx.flight.zoom;
            controls.target.lerpVectors(ctx.flight.fromTarget, ctx.flight.toTarget, k);
            const fov = blendFov(z.fromFov, z.toFov, k);
            const size = Math.exp(Math.log(z.fromSize) * (1 - k) + Math.log(z.toSize) * k);
            _flightDir.setFromSphericalCoords(size / lensScale(fov), z.fromPhi + (z.toPhi - z.fromPhi) * k, z.fromTheta + z.dTheta * k);
            camera.position.copy(controls.target).add(_flightDir);
            setViewAngle(camera, fov);
        } else {
            camera.position.lerpVectors(ctx.flight.fromPos, ctx.flight.toPos, k);
            controls.target.lerpVectors(ctx.flight.fromTarget, ctx.flight.toTarget, k);
        }
        if (ctx.flight.toRoll !== undefined) {   // views with roll: the shorter way round
            const d = ((ctx.flight.toRoll - ctx.flight.fromRoll + 540) % 360) - 180;
            camera.userData.roll = ctx.flight.fromRoll + d * k;
        }
        controls.update();   // fires 'change' -> path tracing pauses during the flight
        if (u === 1) {
            // a camera of the file with a clip start (one behind a wall that clips it away): the near plane there until the
            // user moves the camera – raster and path tracer (its rays start on the near plane)
            if (ctx.flight.clip > 0) { ctx.clipNear = ctx.flight.clip; camera.near = ctx.clipNear; camera.updateProjectionMatrix(); }
            if (ctx.flight.fit) fitClipping(ctx.flight.fit.dist, ctx.flight.fit.position);
            if (ctx.flight.ortho) {
                orthoView = ctx.flight.ortho;
                // ~18× further away: near plane along (depth precision – far grows by itself, syncViewDependents)
                camera.near = Math.max(camera.near, camera.position.distanceTo(controls.target) * 0.001);
                camera.updateProjectionMatrix();
            }
            ctx.flight = null;   // (following during loading is "quiet": without begin/endInteraction)
            endFlightInteraction();
        }
    }
    const _flightDir = new THREE.Vector3();

    // objects sensibly"): a face of the view cube narrows the view angle to ORTHO_FOV and moves the camera back by the same
    // factor (dolly zoom, ~18× at 50°) – the plane of the orbit centre keeps its size, the perspective is practically gone.
    // No orthographic camera: path tracer, fisheye, depth of field, picking, LOD all work with the perspective one. Panning
    // and zooming keep the view; turning away (mouse, view cube drag, an edge/corner view) brings the user's view angle back
    // the same way (ORTHO_RESTORE_MS, also while still dragging) – a fisheye too. A view angle set elsewhere (camera panel, a
    // scene) ends it.
    const ORTHO_FOV = MIN_VIEW_ANGLE;
    const ORTHO_RESTORE_MS = 350;
    const ORTHO_LEAVE = Math.cos(THREE.MathUtils.degToRad(0.5));   // turned further than this: back to perspective
    let orthoView = null;   // { fov: the user's view angle, dir: view direction (target → camera), restore: { t0, from } }
    // how much a view angle shrinks the picture's centre (screen radius per angle there): perspective tan(angle / 2); the
    // fisheye beyond PERSPECTIVE_LIMIT (fisheye.js: θ = k·atan(ρ·tan(limit / 2)), k = angle / limit) k·tan(limit / 2) – the
    // same at the limit, so the camera distance follows any view angle (also out of the fisheye, user: "steer the transition
    // by the view angle") and the orbit centre keeps its size
    const TAN_LIMIT_HALF = Math.tan(THREE.MathUtils.degToRad(PERSPECTIVE_LIMIT) / 2);
    const lensScale = deg => (deg <= PERSPECTIVE_LIMIT ? Math.tan(THREE.MathUtils.degToRad(deg) / 2) : deg / PERSPECTIVE_LIMIT * TAN_LIMIT_HALF);
    const lensAngle = scale => (scale <= TAN_LIMIT_HALF ? THREE.MathUtils.radToDeg(2 * Math.atan(scale)) : scale / TAN_LIMIT_HALF * PERSPECTIVE_LIMIT);
    // view angle between two, even in lensScale on a log scale – the distance changes evenly (linear in degrees it raced away
    // near the narrow end)
    const blendFov = (a, b, k) => lensAngle(Math.exp(Math.log(lensScale(a)) * (1 - k) + Math.log(lensScale(b)) * k));
    const _orthoDir = new THREE.Vector3();
    function updateOrthoView() {
        const o = orthoView;
        if (!o || ctx.flight) return;
        const now = performance.now();
        if (!o.restore) {
            if (Math.abs(viewAngle(camera) - ORTHO_FOV) > 1e-6) { orthoView = null; return; }
            _orthoDir.subVectors(camera.position, controls.target).normalize();
            if (_orthoDir.dot(o.dir) > ORTHO_LEAVE) return;
            o.restore = { t0: now, from: ORTHO_FOV };
        }
        const u = Math.min((now - o.restore.t0) / ORTHO_RESTORE_MS, 1);
        const fov = blendFov(o.restore.from, o.fov, u * u * (3 - 2 * u));
        const before = viewAngle(camera);
        // the live offset (the user may be turning): only its length changes
        _orthoDir.subVectors(camera.position, controls.target).multiplyScalar(lensScale(before) / lensScale(fov));
        camera.position.copy(controls.target).add(_orthoDir);
        setViewAngle(camera, fov);
        if (u === 1) orthoView = null;
    }

    // The camera turns around the current orbit centre (a straight flight to the opposite side would pass through
    // the centre), distance kept, roll back to 0. Interpolated in azimuth + elevation (OrbitControls' coordinates):
    // a rotation along the great circle (slerp) reached top/bottom with the azimuth of the start and swung it
    // around to the top view's in the last frames (right → top: a 90° jump). Top/bottom: OrbitControls needs an
    // azimuth → tilted minimally towards the front, so the front is at the bottom of the top view (at the top of
    // the bottom view), the usual convention.
    function flyToDirection(dir) {
        streamFit.active = false;
        cancelFlight();
        const center = controls.target.clone();
        const from = new THREE.Spherical().setFromVector3(camera.position.clone().sub(center));
        const to = new THREE.Spherical().setFromVector3(Math.abs(dir.y) > 0.999 ? new THREE.Vector3(0, Math.sign(dir.y), 1e-3) : dir);
        // shorter way round in azimuth; from top/bottom (azimuth undefined there) it simply turns into the new one
        const dTheta = ((to.theta - from.theta) % (2 * Math.PI) + 3 * Math.PI) % (2 * Math.PI) - Math.PI;
        // a face (top, front, left …): nearly orthographic (orthoView); an edge/corner view: the user's view angle again
        const n = dir.clone().normalize();
        const face = Math.max(Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)) > 0.999;
        const angle = viewAngle(camera);
        const userFov = orthoView?.fov ?? angle;
        const ortho = face;   // also from the fisheye: the view angle blends through it (lensScale)
        orthoView = null;
        ctx.flight = {
            t0: performance.now(), duration: 500,
            orbit: { center, dist: from.radius, fromTheta: from.theta, dTheta, fromPhi: from.phi, toPhi: to.phi,
                fromFov: angle, toFov: ortho ? ORTHO_FOV : userFov },
            fromRoll: camera.userData.roll || 0, toRoll: 0,
            ortho: ortho && { fov: userFov, dir: new THREE.Vector3().setFromSpherical(to).normalize() },
        };
        flightInteraction = true;
        pathTracing.beginInteraction();
    }
    const _orbit = new THREE.Spherical();
    function orbitCamera(dx, dy) {
        const offset = camera.position.clone().sub(controls.target);
        _orbit.setFromVector3(offset);
        _orbit.theta -= dx * 0.012;
        _orbit.phi = THREE.MathUtils.clamp(_orbit.phi - dy * 0.012, 1e-4, Math.PI - 1e-4);
        camera.position.copy(controls.target).add(offset.setFromSpherical(_orbit));
        controls.update();   // 'change' → path tracing reduced like orbiting with the mouse
    }

    // Gaussian splats: one cloud without parts – double click flies towards the point hit instead (it becomes the
    // orbit centre, the camera keeps its direction and covers 60 % of the way; again = closer)
    function flyToPoint(point) {
        streamFit.active = false;
        cancelFlight();
        const dist = camera.position.distanceTo(point) * 0.4;
        const dir = camera.position.clone().sub(point).normalize();
        ctx.flight = {
            t0: performance.now(), duration: 600,
            fromPos: camera.position.clone(), fromTarget: controls.target.clone(),
            toPos: point.clone().addScaledVector(dir, dist), toTarget: point.clone(),
        };
        camera.near = Math.min(camera.near, dist * 0.01);
        camera.updateProjectionMatrix();
        flightInteraction = true;
        pathTracing.beginInteraction();
    }

    return {
        cancelFlight, setCameraRoll, frameFit, flyToView, flyToDirection, frameObject, activateCamera, captureView,
        setCameraViews, samePose, orbitCamera, flyToPoint, rollFromUp, followCameraTrack, updateFlight, updateOrthoView,
        applyCameraRoll, updateCameraDirty,
    };
}
