// The surroundings of the metal for its reflections (screen-reflections.js): what is outside the picture or hidden in it
// cannot come from the picture. One cube picture from the middle of the metal in view: the parts' light, and how far away
// they are – with the distances the mirrored ray finds the part it meets from any place, not only from the middle (without
// them the reflections in a flat plate sat in the wrong place). Where the cube shows no part, the environment stays.
//
// Drawn anew only when something in the scene changes, not when the camera moves – the parts' own gloss in it is that of
// the last time. The metal itself and glass are left out (the middle usually lies inside a metal part).
import * as THREE from 'three/webgpu';
import { If, Loop, Break, cubeTexture, float, int, positionWorld, select, uniform, vec3, vec4, log2 } from 'three/tsl';
import { memoryBudget } from './memory-budget.js';
import { playerUniforms } from './player-slots.js';
import { slotTexture } from './screen-rays.js';

const SIZE = 512, MEMORY_SHARE = 0.01, BYTES = 6 * (8 * 4 / 3 + 4 + 4);   // per texel of a side: colour with mip levels, distance, depth
const STEPS = 16, REFINE_STEPS = 5;
const EVERY = 10;   // at most this share (1/n) of the time goes into new pictures while something moves

// the page's (one shader for all players, player-slots.js)
let shared = null;
function sharedNodes() {
    if (shared) return shared;
    const u = { on: uniform(0), center: uniform(new THREE.Vector3()), size: uniform(1) };
    playerUniforms(u);
    // (one empty texture per node, as in screen-rays.js)
    const none = [0, 1].map(() => new THREE.CubeRenderTarget(1, { type: THREE.HalfFloatType }).texture);
    return shared = { ...u, none, color: slotTexture(none[0], cubeTexture(none[0])), distance: slotTexture(none[1], cubeTexture(none[1])) };
}

export class ReflectionProbe {
    constructor(renderer) {
        this.renderer = renderer;
        this.dirty = true;
        this.runs = 0;          // pictures so far (tests: none without metal, none for a moved camera)
        this.cost = 0;          // ms of the last one, graphics card included
        this.onDue = null;      // (a picture was put off: draw again)
        this.targets = null;
        this._next = 0;
        this._timer = null;
        this._clear = new THREE.Color();
        this._state = '';
        const center = uniform(new THREE.Vector3());
        this._center = center;
        this.material = new THREE.NodeMaterial();
        this.material.side = THREE.DoubleSide;
        this.material.blending = THREE.NoBlending;
        this.material.fragmentNode = vec4(positionWorld.sub(center).length(), 0, 0, 1);
    }

    markDirty() { this.dirty = true; }

    _make() {
        const s = Math.min(SIZE, 2 ** Math.floor(Math.log2(Math.sqrt(memoryBudget() * MEMORY_SHARE / BYTES))));
        const color = new THREE.CubeRenderTarget(s, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
        const distance = new THREE.CubeRenderTarget(s, { type: THREE.FloatType, format: THREE.RedFormat, generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
        this.targets = { color, distance };
        this.cubes = [color, distance].map(t => new THREE.CubeCamera(1, 10, t));
    }

    /**
     * Before the frame.
     * @param {{ scene: THREE.Scene, keep: THREE.Object3D[], metals: THREE.Mesh[], materials: Iterable<THREE.Material>, sceneSize: number, state: string }} o
     *   keep: children of the scene that stay (models, lights); state: what else changes the light (parts and materials: markDirty)
     */
    update({ scene, keep, metals, materials, sceneSize, state }) {
        const s = sharedNodes();
        s.on.value = 0;
        if (!metals.length) return;
        const now = performance.now(), box = _box.makeEmpty();
        for (const m of metals) box.union(_part.setFromObject(m));
        // (a little beside the middle: symmetric models have edges exactly in its planes – a corner exactly in a camera's
        // plane is drawn wrongly by software rendering)
        const center = box.getCenter(_center).addScalar(sceneSize * 0.00037), sig = `${center.toArray().map(x => x.toPrecision(5))}|${state}`;
        if (sig !== this._state) this.dirty = true;
        if (this.dirty) {
            if (now >= this._next) {
                this.dirty = false;
                this._state = sig;
                this._draw(scene, keep, materials, center, sceneSize);
                this._next = Infinity;
                const done = () => { this.cost = performance.now() - now; this._next = now + this.cost * EVERY; };
                this.renderer.backend.device.queue.onSubmittedWorkDone().then(done, done);
            } else this._timer ??= setTimeout(() => { this._timer = null; this.onDue?.(); }, Math.min(this._next - now, 100));
        }
        if (!this.runs) return;
        s.on.value = 1;
        s.center.value.copy(this._center.value);
        s.size.value = this.targets.color.width;
        s.color.value = this.targets.color.texture;
        s.distance.value = this.targets.distance.texture;
    }

    _draw(scene, keep, materials, center, sceneSize) {
        const { renderer } = this;
        if (!this.targets) this._make();
        const prev = { background: scene.background, backgroundNode: scene.backgroundNode, override: scene.overrideMaterial, toneMapping: renderer.toneMapping, alpha: renderer.getClearAlpha(), autoClear: renderer.autoClear, mrt: renderer.getMRT() };
        const hidden = scene.children.filter(o => o.visible && !keep.includes(o)), left = [...materials].filter(m => m.visible && (m.metalness > 0.5 || m.transmission > 0));
        renderer.getClearColor(this._clear);
        try {
            for (const o of hidden) o.visible = false;
            for (const m of left) m.visible = false;
            scene.background = scene.backgroundNode = null;
            renderer.toneMapping = THREE.NoToneMapping;
            renderer.autoClear = true;
            renderer.setMRT(null);
            renderer.setClearColor(0x000000, 0);
            this._center.value.copy(center);
            this.cubes.forEach((cube, i) => {
                cube.position.copy(center);
                for (const c of cube.children) { c.near = sceneSize * 0.001; c.far = sceneSize * 10; c.updateProjectionMatrix(); }
                cube.updateMatrixWorld(true);
                scene.overrideMaterial = i ? this.material : null;
                cube.update(renderer, scene);
            });
            this.runs++;
        } finally {
            for (const o of hidden) o.visible = true;
            for (const m of left) m.visible = true;
            Object.assign(scene, { background: prev.background, backgroundNode: prev.backgroundNode, overrideMaterial: prev.override });
            renderer.toneMapping = prev.toneMapping;
            renderer.autoClear = prev.autoClear;
            renderer.setMRT(prev.mrt);
            renderer.setClearColor(this._clear, prev.alpha);
        }
    }

    dispose() {
        clearTimeout(this._timer);
        this.onDue = null;
        if (this.targets) {
            const s = sharedNodes();
            if (s.color.value === this.targets.color.texture) { s.color.value = s.none[0]; s.distance.value = s.none[1]; s.on.value = 0; }
            this.targets.color.dispose();
            this.targets.distance.dispose();
        }
        this.targets = null;
        this.runs = 0;
        this.material.dispose();
    }
}

const _box = new THREE.Box3(), _part = new THREE.Box3(), _center = new THREE.Vector3();

/** In the metal's shader: the light a mirrored ray meets in the cube, else `plain` (the environment's). width: roughness² */
export function probeRadiance(from, dir, plain, width, sceneSize) {
    const s = sharedNodes(), result = vec3(plain).toVar();
    If(s.on.greaterThan(0.5), () => {
        const o = from.sub(s.center).toVar(), end = sceneSize.mul(1.5).toVar(), hit = float(-1).toVar(), last = float(0).toVar(), front = float(1).toVar();
        // > 0: that far behind the part seen from the middle in that direction (none there: far in front)
        const behind = t => {
            const p = o.add(dir.mul(t)).toVar(), seen = s.distance.sample(p).level(0).r.toVar();
            return select(seen.greaterThan(0), p.length().sub(seen), float(-1e9));
        };
        Loop({ start: int(1), end: int(STEPS), condition: '<=', name: 'probeStep' }, ({ probeStep }) => {
            const k = float(probeStep).div(STEPS), t = end.mul(k.mul(k)).toVar(), over = behind(t).toVar();
            If(over.greaterThan(0).and(front.greaterThan(0.5)), () => {
                const near = last.toVar(), far = t.toVar();
                Loop({ start: int(0), end: int(REFINE_STEPS), name: 'probeRefine' }, () => {
                    const m = near.add(far).mul(0.5).toVar();
                    If(behind(m).greaterThan(0), () => { far.assign(m); }).Else(() => { near.assign(m); });
                });
                // (far behind at once: past a part's outline, on behind it – accepted, a ball dragged its colour along)
                If(behind(far).lessThan(far.sub(near).mul(2).add(sceneSize.mul(0.004))), () => { hit.assign(far); Break(); });
            });
            front.assign(select(over.greaterThan(0), float(0), float(1)));
            last.assign(t);
        });
        If(hit.greaterThan(0), () => {
            const lod = log2(width.mul(s.size).mul(1.3).max(1)), seen = s.color.sample(o.add(dir.mul(hit))).level(lod).toVar();
            result.assign(result.mul(seen.a.oneMinus()).add(seen.rgb));   // (premultiplied: nothing there is black with alpha 0)
        });
    });
    return result;
}
