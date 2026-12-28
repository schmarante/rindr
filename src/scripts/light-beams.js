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
// - Fisheye: a straight way is a curve in the picture – PIECES lines of equal angle each, projected like the path tracer's
//   rays; the distances from a cube map around the camera.
// Limits: beams inside glass, seen in mirrors or refracted are missing; no light loss in the haze.
import * as THREE from 'three/webgpu';
import { Fn, Discard, storage, uniform, varying, texture, cubeTexture, instanceIndex, vertexIndex, screenUV, uv, positionView,
    vec2, vec3, vec4, float, mix, max, min, abs, length, cross, dot, normalize, select, smoothstep, sqrt, sin, cos, tan, acos, atan } from 'three/tsl';
import { fisheyeEnabled, fisheyeParams, fisheyeFaceSize, drawCubeFaces } from './fisheye.js';

const HALF_WIDTH = 1;          // pixels to each side (triangle profile)
const PIECES = 12;             // lines per way with the fisheye
const MAX_HALF = 1.5;          // … angle from the axis ÷ k where its picture ends (far outside the frame)
const MIN_SIN = 0.03;          // looking along a beam: the brightness ends here
const HAZE = 20;               // haze at strength 1 (σ × the scene's radius) – for the eye, not physical: no light is lost in it

export class LightBeams {
    constructor({ frames = 96 } = {}) {
        this.frames = frames;
        this.strength = 0;       // 0 = off
        // the photon kernel with its beam pass ready (viewer, every frame) – null: nothing to draw; undefined: another player
        // of the page has the path tracer, the beams stay as they are
        this.source = null;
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
        this.meshes = {};        // the lines: flat (perspective), fish
        this.cube = null;        // distances around the camera (fisheye)
        this._key = '';
        this._view = new THREE.Matrix4();
        this._proj = new THREE.Matrix4();
        this.u = {
            view: uniform(new THREE.Matrix4()),
            proj: uniform(new THREE.Matrix4()),
            near: uniform(0.1),
            halfSize: uniform(new THREE.Vector2()),   // half the target's size in pixels
            pixel: uniform(1),                        // world size of a pixel at distance 1 (in the picture's centre: × k)
            k: uniform(1),                            // the lens (fisheye.js): 1 = perspective
            aspect: uniform(1),
            tanLimit: uniform(1),
            rotation: uniform(new THREE.Matrix4()),   // view → world, for the cube map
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
    get busy() { return this.on && !!this.source && this.done < this.frames; }

    // lines from the kernel's segments: 3 vec4 each – start + red, end + green, blue (all 0: unused)
    _lines(source, fish) {
        const key = fish ? 'fish' : 'flat', old = this.meshes[key];
        if (old?.built === source.beamBuffer) return old.mesh;
        this._freeLines(old);
        const u = this.u, count = source.beamSegments, pieces = fish ? PIECES : 1;
        const data = storage(source.beamBuffer, 'vec4', count * 3).toReadOnly();
        const viewPosition = varying(vec3(0), 'v_beamPosition'), direction = varying(vec3(0), 'v_beamDirection');
        const color = varying(vec3(0), 'v_beamColor'), side = varying(float(0), 'v_beamSide'), run = varying(vec2(0), 'v_beamRun');
        const material = new THREE.NodeMaterial();
        material.vertexNode = Fn(() => {
            const i = instanceIndex.mul(3);
            const s0 = data.element(i).toVar(), s1 = data.element(i.add(1)).toVar(), s2 = data.element(i.add(2)).toVar();
            const a = u.view.mul(vec4(s0.xyz, 1)).xyz.toVar(), b = u.view.mul(vec4(s1.xyz, 1)).xyz.toVar();
            const empty = s0.w.add(s1.w).add(s2.x).lessThanEqual(0);
            let p, q, cp, cq, hidden;
            if (fish) {
                // the piece's ends: equal angles along the way as seen from the camera (sine rule)
                const la = max(length(a), 1e-6), lb = max(length(b), 1e-6);
                const angle = acos(dot(a, b).div(la.mul(lb)).clamp(-1, 1)).clamp(1e-3, Math.PI - 1e-3).toVar();
                const at = f => {
                    const x = la.mul(sin(angle.mul(f))), y = lb.mul(sin(angle.mul(float(1).sub(f))));
                    return mix(a, b, x.div(max(x.add(y), 1e-20)));
                };
                const n = float(vertexIndex.div(6));
                p = at(n.div(PIECES)).toVar();
                q = at(n.add(1).div(PIECES)).toVar();
                // as fisheyeProject (fisheye.js); w = the distance: the position in between comes out right
                const half = v => atan(length(v.xy), v.z.negate()).div(u.k);
                const project = v => {
                    const rho = tan(min(half(v), MAX_HALF)).div(u.tanLimit), w = length(v);
                    return vec4(v.xy.div(max(length(v.xy), 1e-9)).mul(rho).div(vec2(u.aspect, 1)).mul(w), w.mul(0.5), w);
                };
                cp = project(p).toVar();
                cq = project(q).toVar();
                hidden = empty.or(half(p).greaterThan(MAX_HALF)).or(half(q).greaterThan(MAX_HALF));
            } else {
                // cut at the near plane
                const zn = u.near.negate();
                const dz = b.z.sub(a.z), safe = select(abs(dz).lessThan(1e-9), float(1e-9), dz);
                const cut = zn.sub(a.z).div(safe);
                p = select(a.z.greaterThan(zn), mix(a, b, cut), a).toVar();
                q = select(b.z.greaterThan(zn), mix(a, b, cut), b).toVar();
                cp = u.proj.mul(vec4(p, 1)).toVar();
                cq = u.proj.mul(vec4(q, 1)).toVar();
                hidden = empty.or(a.z.greaterThan(zn).and(b.z.greaterThan(zn)));
            }
            const across = cq.xy.div(cq.w).sub(cp.xy.div(cp.w)).mul(u.halfSize).toVar();
            const len = length(across);
            const along = select(len.lessThan(1e-6), vec2(1, 0), across.div(max(len, 1e-6))).toVar();
            // corners of two triangles: end (0 1 1 0 1 0), side (− − + − + +)
            const v = vertexIndex.mod(6);
            const end = v.equal(1).or(v.equal(2)).or(v.equal(4)), plus = v.equal(2).or(v.greaterThanEqual(4));
            const sign = select(plus, float(1), float(-1));
            const clip = select(end, cq, cp).toVar();
            viewPosition.assign(select(end, q, p));
            direction.assign(normalize(b.sub(a).add(vec3(0, 0, 1e-12))));
            color.assign(vec3(s0.w, s1.w, s2.x));
            side.assign(sign);
            run.assign(along);
            const offset = vec2(along.y.negate(), along.x).mul(sign).mul(HALF_WIDTH).div(u.halfSize).mul(clip.w);
            return select(hidden, vec4(0, 0, 2, 1), vec4(clip.xy.add(offset), clip.z, clip.w));
        })();
        material.fragmentNode = Fn(() => {
            const distance = length(viewPosition).toVar(), ray = viewPosition.div(distance).toVar();
            // behind a surface (0: background)
            const surface = fish ? cubeTexture(this.cube.renderTarget.texture, u.rotation.mul(vec4(ray, 0)).xyz) : texture(this.depth.texture, screenUV);
            Discard(surface.r.mul(distance).greaterThan(u.radius.mul(1.002)));
            const slant = max(length(cross(ray, direction)), MIN_SIN);
            // the line's width in the world: the angle a pixel covers away from the picture's centre and around it (θ = angle
            // from the axis, lens r = k·tan(θ/k)), taken across the line
            const r = max(length(viewPosition.xy), 1e-9), theta = atan(r, viewPosition.z.negate()).toVar(), t = theta.div(u.k).toVar();
            const away = u.pixel.mul(u.k).mul(cos(t).pow(2)).toVar();
            const around = select(theta.lessThan(1e-3), u.pixel.mul(u.k), u.pixel.mul(sin(theta)).div(max(tan(t), 1e-6))).toVar();
            const c = dot(normalize(run), viewPosition.xy.div(r)).clamp(-1, 1).toVar();
            const across = away.mul(around).div(max(sqrt(c.mul(away).pow(2).add(float(1).sub(c.mul(c)).mul(around.pow(2)))), 1e-12));
            const width = distance.mul(across).mul(HALF_WIDTH);
            const profile = float(1).sub(abs(side)).max(0);
            const fade = float(1).sub(smoothstep(1.2, 3, length(viewPosition.sub(u.center)).div(u.radius)));
            return vec4(color.mul(u.scale).mul(profile).mul(fade).div(max(width.mul(slant), 1e-12)), 1);
        })();
        Object.assign(material, { transparent: true, depthTest: false, depthWrite: false, blending: THREE.CustomBlending,
            blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, side: THREE.DoubleSide });
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(18 * pieces), 3));
        const mesh = new THREE.Mesh(geometry, material);
        mesh.count = count;
        mesh.frustumCulled = false;
        this.meshes[key] = { mesh, built: source.beamBuffer };
        return mesh;
    }

    _freeLines(lines) {
        if (!lines) return;
        lines.mesh.geometry.dispose();
        lines.mesh.material.dispose();
        lines.mesh.dispatchEvent({ type: 'dispose' });
    }

    /** everything between camera and beams: distances without glass and what `hide` lists */
    _drawDepth(renderer, { scene, camera, hide, ground }, fish, height) {
        const off = [], lights = [];
        const skip = o => { if (o?.visible) { o.visible = false; off.push(o); } };
        hide.forEach(skip);
        scene.traverseVisible(o => {
            if (o.isLight) lights.push(o);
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
        if (fish) {
            this._sizeCube(fisheyeFaceSize(height));
            drawCubeFaces(renderer, camera, this.cube, face => renderer.render(scene, face), lights);
        } else {
            renderer.setRenderTarget(this.depth);
            renderer.render(scene, camera);
        }
        if (ground) ground.material.allowOverride = allow;
        Object.assign(scene, { background, backgroundNode, overrideMaterial });
        off.forEach(o => { o.visible = true; });
    }

    // (a new target per size: setSize() does not resize a cube target's GPU texture – its lines are built again with it)
    _sizeCube(size) {
        if (this.cube?.renderTarget.width === size) return;
        this.cube?.renderTarget.dispose();
        const target = new THREE.CubeRenderTarget(size, { type: THREE.HalfFloatType, depthBuffer: true, generateMipmaps: false,
            minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
        this.cube = new THREE.CubeCamera(0.1, 1000, target);
        this._freeLines(this.meshes.fish);
        delete this.meshes.fish;
    }

    /** the averaged beams for a layered file: (y0, rows) → linear RGBA at width × height, as the output pass adds them */
    async reader(renderer, width, height) {
        const { readTexture } = await import('./light-mix.js');
        const target = this.accum[1], w = target.width, h = target.height, gain = this.gain;   // (swapped after the last frame)
        const data = await readTexture(renderer, renderer.backend.get(target.texture).texture, 'rgba16float', w, 0, h);
        return (y0, rows) => {
            const out = new Float32Array(width * rows * 4);
            for (let y = 0; y < rows; y++) {
                const v = Math.min(Math.max((y0 + y + 0.5) * h / height - 0.5, 0), h - 1), j = Math.floor(v), fy = v - j, below = Math.min(j + 1, h - 1);
                for (let x = 0; x < width; x++) {
                    const u = Math.min(Math.max((x + 0.5) * w / width - 0.5, 0), w - 1), i = Math.floor(u), fx = u - i, right = Math.min(i + 1, w - 1);
                    const o = (y * width + x) * 4;
                    for (let c = 0; c < 3; c++) {
                        const top = data[(j * w + i) * 4 + c] * (1 - fx) + data[(j * w + right) * 4 + c] * fx;
                        const bottom = data[(below * w + i) * 4 + c] * (1 - fx) + data[(below * w + right) * 4 + c] * fx;
                        out[o + c] = (top * (1 - fy) + bottom * fy) * gain;
                    }
                    out[o + 3] = 1;
                }
            }
            return out;
        };
    }

    /**
     * One frame (lens-effects.js, before its output pass).
     * @param {object} ctx { scene, camera, hide, ground } as for the light shafts
     */
    render(renderer, ctx, width, height) {
        if (this.source === undefined) return;
        const prev = { target: renderer.getRenderTarget(), auto: renderer.autoClear, color: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha() };
        renderer.autoClear = true;
        for (const t of [this.depth, this.batch, ...this.accum]) if (t.width !== width || t.height !== height) { t.setSize(width, height); this._key = ''; }
        const { source } = this, { camera } = ctx;
        if (!source) {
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
        camera.updateMatrixWorld();
        const fish = fisheyeEnabled(), lens = fisheyeParams();
        const moved = !this._view.equals(camera.matrixWorldInverse) || !this._proj.equals(camera.projectionMatrix);
        const u = this.u, { center, radius } = source.beamBounds;
        const key = `${source.signature.length}:${source.beamVersion}`;
        const changed = key !== this._key, zoomed = u.k.value !== lens.k || (fish && u.aspect.value !== lens.aspect);
        if (moved || changed || zoomed) {
            this._view.copy(camera.matrixWorldInverse);
            this._proj.copy(camera.projectionMatrix);
            this._key = key;
            this.done = 0;
        }
        if (this.done >= this.frames) return;
        u.radius.value = radius;
        if (this.done === 0) {
            u.view.value.copy(camera.matrixWorldInverse);
            u.proj.value.copy(camera.projectionMatrix);
            u.near.value = camera.near;
            u.halfSize.value.set(width / 2, height / 2);
            u.k.value = lens.k;
            u.aspect.value = lens.aspect;
            u.tanLimit.value = lens.tanLimit;
            u.pixel.value = 2 / height * (fish ? lens.tanLimit : 1 / camera.projectionMatrix.elements[5]);
            u.rotation.value.extractRotation(camera.matrixWorld);
            u.center.value.copy(center).applyMatrix4(camera.matrixWorldInverse);
            this._drawDepth(renderer, ctx, fish, height);
        }
        // moving: the photons of the last frame from the new view
        if (changed || !(moved || zoomed)) source.traceBeams(renderer);
        u.scale.value = source.beamFlux * HAZE / radius / (4 * Math.PI);
        const lines = this._lines(source, fish);
        if (this.scene.children[0] !== lines) { this.scene.clear(); this.scene.add(lines); }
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
