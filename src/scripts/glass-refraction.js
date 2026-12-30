// Glass in the raster view (Default): the ray refracted at the surface is followed to where it leaves the glass, refracted
// a second time and followed to what it hits – three.js alone shifts the picture behind by a fixed `thickness`, a solid
// ball looks like a pane there. Own implementation of the usual two-interface refraction in screen space.
//
// 1. pass (inside the main render, render-batcher.js `beforeDraw`; only with glass in view): the back faces of the glass
//    objects nearest to the camera – world position + object id, world normal
// 2. in the glass material (GlassLighting below): the refracted ray against the back face's plane at its projected end,
//    repeated (a plane is found at once, a curved surface in a few steps). Another object's id, no back face (open mesh)
//    or no agreement → three.js' result with the fixed thickness, as before
// 3. absorption over the distance really travelled (world units), refraction glass → air at the exit; total reflection:
//    once inside, to a further exit
// 4. the ray outside: against the opaque models and the ground plane (screen-rays.js), otherwise the background in
//    that direction. Colours from the frame's copy of the opaque picture (blurred by roughness, as three.js)
//
// A uniform switches it on for the main render of a frame only: cube faces, shadow maps, thumbnails keep the simple glass.
import * as THREE from 'three/webgpu';
import { Fn, If, Loop, Break, uniform, textureLoad, vec2, vec3, vec4, float, int, bool, mrt, varying, instanceIndex, positionWorld,
    normalWorldGeometry, cameraPosition, cameraViewMatrix, cameraProjectionMatrix, cameraViewport, refract, reflect, roughness, ior, thickness,
    attenuationColor, attenuationDistance, diffuseColor, specularColor, specularF90, EnvironmentBRDF, viewportOpaqueMipTexture, textureBicubicLevel,
    equirectUV, backgroundRotation, backgroundIntensity, pmremTexture, materialEnvIntensity, log2, exp, log, select, frontFacing, dot, length, mix } from 'three/tsl';
import { RASTER } from './config.js';
import { memoryBudget } from './memory-budget.js';
import { playerUniforms } from './player-slots.js';
import { eachSample, groundHit, known, march, onScreen, pixelArea, placeholder, rayNodes, setRays, slotTexture, texel, toUv } from './screen-rays.js';

const MAX_ENCLOSED = 200;   // glass meshes compared with each other (more: all count as a way out)
const BYTES_PER_PIXEL = 28;   // of the exit buffers: position + id, normal, depth
const LAYER = 28;   // glass meshes during the pass
const EXIT_STEPS = 4, MARCH_STEPS = 24;
const UNKNOWN_SPREAD = 0.7;   // after a reflection inside whose way out is not seen: the light from around that direction

// the page's (one glass shader for all players, player-slots.js)
let shared = null;
function sharedNodes() {
    const u = {
        active: uniform(0),
        size: uniform(new THREE.Vector2(1, 1)),      // of the exit buffers
        plain: uniform(0), plainColor: uniform(new THREE.Color()),   // plain background colour
    };
    playerUniforms(u);
    const noBackground = placeholder(THREE.HalfFloatType, THREE.LinearFilter);
    // the light of the environment (after a reflection inside, as in HQ) – three.js' prefiltered copy, shared with the materials
    const dark = new THREE.DataTexture(new Uint16Array(32), 4, 2, THREE.RGBAFormat, THREE.HalfFloatType);
    dark.mapping = THREE.EquirectangularReflectionMapping; dark.needsUpdate = true;
    return {
        ...rayNodes(), ...u, exit: slotTexture(placeholder(THREE.FloatType)), normal: slotTexture(placeholder(THREE.HalfFloatType, THREE.LinearFilter)),
        background: slotTexture(noBackground), environment: slotTexture(dark, pmremTexture(dark, null, null)), noBackground, noEnvironment: dark,
    };
}

// one id per drawn object (instances apart): exact in 32-bit floats
const objectId = uniform(0).onObjectUpdate(({ object }) => (object.id % 2048) * 4096 + 1);
const drawnId = () => objectId.add(varying(float(instanceIndex.mod(4096))));

export class GlassRefraction {
    /** @param {THREE.WebGPURenderer} renderer @param {import('./ambient-occlusion.js').RasterAO} ao  its pre-pass has the opaque depth */
    constructor(renderer, ao) {
        this.renderer = renderer;
        this.ao = ao;
        this.settings = RASTER.glass;
        this.enabled = !!renderer.backend?.isWebGPUBackend;   // (false: three.js' glass with a fixed thickness)
        shared ??= sharedNodes();
        this.back = null;       // the exit buffers, made with the first glass
        this.meshes = [];       // glass meshes of the models
        this.passes = 0;        // drawn so far (tests: none without glass)
        this._size = new THREE.Vector2();
        this._clear = new THREE.Color();
        this._camera = new THREE.PerspectiveCamera();
        this.material = new THREE.NodeMaterial();
        this.material.side = THREE.BackSide;
        this.material.blending = THREE.NoBlending;
        this.material.toneMapped = false;
        this.material.fragmentNode = mrt({ output: vec4(positionWorld, drawnId()), exitNormal: vec4(normalWorldGeometry.normalize(), 1) });
    }

    /** The glass among the meshes drawn this frame (render-batcher.js `shown`) – looked at every frame: a material given
     *  to a part, a value of it, visibility … nobody has to report */
    find(shown) {
        for (const m of this.meshes) m.layers.disable(LAYER);
        this.meshes.length = 0;
        for (const m of shown) if (isGlass(m.material)) this.meshes.push(m);
        // glass enclosed by other glass (bubbles) is no way out: its back faces would hide the outer one's
        const boxes = this.meshes.length > 1 && this.meshes.length <= MAX_ENCLOSED ? this.meshes.map(worldBox) : null;
        this.meshes.forEach((m, i) => { if (!boxes?.some((b, k) => k !== i && encloses(b, boxes[i]))) m.layers.enable(LAYER); });
        return this.meshes.length > 0;
    }

    /**
     * The exit buffers for `camera`, called from inside the main render; then the glass materials use them.
     * @param {{ scene: THREE.Scene, camera: THREE.Camera, clip: THREE.Object3D, sceneSize: number, ground: ?number }} o
     *   clip: the ClippingGroup of the models, ground: height of the ground plane shown (null: none)
     */
    prepare({ scene, camera, clip, sceneSize, ground, groundLit }) {
        const { renderer } = this, current = renderer.getRenderTarget();
        if (current) this._size.set(current.width, current.height); else renderer.getDrawingBufferSize(this._size);
        const scale = Math.min(1, Math.sqrt(Math.min(this.settings.maxPixels, memoryBudget() * this.settings.memoryShare / BYTES_PER_PIXEL) / Math.max(this._size.x * this._size.y, 1)));
        const w = Math.max(1, Math.round(this._size.x * scale)), h = Math.max(1, Math.round(this._size.y * scale));
        if (!this.back) {
            this.back = new THREE.RenderTarget(w, h, { count: 2, type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
            this.back.textures[0].name = 'output';
            this.back.textures[1].name = 'exitNormal';
            this.back.textures[1].type = THREE.HalfFloatType;
            this.back.textures[1].minFilter = this.back.textures[1].magFilter = THREE.LinearFilter;
        } else if (this.back.width !== w || this.back.height !== h) this.back.setSize(w, h);
        const prev = {
            face: renderer.getActiveCubeFace(), mip: renderer.getActiveMipmapLevel(), autoClear: renderer.autoClear, alpha: renderer.getClearAlpha(), mrt: renderer.getMRT(),
            toneMapping: renderer.toneMapping, background: scene.background, backgroundNode: scene.backgroundNode, override: scene.overrideMaterial, mask: camera.layers.mask, clip: clip.layers.mask,
        };
        renderer.getClearColor(this._clear);
        try {
            scene.background = scene.backgroundNode = null;
            scene.overrideMaterial = this.material;
            camera.layers.set(LAYER);
            clip.layers.enable(LAYER);   // (its planes only apply on the camera's layers)
            renderer.setMRT(null);
            renderer.toneMapping = THREE.NoToneMapping;
            renderer.autoClear = true;
            renderer.setClearColor(0x000000, 0);
            renderer.setRenderTarget(this.back);
            renderer.render(scene, camera);
            this.passes++;
        } finally {
            Object.assign(scene, { background: prev.background, backgroundNode: prev.backgroundNode, overrideMaterial: prev.override });
            camera.layers.mask = prev.mask;
            clip.layers.mask = prev.clip;
            renderer.setMRT(prev.mrt);
            renderer.toneMapping = prev.toneMapping;
            renderer.autoClear = prev.autoClear;
            renderer.setClearColor(this._clear, prev.alpha);
            renderer.setRenderTarget(current, prev.face, prev.mip);
        }
        const s = shared, bg = scene.background;
        setRays(this.ao, camera, { sceneSize, ground, groundLit });
        s.size.value.set(w, h);
        s.exit.value = this.back.textures[0];
        s.normal.value = this.back.textures[1];
        s.plain.value = bg?.isTexture ? 0 : 1;
        if (bg?.isColor) s.plainColor.value.copy(bg); else s.plainColor.value.setRGB(0, 0, 0);
        s.background.value = bg?.isTexture ? bg : s.noBackground;
        s.environment.value = scene.environment ?? s.noEnvironment;
        s.active.value = 1;
    }

    /** After the main render: the simple glass again */
    finish() { if (shared) shared.active.value = 0; }

    dispose() {
        for (const m of this.meshes) m.layers.disable(LAYER);
        this.meshes = [];
        this.back?.dispose();
        this.back = null;
        this.material.dispose();
    }
}

const _box = new THREE.Box3();
// (batches: null – their copies move without the box noticing)
const worldBox = m => {
    if (m.isInstancedMesh) return null;
    if (!m.geometry.boundingBox) m.geometry.computeBoundingBox();
    return new THREE.Box3().copy(m.geometry.boundingBox).applyMatrix4(m.matrixWorld);
};
const encloses = (outer, inner) => !!outer && !!inner && outer.containsBox(inner) && !_box.copy(inner).containsBox(outer);

const isGlass = material => !Array.isArray(material) && material?.isMeshPhysicalNodeMaterial && material.transmission > 0 && material.thickness > 0;

// --- in the material ---
// where a ray from `from` (inside the glass) in direction `dir` leaves object `id`: xyz = point, w = 1 found
const leave = (from, dir, id, start) => {
    const s = shared, viewProjection = cameraProjectionMatrix.mul(cameraViewMatrix);
    const t = float(start).toVar(), found = float(0).toVar(), normal = vec3(0, 1, 0).toVar(), error = float(1e9).toVar();
    Loop({ start: int(0), end: int(EXIT_STEPS), name: 'exitStep' }, () => {
        // (beyond the edge of the picture: the back face at the edge – rejected there, glass cut by the edge changed its
        // look along a hard line; likewise an end behind another glass keeps the plane found before)
        const p = texel(toUv(viewProjection.mul(vec4(from.add(dir.mul(t)), 1))), s.size).toVar();
        const at = textureLoad(s.exit, p).toVar();
        If(at.w.sub(id).abs().greaterThan(0.5), () => { error.assign(select(found.greaterThan(0.5), float(0), error)); Break(); });
        // (between the texels a round back goes on smoothly – one direction per texel showed as a comb; not across an edge)
        const uv = toUv(viewProjection.mul(vec4(from.add(dir.mul(t)), 1))), own = textureLoad(s.normal, p).xyz.normalize().toVar();
        const smooth = s.normal.sample(uv).level(0).xyz.toVar(), n = own.toVar();
        If(dot(smooth, own).greaterThan(length(smooth).mul(0.9)), () => { n.assign(smooth.normalize()); });
        const facing = dot(dir, n);
        If(facing.lessThan(0.02), () => { error.assign(select(found.greaterThan(0.5), float(0), error)); Break(); });
        // the back face's plane there; its distance along the ray
        const next = dot(at.xyz.sub(from), n).div(facing).toVar();
        If(next.lessThanEqual(0), () => { Break(); });
        error.assign(next.sub(t).abs());
        t.assign(next);
        normal.assign(n);
        found.assign(1);
    });
    return { t, normal, found: found.greaterThan(0.5).and(error.lessThan(t.mul(0.25))) };
};

// the environment's light from a direction (the shared node; its direction comes through the context, as three.js' own does)
const pmremLookup = (dir, level) => shared.environment.context({ getUV: () => dir, getTextureLevel: () => level }).mul(materialEnvIntensity);

// colour of the opaque picture at uv, blurred by the roughness (as three.js getTransmissionSample)
const picture = (uv, lod) => {
    const at = uv.clamp(vec2(0.001), vec2(0.999));
    // (clear glass: unfiltered – the bicubic lookup softens even the sharpest level)
    return mix(viewportOpaqueMipTexture(at, float(0)).rgb, textureBicubicLevel(viewportOpaqueMipTexture(at), lod).rgb, lod.clamp(0, 1));
};

// what a ray outside the glass meets; `reflected` (inside the glass): beyond everything the environment's light instead of
// the background, as in HQ – `spread` 0…1: from how wide a cone
const outside = (from, dir, lod, reflected, spread) => {
    const s = shared, viewProjection = cameraProjectionMatrix.mul(cameraViewMatrix);
    const seen = p => toUv(viewProjection.mul(vec4(p, 1)));
    const color = vec3(0).toVar(), done = float(0).toVar();
    const point = float(-1).toVar(), ground = groundHit(from, dir).toVar();
    point.assign(march(from, dir, s.sceneSize.mul(2).min(ground.max(0)), MARCH_STEPS));
    If(point.lessThan(0).and(ground.greaterThan(0)).and(ground.lessThan(s.sceneSize.mul(20))), () => { point.assign(ground); });
    If(point.greaterThan(0), () => {
        const uv = seen(from.add(dir.mul(point))).toVar();
        If(onScreen(uv), () => { color.assign(picture(uv, lod)); done.assign(1); });
    });
    // past what an older depth snapshot shows (or without one): unknown, not empty – the picture of now about
    // there (its background put a hole into the glass until the next snapshot)
    If(done.lessThan(0.5).and(s.stale.greaterThan(0.5).or(s.depth.lessThan(0.5))).and(reflected.not()), () => {
        const p = from.add(dir.mul(s.sceneSize.mul(0.5))), uv = seen(p).toVar();
        If(known(p).not().and(onScreen(uv)), () => { color.assign(picture(uv, lod)); done.assign(1); });
    });
    // the background in that direction
    If(done.lessThan(0.5), () => {
        const d = backgroundRotation.mul(vec4(dir, 0)).xyz.normalize();
        If(reflected, () => { color.assign(pmremLookup(dir, spread)); }).Else(() => { color.assign(select(s.plain.greaterThan(0.5), vec3(s.plainColor), s.background.sample(equirectUV(d)).level(roughness.mul(5)).rgb.mul(backgroundIntensity))); });
    });
    return color;
};

// Schlick with the exact curve is not needed here: share reflected at the exit (glass → air)
const exitFresnel = (cosInside, n) => {
    const sin2 = n.mul(n).mul(float(1).sub(cosInside.mul(cosInside))), cosOut = float(1).sub(sin2).max(0).sqrt();
    const rs = n.mul(cosInside).sub(cosOut).div(n.mul(cosInside).add(cosOut)), rp = cosInside.sub(n.mul(cosOut)).div(cosInside.add(n.mul(cosOut)));
    return rs.mul(rs).add(rp.mul(rp)).mul(0.5).clamp(0, 1);
};

/**
 * The light through the glass (backdrop of three.js' lighting: rgb, a) – `simple` = three.js' own, taken where the exit is
 * not found or the pass is off
 */
export const glassBackdrop = simple => Fn(() => {
    const s = shared ??= sharedNodes(), result = vec4(simple).toVar(), plain = vec4(simple).toVar(), area = pixelArea();
    If(s.active.greaterThan(0.5).and(thickness.greaterThan(0)).and(frontFacing), () => { result.assign(eachSample(area, (position, n) => through(position, n, plain))); });
    return result;
})();

// one ray: refracted at `position`, on to the exit, out to what it meets there
const through = (position, n, simple) => {
    const s = shared, result = simple.toVar();
    const v = cameraPosition.sub(position).normalize(), id = drawnId();
    const inside = refract(v.negate(), n, float(1).div(ior)).normalize().toVar();
    const first = textureLoad(s.exit, texel(toUv(cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(position, 1))), s.size)).toVar();
    const start = select(first.w.sub(id).abs().lessThan(0.5), length(first.xyz.sub(position)), thickness);
    const a = leave(position, inside, id, start);
    If(a.found, () => {
        const path = a.t.toVar(), at = position.add(inside.mul(a.t)).toVar(), out = refract(inside, a.normal.negate(), ior).toVar();
        const share = float(1).toVar(), reflected = bool(false).toVar(), known = float(1).toVar(), spread = roughness.toVar(), rough = roughness.smoothstep(0.1, 0.35).toVar();
        If(dot(out, out).lessThan(0.5), () => {
            // total reflection: on inside the glass; no further exit seen from here – towards the surroundings
            const on = reflect(inside, a.normal.negate()).normalize().toVar();
            const b = leave(at, on, id, path);
            out.assign(on);
            spread.assign(roughness.max(UNKNOWN_SPREAD));
            known.assign(0.5);
            reflected.assign(true);
            If(b.found, () => {
                path.addAssign(b.t);
                at.addAssign(on.mul(b.t));
                known.assign(1);
                // (frosted glass scatters at every surface: after a reflection inside only a mean is left)
                spread.assign(mix(roughness, UNKNOWN_SPREAD, rough));
                const out2 = refract(on, b.normal.negate(), ior).toVar();
                If(dot(out2, out2).greaterThan(0.5), () => { out.assign(out2); });
            });
        }).Else(() => { share.assign(float(1).sub(exitFresnel(dot(inside, a.normal).clamp(0, 1), ior))); });
        const blur = log2(cameraViewport.z).mul(roughness.mul(ior.mul(2).sub(2).clamp(0, 1)));
        const dirOut = out.normalize().toVar(), light = outside(at, dirOut, blur, reflected, spread).toVar();
        If(reflected.and(rough.greaterThan(0)), () => { light.assign(mix(light, pmremLookup(dirOut, spread), rough)); });
        const tint = select(attenuationDistance.greaterThan(0), exp(log(attenuationColor.max(vec3(1e-6))).div(attenuationDistance.max(1e-9)).mul(path)), vec3(1));
        const F = EnvironmentBRDF({ dotNV: dot(n, v).clamp(), specularColor, specularF90, roughness });
        result.assign(vec4(light.mul(diffuseColor.rgb).mul(tint).mul(vec3(1).sub(F)).mul(share), 1));
        // (way out not seen: half of it the simple glass – the light alone made rims and feet white)
        result.assign(mix(simple, result, known));
    });
    return result;
};
