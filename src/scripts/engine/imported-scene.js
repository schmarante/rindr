// What a model file brings along besides its parts: lamps, cameras, environment, exposure – taken over when it is opened,
// removed again with the next model.

import * as THREE from 'three/webgpu';
import { t } from '../i18n.js';
import { debugLog } from '../log.js';
import { prepareAreaLights, lightKind, createLight, strengthFromIntensity, aimLight } from '../scene-lights.js';

/** @param {object} ctx  what it uses of the player (viewer.js); values that change are read and set through it */
export function createImportedScene(ctx) {
    const {
        camera, rollFromUp, TONE_MAPPINGS, roundMm, cameraViews, setCameraViews, flashStatus, dirLight1, dirLight2,
        lightsGroup, sceneLights, lightNameOf, rememberLightDirection, fitLocalShadow, ambientLight, setSceneLights,
        fitShadows, lightCenter, lightsChanged, dof, applyViewLook, environment, scene, showStatus, toUi, showProperties,
        pathTracing,
    } = ctx;

    function addImportedViews(cameras, root, boxCenter) {
        if (!cameras?.length) return;
        root.updateMatrixWorld(true);
        const m = root.matrixWorld, windowAspect = camera.aspect || 1;
        const center = boxCenter.clone().applyMatrix4(m);
        const added = [];
        for (const c of cameras) {
            const position = new THREE.Vector3().fromArray(c.position).applyMatrix4(m);
            const dir = new THREE.Vector3().fromArray(c.direction).transformDirection(m);
            let target = c.target ? new THREE.Vector3().fromArray(c.target).applyMatrix4(m) : null;
            if (target && target.distanceTo(position) < 0.02 * center.distanceTo(position)) target = null;
            if (!target) {
                const along = center.clone().sub(position).dot(dir);
                target = position.clone().addScaledVector(dir, along > 0 ? along : center.distanceTo(position) || 1000);
            }
            const tan = Math.tan(THREE.MathUtils.degToRad(c.fov) / 2), a = c.aspect || windowAspect;
            let tv = c.fovAxis === 'v' ? tan : c.fovAxis === 'd' ? tan / Math.sqrt(1 + a * a) : tan / a;
            if (c.aspect) tv = Math.max(tv, tv * c.aspect / windowAspect);
            const view = {
                name: c.name || t('cameraViews.name', { n: ctx.cameraViewSeq + 1 }), position: position.toArray(), target: target.toArray(),
                fov: THREE.MathUtils.radToDeg(2 * Math.atan(tv)), roll: rollFromUp(target.clone().sub(position), new THREE.Vector3().fromArray(c.up).transformDirection(m)),
                ...(c.near > 0 ? { near: c.near * new THREE.Vector3().setFromMatrixScale(m).x } : {}),
                // the file's output aspect (its render size): the render window's "As in file" picture size (export-size.js)
                ...(c.aspect > 0 ? { aspect: +c.aspect.toFixed(5) } : {}),
            };
            // the file's picture (pbrt: film ISO × shutter time; lens radius + focus distance → depth of field – f-number
            // for the focal length this angle gives on 35 mm film, as dof.js computes the aperture)
            if (c.exposure > 0) view.exposure = c.exposure;
            if (c.toneMapping && TONE_MAPPINGS[c.toneMapping]) view.toneMapping = c.toneMapping;
            if (c.aperture > 0 && c.focusDistance > 0) {
                const scaleM = new THREE.Vector3().setFromMatrixScale(m).x;
                const focal = 0.5 * (35 / Math.max(windowAspect, 1)) / Math.tan(THREE.MathUtils.degToRad(view.fov) / 2);
                view.dof = { enabled: true, fStop: Math.min(Math.max(focal / (2 * c.aperture * scaleM), 0.1), 64), focusDistance: c.focusDistance * scaleM, blades: 0, autoFocus: false, showPlane: false };
            } else view.dof = { enabled: false };   // no lens in the file = a pinhole: depth of field off when it becomes active (it stayed on from the scene before)
            // an animated camera (MAX): its path through the root like the pose, the roll per sample; it follows the clip's
            // time while active (followCameraTrack)
            if (c.track) {
                const tr = c.track, n = tr.times.length;
                const at = (list, i) => new THREE.Vector3().fromArray(list, i * 3);
                const track = { times: tr.times, position: [], target: [], roll: [] };
                for (let i = 0; i < n; i++) {
                    const p = at(tr.position, i).applyMatrix4(m), q = at(tr.target, i).applyMatrix4(m);
                    track.position.push(...p.toArray().map(roundMm)); track.target.push(...q.toArray().map(roundMm));
                    track.roll.push(+rollFromUp(q.clone().sub(p), at(tr.up, i).transformDirection(m)).toFixed(4));
                }
                view.track = track;
                view.name = t('cameraViews.animated', { name: view.name });
            }
            if (cameraViews.some(v => v.name === view.name && new THREE.Vector3().fromArray(v.position).distanceTo(position) < 1e-3)) continue;
            added.push({ id: ++ctx.cameraViewSeq, ...view, fromFile: true });   // fromFile: leaves with the next main model
        }
        if (!added.length) return added;
        setCameraViews([...cameraViews, ...added]);
        flashStatus(t('status.camerasImported', { count: added.length }), 4000);
        return added;
    }
    // Lights of an imported file (glTF, .fbx, MAX, .c4d, .blend, USD – importedLight in mesh-importer.js; user: "take over the
    // lights from gltf/fbx/max etc.") → scene lights, `fixed` (they stay at their fixtures when the scene size changes,
    // scene-lights.js). In the model's space like the cameras: through its root into the scene.
    // Brightness: files light for their own exposure (physical units, or relative ones without falloff), RINDR's picture is
    // calibrated for its default lights – so the file's lights keep their ratios and are scaled together: the illuminance
    // they give at the model's centre (unshadowed, each light from at least a tenth of the model size, spots as if aimed at
    // it) sums to that of the default lights (main + fill). The default lights are switched off then (still in the Scene
    // Graph); lights the user added stay. modelSize: the model's diagonal in the scene (mm).
    async function addImportedLights(lights, root, boxCenter, modelSize) {
        if (!lights?.length) return;
        root.updateMatrixWorld(true);
        const m = root.matrixWorld, unit = new THREE.Vector3().setFromMatrixScale(m).x;
        const center = boxCenter.clone().applyMatrix4(m);
        const size = Math.max(modelSize, 1e-6);
        const items = lights.map(l => {
            const position = new THREE.Vector3().fromArray(l.position).applyMatrix4(m);
            const dir = new THREE.Vector3().fromArray(l.direction).transformDirection(m);
            const target = l.target ? new THREE.Vector3().fromArray(l.target).applyMatrix4(m)
                : position.clone().addScaledVector(dir, Math.max(center.clone().sub(position).dot(dir), size * 0.5));
            const d = Math.max(position.distanceTo(center), size * 0.1);   // mm
            const width = (l.width ?? size * 0.1) * (l.width ? unit : 1), height = (l.height ?? l.width ?? size * 0.1) * (l.height || l.width ? unit : 1);
            const areaMm = width * height * (l.kind === 'disc' ? Math.PI / 4 : 1);
            // illuminance at the centre in the file's own terms
            const e = l.unit === 'candela' ? l.intensity / (d / 1000) ** 2
                : l.unit === 'nits' ? l.intensity * (areaMm / 1e6) / (d / 1000) ** 2
                    : l.intensity;   // lux, relative
            return { l, position, target, d, width, height, areaMm, e: l.kind === 'directional' ? l.intensity : e };
        });
        debugLog(`[Lights] from the file: ${lights.map(l => `${l.name} ${l.kind} ${l.intensity.toPrecision(4)} ${l.unit}${l.width ? ` ${l.width.toFixed(0)}×${l.height?.toFixed(0)}` : ''}`).join(', ')}`);
        const total = items.reduce((a, x) => a + x.e * Math.max(...x.l.color, 0), 0);
        // lights in absolute units (pbrt: the scene's own exposure comes with its camera) keep their values
        const absolute = lights.every(l => l.absolute);
        if (!(total > 0) && !absolute) return;
        const defaults = [dirLight1, dirLight2].filter(l => l.parent === lightsGroup && l.visible);
        const reference = defaults.reduce((a, l) => a + l.intensity, 0) || dirLight1.intensity + dirLight2.intensity;
        const k = absolute ? 1 : reference / total;
        if (items.some(x => x.l.kind === 'rect' || x.l.kind === 'disc')) await prepareAreaLights();
        const created = [];
        for (const { l, position, target, d, width, height, areaMm } of items) {
            if (sceneLights().some(o => o.name === l.name && lightKind(o) === l.kind && o.position.distanceTo(position) < 1e-3)) continue;   // loaded again
            const light = createLight(l.kind, l.name || lightNameOf(l.kind));
            const meta = light.userData.rindr;
            meta.fixed = true;
            if (l.opaque && light.isRectAreaLight) meta.opaque = true;   // blocks what lies behind it (path tracer)
            light.color.setRGB(...l.color);
            light.position.copy(position);
            meta.target = target.toArray();
            // three.js intensities (scene in mm): directional = illuminance, point/spot = intensity (E = I / d²), area =
            // luminance (E ≈ L · A / d²)
            light.intensity = l.kind === 'directional' ? k * l.intensity
                : l.kind === 'rect' || l.kind === 'disc' ? (l.unit === 'nits' ? k * l.intensity : k * l.intensity * d * d / Math.max(areaMm, 1e-9))
                    : l.unit === 'candela' ? k * l.intensity * 1e6 : k * l.intensity * d * d;
            if (light.isSpotLight) {
                light.angle = THREE.MathUtils.degToRad(Math.min(Math.max(l.angle ?? 30, 1), 89));
                light.penumbra = Math.min(Math.max(l.penumbra ?? 0.2, 0), 1);
                light.radius = l.radius ? l.radius * unit : size * 0.01;
            }
            if (light.isRectAreaLight) {
                light.width = width; light.height = height;
                // orientation of the rectangle about its axis: its height along `up` (long strip lights)
                if (l.up) meta.up = new THREE.Vector3().fromArray(l.up).transformDirection(m).toArray();
            }
            meta.size = ctx.lightSize;
            meta.strength = strengthFromIntensity(light, ctx.lightSize);
            aimLight(light);
            if (light.isDirectionalLight) { light.position.copy(center).addScaledVector(target.clone().sub(position).normalize().negate(), size); rememberLightDirection(light); }
            else if (light.shadow) fitLocalShadow(light, ctx.lightSize);
            if (light.shadow) light.shadow.intensity = ctx.shadowsOn ? 1 : 0;
            created.push(light);
        }
        if (!created.length) return;
        for (const l of defaults) { l.visible = false; switchedOffByFile.add(l); }
        // a render scene's light is complete – no fill from the ambient light either (still in the Scene Graph)
        if (absolute && ambientLight.visible) { ambientLight.visible = false; switchedOffByFile.add(ambientLight); }
        setSceneLights([...sceneLights(), ...created]);
        fitShadows(ctx.lightSize, lightCenter.clone());
        flashStatus(t(defaults.length ? 'status.lightsImported' : 'status.lightsImportedKeep', { count: created.length }), 4000);
        debugLog(`[Lights] imported ${created.length}: k ${k.toExponential(2)}, ${created.map(l => `${l.name} ${lightKind(l)} ${l.intensity.toExponential(2)}`).join(', ')}`);
    }
    // The main model brings its own light (glTF: lamps or glowing surfaces meant as lamps, mesh-importer.js `ownLight`): all
    // default lights off, the ambient light too (still in the Scene Graph, can be switched on again); the HDRI stays – glTF
    // has no environment. notice: say so (with lamps, addImportedLights' status says it already)
    function ownLightOnly(notice) {
        let changed = false;
        for (const l of [dirLight1, dirLight2, ambientLight]) if (l.parent === lightsGroup && l.visible) { l.visible = false; switchedOffByFile.add(l); changed = true; }
        if (!changed) return;
        lightsChanged();
        if (notice) flashStatus(t('status.ownLight'), 4000);
    }
    // Lights a file switched off (default lights, ambient light), the lamps it brought (`fixed`) and its cameras (`fromFile`)
    // belong to that file: a new main model drops lamps and cameras and switches those lights on again (user: "when we drag
    // in a gltf and replace the scene …") – lights and cameras the user made or switched stay as they are
    const switchedOffByFile = new Set();
    function resetFromFile() {
        // the file's camera was looked through: the free camera's own picture back (depth of field, exposure, tone curve,
        // lens effects – kept when that camera became active); then the file's cameras out (the active one → free camera)
        if (ctx.activeView.fromFile && ctx.freePose) {
            if (ctx.freePose.dof) { dof.fromJSON(ctx.freePose.dof); dof.apply(); }
            applyViewLook(ctx.freePose);
        }
        if (cameraViews.some(v => v.fromFile)) setCameraViews(cameraViews.filter(v => !v.fromFile));
        const lamps = sceneLights().filter(l => l.userData.rindr?.fixed && !l.userData.rindr.studio);
        let changed = false;
        for (const l of switchedOffByFile) if (!l.visible && l.parent === lightsGroup) { l.visible = true; changed = true; }
        switchedOffByFile.clear();
        if (lamps.length) setSceneLights(sceneLights().filter(l => !lamps.includes(l)));   // also refreshes everything
        else if (changed) lightsChanged();
    }

    // Environment of a render scene (pbrt – mesh-importer result.environment): its panorama becomes the HDRI, seen as the
    // background, infinitely far (no dome, no ground shadow – the scene brings its floor), with the scene's intensity; a scene
    // without one is lit by its own lights only (pbrt's background is black – the environment off, as in the Scene Graph)
    // MAX studio (mesh-importer.js maxStudio): `floor` – the file's floor as shadow catcher (matte: shadows of the lights
    // only, no colour bleeding), `backdrop` – a plain colour behind everything (the HDRI lights but is not seen), `rotation`
    // / `mirror` of the panorama; `keep` – its HDR is missing: floor and backdrop only, RINDR's HDRI and lights stay
    async function applyImportedEnvironment(env) {
        Object.assign(environment, { ground: !!env.floor?.shadow, reflection: false, wet: false, dome: false, groundEnvShadow: !env.floor?.matte,
            groundReflectBackdrop: !!(env.floor?.matte && env.backdrop) });
        if (env.floor?.matte) environment.groundBounce = 0;
        if (env.backdrop) environment.backdrop = { type: 'solid', colors: [env.backdrop], look: { curve: 'none', exposure: 1 } };
        if (env.keep) {
            environment.background = false;
            environment.apply({ geometry: true });
        } else {
            Object.assign(environment, { lightBoost: 1, mirror: !!env.mirror });
            // the scene's light is complete: RINDR's default lights and the ambient light off (still in the Scene Graph) –
            // also when the file has no lights of its own (lit by its environment only)
            let changed = false;
            for (const l of [dirLight1, dirLight2, ambientLight]) if (l.parent === lightsGroup && l.visible) { l.visible = false; switchedOffByFile.add(l); changed = true; }
            if (changed) lightsChanged();
        }
        if (env.keep) { /* above */ } else if (env.off) {
            environment.on = false;
            environment.apply({ geometry: true });
        } else {
            environment.on = true;
            environment.background = env.background ?? !env.backdrop;
            environment.intensity = env.intensity;
            scene.environmentRotation.y = env.rotation || 0;
            try {
                await environment.selectFile(env.file);
            } catch (err) {
                console.error(`HDRI ${env.file.name}: ${err.message}`);
                showStatus(t('sceneState.hdriError', { name: env.file.name, message: err.message }));
            }
            environment.apply({ geometry: true });
        }
        toUi.tree();
        if (ctx.selection?.kind === 'environment') showProperties();
        ctx.assetsWindow.render();
        ctx.updateAssetsTool();
    }

    // path tracing settings a render scene (pbrt) needs: caustics for its solid glass, more refractions for gems – the
    // refractions never lowered (the user may have set more); both part of the saved scene, shown in the settings
    function applyImportedRender(render) {
        if (render.glassShadow) pathTracing.setGlassShadow({ mode: render.glassShadow });
        if (render.refractionBounces > pathTracing.refractionBounces) pathTracing.setRefractionBounces(render.refractionBounces);
        toUi.settings();
    }

    return {
        resetFromFile, addImportedViews, addImportedLights, ownLightOnly, applyImportedEnvironment, applyImportedRender,
    };
}
