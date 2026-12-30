// Rays through the picture (raster): where a ray in the scene meets an opaque model, looked up in the depth of the
// ambient occlusion's pre-pass (ambient-occlusion.js `geo`: view normal + depth, opaque models only). Shared by the glass
// (what is behind it, glass-refraction.js) and the reflections in metal (screen-reflections.js).
//
// The depth is a snapshot: marched in the camera it was taken with, so it may be older than the view (large models renew
// it only now and then). It knows nothing outside its own picture – whoever asks decides what to show there (`known`).
import * as THREE from 'three/webgpu';
import { If, Loop, Break, uniform, texture, textureLoad, ivec2, vec2, vec3, vec4, float, int, select, dot, dFdx, dFdy, positionWorld, normalWorld } from 'three/tsl';
import { RASTER } from './config.js';
import { playerSlot, playerUniforms } from './player-slots.js';

const REFINE_STEPS = 7;
const SAMPLES = Math.max(1, +(new URLSearchParams(globalThis.location?.search ?? '').get('rays') ?? RASTER.raySamples) || 1);

// the page's (one shader for all players, player-slots.js)
let shared = null;
export function rayNodes() {
    if (shared) return shared;
    const u = {
        depth: uniform(0), stale: uniform(0),        // depth: 0 = no snapshot; stale: taken from another camera position than this frame's
        depthSize: uniform(new THREE.Vector2(1, 1)), depthScale: uniform(1),
        view: uniform(new THREE.Matrix4()), projection: uniform(new THREE.Matrix4()),
        sceneSize: uniform(1000),                    // how far rays are followed
        ground: uniform(0), groundY: uniform(0),     // ground plane shown (2: under a visible HDRI)
        samples: uniform(SAMPLES),                         // rays per pixel (`eachSample`)
    };
    playerUniforms(u);
    const noDepth = placeholder(THREE.FloatType);
    return shared = { ...u, opaque: slotTexture(noDepth), noDepth };
}

/** A texture node whose texture is each player's own */
export function slotTexture(initial, node = texture(initial)) {
    playerSlot(() => node.value, v => { node.value = v; });
    return node;
}

/**
 * An empty texture to start a node with. One per node: three.js merges texture nodes that hold the same texture while a
 * shader is built into one binding – for good (built before the first glass frame, the glass read normals as depth).
 */
export function placeholder(type, filter = THREE.NearestFilter) {
    const t = new THREE.DataTexture(type === THREE.FloatType ? new Float32Array(4) : new Uint16Array(4), 1, 1, THREE.RGBAFormat, type);
    t.minFilter = t.magFilter = filter;
    t.needsUpdate = true;
    return t;
}

/** The depth and the scene for this frame @param {import('./ambient-occlusion.js').RasterAO} ao */
export function setRays(ao, camera, { sceneSize, ground = null, groundLit = false }) {
    const s = rayNodes();
    s.sceneSize.value = Math.max(sceneSize, 1e-6);
    s.depth.value = ao.valid ? 1 : 0;
    s.opaque.value = ao.valid ? ao.geo.texture : s.noDepth;
    if (ao.valid) {
        s.depthSize.value.copy(ao.size.value);
        s.depthScale.value = ao.depthScale.value;
        s.view.value.copy(ao.view.value);
        s.projection.value.copy(ao.projection.value);
        s.stale.value = same(ao.view.value, camera.matrixWorldInverse) && same(ao.projection.value, camera.projectionMatrix) ? 0 : 1;
    }
    s.ground.value = ground == null ? 0 : groundLit ? 2 : 1;
    s.groundY.value = ground ?? 0;
}

const same = (a, b) => a.elements.every((x, i) => Math.abs(x - b.elements[i]) <= 1e-6 * Math.max(1, Math.abs(x)));

// --- in the shader ---
export const toUv = clip => vec2(clip.x.div(clip.w).mul(0.5).add(0.5), float(0.5).sub(clip.y.div(clip.w).mul(0.5)));
export const onScreen = uv => uv.x.greaterThan(0).and(uv.x.lessThan(1)).and(uv.y.greaterThan(0)).and(uv.y.lessThan(1));
export const texel = (uv, size) => ivec2(uv.mul(size).floor().clamp(vec2(0), size.sub(1)));

/** How the surface goes on across the pixel (for `eachSample`; derivatives are not allowed inside branches) */
export const pixelArea = () => ({ px: dFdx(positionWorld).toVar(), py: dFdy(positionWorld).toVar(), nx: dFdx(normalWorld).toVar(), ny: dFdy(normalWorld).toVar() });

/**
 * Several rays per pixel, spread over its area – multisampling only smooths the outlines of objects, not what is seen in
 * them (reflections, the picture through glass had stairs). body(position, normal) → vec4; returns the mean.
 */
export function eachSample({ px, py, nx, ny }, body) {
    const s = rayNodes(), sum = vec4(0).toVar();
    Loop({ start: int(0), end: int(s.samples), name: 'raySample' }, ({ raySample }) => {
        // (R2 sequence: evenly spread for any number)
        const o = vec2(float(raySample).mul(0.7548777).add(0.5).fract(), float(raySample).mul(0.5698403).add(0.5).fract()).sub(0.5).toVar();
        sum.addAssign(body(positionWorld.add(px.mul(o.x)).add(py.mul(o.y)).toVar(), normalWorld.add(nx.mul(o.x)).add(ny.mul(o.y)).normalize().toVar()));
    });
    return sum.div(s.samples);
}

/** Distance to the ground plane along the ray (1e9: none); `lit`: only under a visible HDRI */
export function groundHit(from, dir, lit = false) {
    const s = rayNodes(), t = float(1e9).toVar();
    If(s.ground.greaterThan(lit ? 1.5 : 0.5).and(dir.y.lessThan(-1e-4)), () => { t.assign(s.groundY.sub(from.y).div(dir.y)); });
    return t;
}

/** Is the point inside the snapshot's picture? */
export function known(p) {
    const s = rayNodes(), clip = s.projection.mul(s.view).mul(vec4(p, 1)).toVar();
    return s.depth.greaterThan(0.5).and(clip.w.greaterThan(0)).and(onScreen(toUv(clip)));
}

/**
 * Distance along the ray to the first opaque surface before `end` (−1: none seen). Steps grow with the distance; where the
 * ray passes from in front of what is seen to behind it, the place is narrowed down – a surface is hit there, at an
 * object's outline the depth jumps and the ray goes on behind it. (A tolerance per step instead of that left stripes in
 * surfaces seen at a flat angle.)
 * `thickness`: parts reach back behind what is seen of them – a ray that enters there hits the side the picture does not
 * show; its colour is a guess, but nearer to the truth than looking through the part. How far: by how much the seen surface
 * faces the camera (nothing at the outline of a ball), at most half the way there and at most `thickness`. (The share of the
 * scene's size alone let rays far behind a part hit it as soon as a large floor was in the scene: a bright patch in stripes.)
 * Only if nothing is hit exactly further on (a small ball would drag its colour behind it like a cone).
 */
export function march(from, dir, end, steps, thickness = float(0)) {
    const s = rayNodes(), hit = float(-1).toVar(), guess = float(-1).toVar();
    If(s.depth.greaterThan(0.5), () => {
        const reach = float(end).toVar(), last = float(0).toVar(), front = float(1).toVar();
        // > 0: that far behind the surface seen there; `facing`: how much that surface faces the camera,
        // `entering`: < 0 if the ray comes in from its front
        const facing = float(0).toVar(), entering = float(0).toVar(), along = s.view.mul(vec4(dir, 0)).xyz.toVar();
        const behind = t => {
            const v = s.view.mul(vec4(from.add(dir.mul(t)), 1)), clip = s.projection.mul(v), uv = toUv(clip);
            const at = texel(uv, s.depthSize).toVar(), seen = textureLoad(s.opaque, at).toVar();
            facing.assign(seen.z);
            entering.assign(dot(seen.xyz, along));
            // between the texels: the depth of the surface's plane there (their steps showed as stairs in the
            // picture; little more than half a texel is worth: at the outline of a round part it ran off and hit rays passing behind)
            const eye = uv => vec3(uv.x.mul(2).sub(1).add(s.projection.element(2).x).div(s.projection.element(0).x), float(1).sub(uv.y.mul(2)).add(s.projection.element(2).y).div(s.projection.element(1).y), -1);
            const slope = dot(seen.xyz, eye(vec2(at).add(0.5).div(s.depthSize))).div(dot(seen.xyz, eye(uv)).min(-1e-4)).clamp(0.99, 1.01);
            const d = seen.w.mul(s.depthScale).mul(slope);
            return select(onScreen(uv).and(clip.w.greaterThan(0)).and(seen.w.greaterThan(0)), v.z.negate().sub(d), float(-1e9));
        };
        const inPart = (over, t) => over.greaterThan(0).and(over.lessThan(float(thickness).min(t.mul(0.5)).mul(facing)));
        Loop({ start: int(1), end: int(steps), condition: '<=', name: 'marchStep' }, ({ marchStep }) => {
            const k = float(marchStep).div(steps), t = reach.mul(k.mul(k)).toVar(), over = behind(t).toVar(), inside = inPart(over, t).toVar();
            If(over.greaterThan(0).and(front.greaterThan(0.5)), () => {
                const near = last.toVar(), far = t.toVar(), o = over.toVar(), front = entering.toVar();
                Loop({ start: int(0), end: int(REFINE_STEPS), name: 'refineStep' }, () => {
                    const m = near.add(far).mul(0.5).toVar(), at = behind(m).toVar();
                    If(at.greaterThan(0), () => { far.assign(m); o.assign(at); front.assign(entering); }).Else(() => { near.assign(m); });
                });
                If(front.lessThan(0).and(o.lessThan(far.sub(near).mul(2).add(s.sceneSize.mul(0.0005)))), () => { hit.assign(far); Break(); });
            });
            If(inside.and(guess.lessThan(0)), () => {
                const near = last.toVar(), far = t.toVar();
                Loop({ start: int(0), end: int(REFINE_STEPS), name: 'guessStep' }, () => {
                    const m = near.add(far).mul(0.5).toVar(), at = behind(m).toVar();
                    If(inPart(at, m), () => { far.assign(m); }).Else(() => { near.assign(m); });
                });
                guess.assign(far);
            });
            front.assign(select(over.greaterThan(0), float(0), float(1)));
            last.assign(t);
        });
    });
    return select(hit.greaterThan(0), hit, guess);
}
