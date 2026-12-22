// The environment (engine): HDRI as light, optionally as background (dome with flat floor), the ground disc (shadow,
// reflection, puddles), the picked backdrop – its state and how it goes into the scene and the path tracer (apply).
// The same object as before for everyone who reads or sets its fields (panels, scene state, host interface).
//   createEnvironment(ctx) – ctx: scene, camera, ground, dome, vignette, contactShadow, splatOpacity, pathTracing,
//   hdriService, assetBase; live: studio(), clouds(), isLoading(); calls: upgradeStudio, smoothChange, showProgress,
//   hideProgress, usePlayer, wake, sceneHasModels, backdropLook, onBackdrop(dark) – the status text dark on a light
//   picked background (a UI concern: reported, not done here)
import * as THREE from 'three/webgpu';
import { loadHdri, listHdris, mirroredHdri, releaseEnvironment } from '../environment.js';
import { lightBehindText } from '../player/backdrop-css.js';
import { GROUND_SURFACE } from '../ground-reflection.js';
import { t } from '../i18n.js';
import { environmentPreview } from './env-preview.js';

// own HDRIs of the HDRI editor (hdri/, notes/hdri-editor.md) are named 'editor:<id>'
export const CUSTOM_HDRI = 'editor:';

export function createEnvironment(ctx) {
    const { scene, camera, ground, dome, vignette, contactShadow, splatOpacity, pathTracing, hdriService, assetBase,
        studio, clouds, isLoading, upgradeStudio, smoothChange, showProgress, hideProgress, usePlayer, wake, sceneHasModels,
        backdropLook, onBackdrop } = ctx;
    const environment = {
        on: true,
        background: false,
        ground: false,
        // ground shadow disc – "size"/"softness" in the panel
        groundRadius: 3,     // soft edge of the ground shadow: ends at this distance from the centre (× model size)
        groundSoftness: 0.6, // share of the radius used for the transition (0 = hard edge)
        groundBounce: 1,     // colour bleeding: light of the model onto the ground (HQ only), 0 = off, 1 = matte ground
        groundEnvShadow: true, // the HDRI casts shadow too (HQ); off = shadows of the lamps only, the HDRI's light counts as
                             // unshadowed (a MAX Matte/Shadow floor – mesh-importer.js maxStudio)
        groundReflectBackdrop: false, // reflections see the ground in the backdrop's colour with its shadow (HQ, HDRI not shown);
                             // off = the HDRI below the horizon (a MAX Matte/Shadow floor: on)
        // ground reflection + bad weather (ground-reflection.js, path tracer only) – on the same disc, also without the shadow
        reflection: false,
        reflectionStrength: 0.5,
        reflectionBlur: 0.2,
        wet: false,          // bad weather: procedural puddles
        puddles: 0.4,        // share of the ground covered by puddles
        puddleSize: 0.5,     // puddle pattern size (× model size)
        dome: true,          // "flatten ground": HDRI background as a dome with flat floor instead of infinitely far away
        intensity: 0.5,      // brightness of the HDRI (visible background and base of the light; calibrated with the lights)
        lightBoost: 1,       // factor on the intensity: light and visible background (like the panel preview)
        domeShift: 0,        // "HDRI height": HDRI pushed up (share of 90°) – sphere and projected floor
        groundHeight: 1,     // "floor height": projection point above the ground (× model size) – floor distortion
        domeRadius: 10,      // "sphere size": radius of the background sphere (× model size) – parallax when zooming
        modelSize: 1,        // size of the whole scene (all models) – floor, dome, ground shadow scale with it
        groundY: 0,
        centerX: 0,          // middle of the scene's footprint (several models side by side)
        centerZ: 0,
        texture: studio(),
        mirror: false,       // HDRI mirrored left ↔ right (setMirror – panoramas of renderers that read them the other way round)
        hdris: listHdris(),  // files in public/hdr
        hdri: '',            // '' = procedural studio, 'editor:<id>' = own HDRI of the HDRI editor
        // background when the HDRI is not shown: null = the built-in dark vignette, otherwise { type: 'radial' | 'linear' |
        // 'solid', colors: [hex, hex], look: { curve, exposure } } – shown as picked with the look of the moment it was
        // picked, afterwards part of the scene (backdropLook)
        backdrop: null,
        custom: new Map(),   // HDRI editor (hdri/): id -> description (hdri-model.js), rendered in a worker
        /** display name of an own HDRI ('editor:<id>'), otherwise null */
        customName(name) {
            return name?.startsWith(CUSTOM_HDRI) ? this.custom.get(name.slice(CUSTOM_HDRI.length))?.name ?? null : null;
        },
        /** HDRI editor while editing: show `texture` (the name stays) */
        useTexture(texture) {
            const previous = this.texture;
            this.texture = texture;
            ground.setEnvironment(texture);
            this.apply();
            if (previous !== studio() && previous !== texture) releaseEnvironment(previous);   // (shared: other players keep it)
        },
        /** picture of the current HDRI, width × height (environment panel): × intensity × light boost, turned like the
         *  light – ImageData, null while there is no texture data */
        preview(width, height) {
            return environmentPreview(this.texture, this.intensity * this.lightBoost, scene.environmentRotation.y, width, height);
        },
        _loadId: 0,
        /**
         * Choose an HDRI ('' = studio). Loads in a worker; when switching quickly the last choice wins.
         * @param {string} name
         * @param {(p: object) => void} [onProgress]
         */
        hdriUrls: {},   // HDRIs loaded from files (asset window): name -> blob URL
        /** HDRI from a file (asset window, relink): becomes selectable under its name */
        selectFile(file, onProgress) {
            this.hdriUrls[file.name] ??= URL.createObjectURL(file);
            if (!this.hdris.includes(file.name)) this.hdris.push(file.name);
            return this.select(file.name, onProgress);
        },
        pending: null,   // the latest select() until its HDRI is in place (material previews wait for it)
        select(name, onProgress) {
            const run = this._select(name, onProgress);
            this.pending = run.catch(() => false);
            return run;
        },
        // Progress (loading, decoding, rendering an own HDRI) in the status monitor bottom left – not in the panel;
        // hidden afterwards unless a model is loading (that one owns the display then)
        async _select(name, onProgress) {
            const id = ++this._loadId;
            this.hdri = name;
            if (!name) upgradeStudio();
            let texture = studio();
            const progress = p => {
                onProgress?.(p);
                if (id === this._loadId) showProgress(t(p.decoding ? 'status.decodingHdri' : 'status.loadingHdri'), p.total ? p.loaded / p.total : undefined);
            };
            try {
                if (name?.startsWith(CUSTOM_HDRI)) {
                    // own HDRI: rendered from its description in the worker
                    const doc = this.custom.get(name.slice(CUSTOM_HDRI.length));
                    if (!doc) throw new Error(t('hdriEditor.missing'));
                    showProgress(t('status.renderingHdri'));
                    texture = await hdriService.texture(doc);
                    if (this.mirror) { const rendered = texture; texture = mirroredHdri(rendered); releaseEnvironment(rendered); }
                    if (id === this._loadId) await pathTracing.prepareEnvironment(texture);
                    if (id !== this._loadId) { releaseEnvironment(texture); return false; }
                } else if (name) {
                    // relinked HDRI (asset window): blob URL of the dropped file, otherwise public/hdr
                    progress({});
                    texture = await loadHdri(this.hdriUrls[name] || `${assetBase}hdr/${encodeURIComponent(name)}`, progress);
                    if (this.mirror) { const loaded = texture; texture = mirroredHdri(loaded); releaseEnvironment(loaded); }
                    // path tracer's importance-sampling table in a worker first: raster and HQ switch together
                    if (id === this._loadId) await pathTracing.prepareEnvironment(texture);
                    if (id !== this._loadId) { releaseEnvironment(texture); return false; }
                }
            } finally {
                if (id === this._loadId && !isLoading()) hideProgress();
            }
            // soft transition now that the new HDRI is there (the change is recorded at the selection – loading and
            // decoding take ~1 s, the transition started then was long over and the HDRI jumped in)
            smoothChange();
            const previous = this.texture;
            this.texture = texture;
            ground.setEnvironment(texture);
            this.apply();
            if (previous !== studio() && previous !== texture) releaseEnvironment(previous);   // (shared: other players keep it)
            return true;
        },
        /** mirror the HDRI left ↔ right (not the procedural studio – it follows the camera); the choice stays for later HDRIs */
        async setMirror(on) {
            this.mirror = !!on;
            const texture = this.texture;
            if (!this.hdri || texture === studio() || !texture?.image?.data || !!texture.userData.mirrored === this.mirror) return;
            const id = ++this._loadId;   // a selection meanwhile wins
            const copy = mirroredHdri(texture);
            await pathTracing.prepareEnvironment(copy);
            if (id !== this._loadId || this.texture !== texture) { copy.dispose(); return; }
            smoothChange();
            this.texture = copy;
            ground.setEnvironment(copy);
            this.apply();
            releaseEnvironment(texture);   // (a shared HDRI: other players keep it)
        },
        // Transfer state to scene + path tracer. params: only intensity/rotation changed (fast)
        matte: null,         // image export: plain background colour instead of HDRI/vignette (light unchanged)
        apply({ geometry = false, params = false } = {}) {
            usePlayer();   // ground, dome and shadow catcher write the page's uniforms: this player's values
            wake('environment');
            this.onChange?.();   // preview in the environment panel (texture, intensity, light boost, rotation)
            scene.environment = this.on ? this.texture : null;
            clouds().setEnvironment(this.on ? this.texture : studio(), this.on ? this.intensity * this.lightBoost : 0.8, this.on ? scene.environmentRotation.y : 0);
            const showHdri = this.on && this.background && !this.matte;
            scene.background = this.matte || (showHdri ? this.texture : vignette.texture);
            // light and visible HDRI = intensity × boost (user: the background should look like the panel preview)
            scene.environmentIntensity = this.intensity * this.lightBoost;
            scene.backgroundIntensity = showHdri ? this.intensity * this.lightBoost : 1;
            if (showHdri) scene.backgroundRotation.copy(scene.environmentRotation);
            else if (!this.matte) vignette.update(camera, scene, backdropLook());
            // the status text (start, drop hint …) dark on a light picked background
            onBackdrop(!showHdri && lightBehindText(this.backdrop));
            pathTracing.backgroundFollowsCamera = !showHdri && !this.matte;
            contactShadow.markDirty();
            splatOpacity.markDirty();   // ground shadow of the splats (height, on/off)
            const groundWas = ground.enabled;
            ground.enabled = this.on && (this.ground || this.reflection || this.wet);
            ground.shadow = this.ground;
            ground.bounce = this.groundBounce;
            ground.envShadow = this.groundEnvShadow;
            // the ground in reflections in the backdrop's colour (its mean, as scene radiance) instead of the HDRI below the horizon
            const ramp = this.groundReflectBackdrop && !showHdri ? backdropLook()?.ramp : null;
            ground.reflectedFloor = ramp ? rampMean(ramp) : null;
            GROUND_SURFACE.params.value.set(this.reflection ? this.reflectionStrength : 0, this.reflectionBlur, this.wet ? 1 : 0, this.puddles);
            GROUND_SURFACE.params2.value.set(Math.max(this.puddleSize * this.modelSize, 1e-6), this.centerX, this.centerZ, showHdri ? 1 : 0);
            // ground disc: ring spacing relative to the model size (pure tessellation, no projection any more)
            const fadeEnd = this.groundRadius * this.modelSize;
            GROUND_SURFACE.params3.value.set(fadeEnd * (1 - this.groundSoftness), fadeEnd, 0, 0);   // reflection/puddles edge
            ground.place(this.groundY, this.modelSize, fadeEnd * (1 - this.groundSoftness), fadeEnd, this.centerX, this.centerZ);
            // one surface (flat floor → rounded edge → sphere) seen from the projection point above the ground centre
            const floorHeight = this.groundHeight * this.modelSize;
            dome.set(scene, {
                // no model yet: the plain panorama (the dome is sized by the models)
                enabled: showHdri && this.dome && !this.matte && sceneHasModels(), texture: this.texture, center: new THREE.Vector3(this.centerX, this.groundY + floorHeight, this.centerZ),
                radius: this.domeRadius * this.modelSize, floor: floorHeight,
                shift: this.domeShift,   // edge between floor and sphere: fixed rounding (background-dome.js default)
            });
            dome.update(camera);
            ground.update(scene);
            if (params) pathTracing.updateEnvironmentParams(); else pathTracing.updateEnvironment();
            pathTracing.updateMaterials();
            // ground pattern rotates with the HDRI -> update the ground disc's placement in the path tracer
            if (geometry || groundWas !== ground.enabled || (params && ground.enabled)) pathTracing.updateTransforms();
        },
    };
    return environment;
}

// mean colour of a backdrop ramp (backgroundRamp: rgb triples, scene radiance)
function rampMean(ramp) {
    const c = new THREE.Color(0, 0, 0), n = ramp.length / 3;
    for (let i = 0; i < ramp.length; i += 3) { c.r += ramp[i]; c.g += ramp[i + 1]; c.b += ramp[i + 2]; }
    return c.multiplyScalar(1 / n);
}
