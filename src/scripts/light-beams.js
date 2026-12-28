// Light beams in the air (HQ, glass shadows "caustics"): light that passed glass or a mirroring metal becomes visible on
// its way – coloured fans behind a prism, the cone behind a lens. No fog in the path tracer: the caustics' photons
// (caustics-kernel.js, beam kernel) write their ways through the air as segments, drawn here as thin lines, additively
// over the picture (lens-effects.js). A line of width w adds flux · σ / (4π · w · sin θ) to a pixel (θ: between line and
// view ray) – the light single scattering in thin haze sends to the camera, whatever the width; so the lines stay one
// to two pixels wide and as sharp as the light is.
//
// - Still camera: new photons every frame, the frames averaged (`frames` in config.js) → smooth. Moving: the same
//   photons redrawn from the new view (their ways do not depend on it) – no flicker.
// - Occlusion: distance of the nearest surface per pixel (override pass), glass left out – beams show through it
//   (straight, not refracted).
// Limits: not with the fisheye; beams inside glass, seen in mirrors or refracted are missing; no light loss in the haze.
import * as THREE from 'three/webgpu';
import { Fn, Discard, storage, uniform, varying, texture, instanceIndex, vertexIndex, screenUV, uv, positionView,
    vec2, vec3, vec4, float, mix, max, abs, length, cross, normalize, select, smoothstep } from 'three/tsl';
import { fisheyeEnabled } from './fisheye.js';

const HALF_WIDTH = 1;          // pixels to each side (triangle profile)
const MIN_SIN = 0.03;          // looking along a beam: the brightness ends here
const HAZE = 20;               // haze at strength 1 (σ × the scene's radius) – for the eye, not physical: no light is lost in it

export class LightBeams {
    constructor({ frames = 96 } = {}) {
        this.frames = frames;
        this.strength = 0;       // 0 = off
        this.source = null;      // the photon kernel with its beam pass ready (viewer, every frame) – null: nothing to draw
        this.done = 0;           // frames averaged so far
        const rt = depthBuffer => new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer });
        this.depth = rt(true);
        this.depth.texture.minFilter = this.depth.texture.magFilter = THREE.NearestFilter;
        this.batch = rt(false);
        this.accum = [rt(false), rt(false)];
        this.quad = new THREE.QuadMesh();
        this.quad.name = 'LightBeams';
        this.output = texture(this.accum[0].texture);   // the picture to add (lens-effects.js)
        this.scene = new THREE.Scene();
        this.mesh = null;
        this._key = '';
        this._view = new THREE.Matrix4();
        this._proj = new THREE.Matrix4();
        this.u = {
            view: uniform(new THREE.Matrix4()),
            proj: uniform(new THREE.Matrix4()),
            near: uniform(0.1),
            halfSize: uniform(new THREE.Vector2()),   // half the target's size in pixels
            pixel: uniform(1),                        // world size of a pixel at distance 1
            scale: uniform(0),                        // flux per photon × σ / 4π
            center: uniform(new THREE.Vector3()),     // the scene's centre in view space
            radius: uniform(1),
            share: uniform(1),                        // of the new frame in the average
        };
        this.depthMaterial = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide });
        // (relative to the scene – half floats)
        this.depthMaterial.outputNode = vec4(this.u.radius.div(max(length(positionView), 1e-6)), 0, 0, 1);
        this._previous = texture(this.accum[1].texture);
        this.averageMaterial = new THREE.NodeMaterial();
        this.averageMaterial.fragmentNode = Fn(() => {
            const p = uv();
            return vec4(mix(this._previous.sample(p).rgb, texture(this.batch.texture).sample(p).rgb, this.u.share), 1);
        })();
    }

    get on() { return this.strength > 0; }

    /** factor on the picture: squared – fine steps for bright lights, enough for weak ones */
    get gain() { return this.strength ** 2; }

    /** frames still missing in the average (the player keeps drawing, an export waits) */
    get busy() { return this.on && !!this.source && !fisheyeEnabled() && this.done < this.frames; }

    // lines from the kernel's segments: 3 vec4 each – start + red, end + green, blue (all 0: unused)
    _build(source) {
        this.mesh?.geometry.dispose();
        this.mesh?.material.dispose();
        this.mesh?.dispatchEvent({ type: 'dispose' });
        this.scene.clear();
        const u = this.u, count = source.beamSegments;
        const data = storage(source.beamBuffer, 'vec4', count * 3).toReadOnly();
        const viewPosition = varying(vec3(0), 'v_beamPosition'), direction = varying(vec3(0), 'v_beamDirection');
        const color = varying(vec3(0), 'v_beamColor'), side = varying(float(0), 'v_beamSide');
        const material = new THREE.NodeMaterial();
        material.vertexNode = Fn(() => {
            const i = instanceIndex.mul(3);
            const s0 = data.element(i).toVar(), s1 = data.element(i.add(1)).toVar(), s2 = data.element(i.add(2)).toVar();
            const a = u.view.mul(vec4(s0.xyz, 1)).xyz.toVar(), b = u.view.mul(vec4(s1.xyz, 1)).xyz.toVar();
            // cut at the near plane
            const zn = u.near.negate();
            const dz = b.z.sub(a.z), safe = select(abs(dz).lessThan(1e-9), float(1e-9), dz);
            const cut = zn.sub(a.z).div(safe);
            const p = select(a.z.greaterThan(zn), mix(a, b, cut), a).toVar(), q = select(b.z.greaterThan(zn), mix(a, b, cut), b).toVar();
            const hidden = a.z.greaterThan(zn).and(b.z.greaterThan(zn)).or(s0.w.add(s1.w).add(s2.x).lessThanEqual(0));
            const cp = u.proj.mul(vec4(p, 1)).toVar(), cq = u.proj.mul(vec4(q, 1)).toVar();
            const across = cq.xy.div(cq.w).sub(cp.xy.div(cp.w)).mul(u.halfSize).toVar();
            const len = length(across);
            const along = select(len.lessThan(1e-6), vec2(1, 0), across.div(max(len, 1e-6)));
            // corners of two triangles: end (0 1 1 0 1 0), side (− − + − + +)
            const v = vertexIndex;
            const end = v.equal(1).or(v.equal(2)).or(v.equal(4)), plus = v.equal(2).or(v.greaterThanEqual(4));
            const sign = select(plus, float(1), float(-1));
            const clip = select(end, cq, cp).toVar();
            viewPosition.assign(select(end, q, p));
            direction.assign(normalize(b.sub(a).add(vec3(0, 0, 1e-12))));
            color.assign(vec3(s0.w, s1.w, s2.x));
            side.assign(sign);
            const offset = vec2(along.y.negate(), along.x).mul(sign).mul(HALF_WIDTH).div(u.halfSize).mul(clip.w);
            return select(hidden, vec4(0, 0, 2, 1), vec4(clip.xy.add(offset), clip.z, clip.w));
        })();
        material.fragmentNode = Fn(() => {
            const distance = length(viewPosition).toVar();
            // behind a surface (0: background)
            Discard(texture(this.depth.texture, screenUV).r.mul(distance).greaterThan(u.radius.mul(1.002)));
            const sin = max(length(cross(viewPosition.div(distance), direction)), MIN_SIN);
            const width = u.pixel.mul(max(viewPosition.z.negate(), 1e-6)).mul(HALF_WIDTH);
            const profile = float(1).sub(abs(side)).max(0);
            const fade = float(1).sub(smoothstep(1.2, 3, length(viewPosition.sub(u.center)).div(u.radius)));
            return vec4(color.mul(u.scale).mul(profile).mul(fade).div(width.mul(sin)), 1);
        })();
        Object.assign(material, { transparent: true, depthTest: false, depthWrite: false, blending: THREE.CustomBlending,
            blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, side: THREE.DoubleSide });
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(18), 3));
        this.mesh = new THREE.Mesh(geometry, material);
        this.mesh.count = count;
        this.mesh.frustumCulled = false;
        this.scene.add(this.mesh);
        this._built = source.beamBuffer;
    }

    /** everything between camera and beams: distances without glass and what `hide` lists */
    _drawDepth(renderer, { scene, camera, hide, ground }) {
        const off = [];
        const skip = o => { if (o?.visible) { o.visible = false; off.push(o); } };
        hide.forEach(skip);
        scene.traverseVisible(o => {
            if (!o.isMesh) return;
            const m = Array.isArray(o.material) ? o.material[0] : o.material;
            if ((m?.transmission ?? 0) > 0.5) off.push(o);
        });
        off.forEach(o => { o.visible = false; });
        const { background, backgroundNode, overrideMaterial } = scene, allow = ground?.material.allowOverride;
        scene.background = scene.backgroundNode = null;
        scene.overrideMaterial = this.depthMaterial;
        if (ground) ground.material.allowOverride = true;
        renderer.setClearColor(0x000000, 1);
        renderer.setRenderTarget(this.depth);
        renderer.render(scene, camera);
        if (ground) ground.material.allowOverride = allow;
        Object.assign(scene, { background, backgroundNode, overrideMaterial });
        off.forEach(o => { o.visible = true; });
    }

    /**
     * One frame (lens-effects.js, before its output pass).
     * @param {object} ctx { scene, camera, hide, ground } as for the light shafts
     */
    render(renderer, ctx, width, height) {
        const prev = { target: renderer.getRenderTarget(), auto: renderer.autoClear, color: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha() };
        renderer.autoClear = true;
        for (const t of [this.depth, this.batch, ...this.accum]) if (t.width !== width || t.height !== height) { t.setSize(width, height); this._key = ''; }
        const { source } = this, { camera } = ctx;
        if (!source || fisheyeEnabled()) {
            if (this._key !== 'empty') {
                this._key = 'empty';
                renderer.setClearColor(0x000000, 1);
                renderer.setRenderTarget(this.accum[0]);
                renderer.clear();
                this.output.value = this.accum[0].texture;
            }
            this.done = 0;
        } else this._draw(renderer, source, ctx, camera, width, height);
        renderer.setRenderTarget(prev.target);
        renderer.setClearColor(prev.color, prev.alpha);
        renderer.autoClear = prev.auto;
    }

    _draw(renderer, source, ctx, camera, width, height) {
        if (this._built !== source.beamBuffer) this._build(source);
        camera.updateMatrixWorld();
        const moved = !this._view.equals(camera.matrixWorldInverse) || !this._proj.equals(camera.projectionMatrix);
        const key = `${source.signature.length}:${source.beamVersion}`;
        const changed = key !== this._key;
        if (moved || changed) {
            this._view.copy(camera.matrixWorldInverse);
            this._proj.copy(camera.projectionMatrix);
            this._key = key;
            this.done = 0;
        }
        if (this.done >= this.frames) return;
        const u = this.u, { center, radius } = source.beamBounds;
        u.radius.value = radius;
        if (this.done === 0) {
            u.view.value.copy(camera.matrixWorldInverse);
            u.proj.value.copy(camera.projectionMatrix);
            u.near.value = camera.near;
            u.halfSize.value.set(width / 2, height / 2);
            u.pixel.value = 2 / (camera.projectionMatrix.elements[5] * height);
            u.center.value.copy(center).applyMatrix4(camera.matrixWorldInverse);
            this._drawDepth(renderer, ctx);
        }
        // moving: the photons of the last frame from the new view
        if (changed || !moved) source.traceBeams(renderer);
        u.scale.value = source.beamFlux * HAZE / radius / (4 * Math.PI);
        renderer.setClearColor(0x000000, 1);
        renderer.setRenderTarget(this.batch);
        renderer.render(this.scene, camera);
        const [into, from] = this.accum;
        this._previous.value = from.texture;
        u.share.value = 1 / (this.done + 1);
        renderer.setRenderTarget(into);
        this.quad.material = this.averageMaterial;
        this.quad.render(renderer);
        this.output.value = into.texture;
        this.accum.reverse();
        this.done++;
    }
}
