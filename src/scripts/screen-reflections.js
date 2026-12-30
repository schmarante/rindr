// Reflections of nearby parts in polished metal, raster view (Default): three.js reflects only the environment, a chrome
// part next to a red one stays grey. Screen space: the reflected ray is followed through the picture (screen-rays.js, the
// depth of the ambient occlusion's pre-pass – no pass of its own for it); what it meets is taken from the picture of the
// frame before, so metal in metal shows up a frame later. Before the material weighs it with its Fresnel colour the
// found light REPLACES the environment's radiance in the same direction – nothing counts twice; where nothing is found
// (outside the picture, behind something) a cube picture from the middle of the metal helps out (reflection-probe.js), then
// the environment, blended over.
//
// Cost only with metal in view: a copy of the finished frame with mip levels (roughness = blur), and the
// rays in the metal's own shader. Without WebGPU: only the environment.
import * as THREE from 'three/webgpu';
import { Fn, If, uniform, texture, vec3, vec4, float, screenUV, normalWorldGeometry, cameraPosition, reflect, roughness, metalness, alphaT,
    mix, log2, textureBicubicLevel } from 'three/tsl';
import { memoryBudget } from './memory-budget.js';
import { playerUniforms } from './player-slots.js';
import { ReflectionProbe, probeRadiance } from './reflection-probe.js';
import { eachSample, groundHit, march, onScreen, pixelArea, placeholder, rayNodes, setRays, slotTexture, toUv } from './screen-rays.js';

const STEPS = 32, THICKNESS = 0.2;   // of a part behind what is seen of it, share of the scene size
const MEMORY_SHARE = 0.02;           // of the budget for the picture

// the page's (one shader for all players, player-slots.js)
let shared = null;
function sharedNodes() {
    const u = { active: uniform(0), camera: uniform(new THREE.Matrix4()), size: uniform(new THREE.Vector2(1, 1)), focal: uniform(1) };   // of the picture
    playerUniforms(u);
    const none = placeholder(THREE.HalfFloatType, THREE.LinearFilter);
    return { ...rayNodes(), ...u, picture: slotTexture(none), none };
}

export class ScreenReflections {
    /** @param {THREE.WebGPURenderer} renderer @param {import('./ambient-occlusion.js').RasterAO} ao */
    constructor(renderer, ao) {
        this.renderer = renderer;
        this.ao = ao;
        this.enabled = !!renderer.backend?.isWebGPUBackend;
        this.metals = [];       // the metal of the last frame
        this.picture = null;    // the last frame, made with the first metal
        this.valid = false;
        this.probe = new ReflectionProbe(renderer);   // parts outside the picture (viewer.js draws it before the frame)
        this.passes = 0;        // copies so far (tests: none without metal)
        this._source = texture(new THREE.Texture());
        this.material = new THREE.NodeMaterial();
        // (glints of a lamp on a rough neighbour would sparkle in the metal)
        this.material.fragmentNode = Fn(() => vec4(this._source.sample(screenUV).rgb.clamp(0, 20), 1))();
        this.material.depthTest = this.material.depthWrite = false;
        this.material.toneMapped = false;
        this.quad = new THREE.QuadMesh(this.material);
    }

    /** Metal among the meshes drawn this frame? (render-batcher.js `shown`) */
    find(shown) {
        this.metals.length = 0;
        for (const m of shown) if (isMetal(m.material)) this.metals.push(m);
        return this.metals.length > 0;
    }

    /** Before the frame is drawn, from inside its render: the metals reflect the last picture */
    prepare({ camera, sceneSize, ground, groundLit }) {
        const s = shared ??= sharedNodes();
        setRays(this.ao, camera, { sceneSize, ground, groundLit });
        s.active.value = this.valid ? 1 : 0;
        if (this.valid) s.picture.value = this.picture.texture;
    }

    /** The frame just drawn → the picture for the next (scene.onAfterRender: `target` holds it before tone mapping) */
    capture(target, camera) {
        const { renderer } = this, s = shared;
        if (!target?.texture || !s) return;
        // (full size: half of it was plainly visible in a mirror; half float with mip levels)
        const scale = Math.min(1, Math.sqrt(memoryBudget() * MEMORY_SHARE / (8 * 4 / 3) / (target.width * target.height)));
        const w = Math.max(1, Math.round(target.width * scale)), h = Math.max(1, Math.round(target.height * scale));
        if (!this.picture) this.picture = new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
        else if (this.picture.width !== w || this.picture.height !== h) this.picture.setSize(w, h);
        const prev = { target: renderer.getRenderTarget(), face: renderer.getActiveCubeFace(), mip: renderer.getActiveMipmapLevel(), mrt: renderer.getMRT(), toneMapping: renderer.toneMapping };
        this._source.value = target.texture;
        renderer.setMRT(null);
        renderer.toneMapping = THREE.NoToneMapping;
        renderer.setRenderTarget(this.picture);
        this.quad.render(renderer);
        renderer.setRenderTarget(prev.target, prev.face, prev.mip);
        renderer.toneMapping = prev.toneMapping;
        renderer.setMRT(prev.mrt);
        s.camera.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        s.size.value.set(w, h);
        s.focal.value = camera.projectionMatrix.elements[5] * h / 2;
        this.valid = true;
        this.passes++;
    }

    /** After the main render: the environment alone again (cube faces, thumbnails …) */
    finish() { if (shared) shared.active.value = 0; }

    dispose() {
        this.probe.dispose();
        this.metals = [];
        this.picture?.dispose();
        this.picture = null;
        this.valid = false;
        this.material.dispose();
        this.quad.geometry.dispose();
    }
}

const isMetal = m => !Array.isArray(m) && m?.isMeshPhysicalNodeMaterial && m.metalness > 0.5 && m.roughness < 0.6;

/** Does this material get the code? */
export const reflectsScreen = material => material.metalness > 0 || !!material.metalnessNode;

/** The environment's `radiance` in the mirror direction, where the ray meets a part: that part's light. Brushed metal
 *  (`anisotropic`) stretches a reflection across its lines: one round blur of both widths stands for it here */
export const screenRadiance = (radiance, anisotropic = false) => Fn(() => {
    const s = shared ??= sharedNodes(), plain = vec3(radiance).toVar();
    const width = (anisotropic ? alphaT.add(roughness.mul(roughness)).mul(0.5) : roughness.mul(roughness)).toVar();   // roughness²
    const strength = metalness.smoothstep(0.5, 0.9).mul(float(1).sub(width.sqrt().smoothstep(0.35, 0.6))).toVar();
    const traced = (position, n) => {
        const result = plain.toVar(), weight = float(1).toVar();
        const incoming = position.sub(cameraPosition).toVar(), distance = incoming.length().toVar();
        const dir = reflect(incoming.div(distance), n).normalize().toVar();
        // off the surface: a texel of the depth covers this much there
        const from = position.add(normalWorldGeometry.normalize().mul(distance.div(s.focal).mul(2).max(s.sceneSize.mul(0.001)))).toVar();
        const ground = groundHit(from, dir, true).toVar(), end = s.sceneSize.mul(1.5).toVar();
        const t = march(from, dir, end.min(ground.max(0)), STEPS, s.sceneSize.mul(THICKNESS)).toVar();
        If(t.greaterThan(0), () => {
            weight.mulAssign(float(1).sub(t.div(end).smoothstep(0.7, 1)));
        }).ElseIf(ground.greaterThan(0).and(ground.lessThan(s.sceneSize.mul(5))), () => { t.assign(ground); });
        const found = float(0).toVar();
        If(t.greaterThan(0), () => {
            const clip = s.camera.mul(vec4(from.add(dir.mul(t)), 1)).toVar(), uv = toUv(clip).toVar();
            If(clip.w.greaterThan(0).and(onScreen(uv)), () => {
                const edge = uv.min(uv.oneMinus());
                weight.mulAssign(edge.x.min(edge.y).smoothstep(0, 0.08));
                // the cone of a rough surface, in pixels of the picture
                const lod = log2(t.mul(width).mul(s.focal).div(clip.w).mul(5).max(1)).toVar();
                // (one ray for the whole cone: the wider it is, the more the part's outline would stand out sharply)
                weight.mulAssign(float(1).sub(lod.smoothstep(2.5, 5).mul(0.75)));
                found.assign(weight);
                result.assign(mix(s.picture.sample(uv).level(0).rgb, textureBicubicLevel(s.picture.sample(uv), lod).rgb, lod.clamp(0, 1)));
            });
        });
        // the rest from the cube picture (reflection-probe.js), where that shows no part the environment
        If(found.lessThan(0.999), () => { result.assign(mix(probeRadiance(from, dir, plain, width, s.sceneSize), result, found)); });
        return vec4(mix(plain, result, strength), 1);
    };
    const mean = vec4(plain, 1).toVar(), area = pixelArea();
    If(s.active.greaterThan(0.5).and(strength.greaterThan(0)), () => { mean.assign(eachSample(area, traced)); });
    return mean.rgb;
})();
