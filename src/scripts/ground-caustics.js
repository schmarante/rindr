// Shadows and light spots of glass on the ground plane (raster view, Default): the shadow maps know glass only as a solid
// part – here the light of the directional lamps goes through it, coloured and bundled, as HQ shows it with the glass shadow
// mode "caustics". Photons go through the glass' triangles to the ground (ground-caustics-kernel.js) into a map: the light
// arriving relative to the unshadowed ground. The picture is multiplied by it, and the ground leaves out the shadow map's
// shadow where glass is in the way (`cover`; dividing by that shadow instead left a bright line along its outline).
// The map stays until the light, the glass, its material or the ground changes; without glass or without the ground nothing
// is made.
import * as THREE from 'three/webgpu';
import { positionWorld, select, texture, uniform, vec2, vec4 } from 'three/tsl';
import { getLights } from 'three-gpu-pathtracer/src/core/utils/sceneUpdateUtils.js';
import { RASTER } from './config.js';
import { localBox } from './model-instances.js';
import { SHADOW_CATCHER } from './shadow-catcher.js';

const REACH = 2;            // the map around a lamp's spot, in radii of the glass
const _box = new THREE.Box3(), _part = new THREE.Box3(), _rect = new THREE.Box2(), _sphere = new THREE.Sphere(), _a = new THREE.Vector3(), _p = new THREE.Vector2();

const isGlass = m => !Array.isArray(m) && m?.transmission > 0.5 && m.roughness < 0.3 && m.visible !== false;

export class GroundCaustics {
    constructor(renderer) {
        this.renderer = renderer;
        this.settings = RASTER.caustics;
        this.enabled = !!renderer.backend?.isWebGPUBackend;
        this.cost = 0;              // ms the last map took on the graphics card
        this.runs = 0;              // maps made so far (tests: none without glass, none while nothing changes)
        this.onReady = null;        // the kernel arrived: draw again
        this.kernel = null;
        this.visible = false;
        this._next = 0;             // not again before (performance.now)
        this._timer = null;
        this._set = '';             // the glass the kernel was built for
        this._state = '';           // … and all the map depends on
        this._rect = uniform(new THREE.Vector4(0, 0, 1, 1));
        this._none = new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
        this._none.minFilter = this._none.magFilter = THREE.LinearFilter;
        this._none.needsUpdate = true;
        this._map = texture(this._none);
        this._shown = uniform(0);
        // picture × light
        this.material = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
            blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.DstColorFactor, blendDst: THREE.ZeroFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor });
        this.material.toneMapped = false;
        const uv = vec2(positionWorld.x.sub(this._rect.x).div(this._rect.z), positionWorld.z.sub(this._rect.y).div(this._rect.w));
        this.material.fragmentNode = vec4(this._map.sample(uv).rgb, 1);
        /** 1 where glass is between a lamp and the ground, else 0 (for the ground's material) */
        this.cover = select(uv.x.min(uv.y).greaterThan(0).and(uv.x.max(uv.y).lessThan(1)), this._map.sample(uv).level(0).a, 0).mul(this._shown);
        this.plane = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), this.material);
        this.plane.frustumCulled = false;
        this.overlay = new THREE.Scene();
        this.overlay.add(this.plane);
    }

    /** Before the frame. groundY: null without a ground shown */
    update({ scene, roots, groundY }) {
        this.visible = false;
        this._shown.value = 0;
        if (!this.enabled || groundY == null) return;
        const meshes = [];
        let triangles = 0;
        for (const root of roots) root?.traverseVisible(o => {
            if (!o.isMesh || o.userData.stray || !isGlass(o.material) || !o.geometry?.attributes?.position) return;
            meshes.push(o);
            triangles += (o.geometry.index?.count ?? o.geometry.attributes.position.count) / 3;
        });
        if (!meshes.length || triangles > this.settings.maxTriangles) return;
        const set = meshes.map(m => `${m.uuid}/${m.geometry.uuid}/${m.geometry.attributes.position.version}`).join();
        if (set !== this._set) { this._build(meshes, set); return; }
        if (!this.kernel) return;
        const lamps = this._lamps(scene);
        if (!lamps.length) return;
        const state = [groundY, ...lamps.flatMap(l => [...l.light.toArray(), l.share.toFixed(4)]),   // (the finer studio light changes the share by a millionth)
            ...meshes.flatMap(m => [...m.matrixWorld.elements, m.material.ior, m.material.attenuationDistance, m.material.attenuationColor?.getHex(), m.material.color.getHex()])].join();
        // (something moving: as often as the graphics card manages beside the picture)
        const now = performance.now();
        if (state !== this._state) {
            if (now >= this._next) {
                this._state = state;
                this._trace(meshes, lamps, groundY);
            } else this._timer ??= setTimeout(() => { this._timer = null; this.onReady?.(); }, Math.min(this._next - now, 100));
        }
        this._shown.value = 1;
        this.visible = true;
    }

    /** The directional lamps: direction of the light, share of all the light that reaches the ground (shadow-catcher.js, in the
     *  path tracer's order). Light along the ground is left out: its spots are far away and endlessly long */
    _lamps(scene) {
        const { lights, lights2, params } = SHADOW_CATCHER, lamps = [];
        getLights(scene).slice(0, 8).forEach((l, i) => {
            const share = (i < 4 ? lights : lights2).value.getComponent(i % 4) * params.value.z;
            if (!l.isDirectionalLight || !l.castShadow || !(share > 0)) return;
            const light = new THREE.Vector3().setFromMatrixPosition(l.target.matrixWorld).sub(_a.setFromMatrixPosition(l.matrixWorld)).normalize();
            if (light.y < -0.1) lamps.push({ light, share });
        });
        return lamps;
    }

    async _build(meshes, set) {
        this._set = set;
        this._state = '';
        this.kernel?.dispose();
        this.kernel = null;
        this._map.value = this._none;
        const { buildGroundCaustics } = await import('./ground-caustics-kernel.js');
        if (this._set !== set) return;
        const kernel = await buildGroundCaustics(meshes, m => {
            const { ior, attenuationColor: c, attenuationDistance: d, color } = m.material;
            return { ior: Math.max(ior, 1.001), density: [c.r, c.g, c.b].map(x => (d > 0 && Number.isFinite(d) ? Math.log(Math.max(x, 1e-6)) / d : 0)), color: [color.r, color.g, color.b] };
        }, { size: this.settings.size, side: this.settings.photons });
        if (this._set !== set) { kernel.dispose(); return; }
        this.kernel = kernel;
        this.onReady?.();
    }

    _trace(meshes, lamps, groundY) {
        const k = this.kernel, u = k.uniforms, box = _box.makeEmpty(), ground = _rect.makeEmpty(), { size, photons } = this.settings;
        for (const m of meshes) box.union(_part.copy(localBox(m)).applyMatrix4(m.matrixWorld));
        const { center, radius } = box.getBoundingSphere(_sphere), half = radius * REACH;
        u.center.value.copy(center);
        u.radius.value = radius;
        u.ground.value = groundY;
        for (const l of lamps) {
            l.across = new THREE.Vector3(Math.abs(l.light.y) > 0.99 ? 1 : 0, Math.abs(l.light.y) > 0.99 ? 0 : 1, 0).cross(l.light).normalize();
            l.up = new THREE.Vector3().crossVectors(l.light, l.across);
            // where the light through the middle arrives
            const t = Math.max((groundY - center.y) / l.light.y, 0), x = center.x + l.light.x * t, z = center.z + l.light.z * t;
            ground.expandByPoint(_p.set(x - half, z - half)).expandByPoint(_p.set(x + half, z + half));
        }
        const w = ground.max.x - ground.min.x, d = ground.max.y - ground.min.y;
        for (const l of lamps) l.gain = (2 * radius / photons) ** 2 / (w * d / size ** 2 * -l.light.y);
        this._rect.value.copy(u.rect.value.set(ground.min.x, ground.min.y, w, d));
        this.plane.position.set(ground.min.x + w / 2, groundY, ground.min.y + d / 2);
        this.plane.scale.set(w, 1, d);
        this.plane.updateMatrixWorld();
        k.refresh();
        k.run(this.renderer, lamps);
        const t0 = performance.now();
        this._next = Infinity;
        const done = () => { this.cost = performance.now() - t0; this._next = t0 + this.cost * 4; };
        this.renderer.backend.device.queue.onSubmittedWorkDone().then(done, done);
        this._map.value = k.map;
        this.runs++;
    }

    /** Over the raster picture (with its depth) */
    render(renderer, camera) {
        const autoClear = renderer.autoClear;
        renderer.autoClear = false;
        renderer.render(this.overlay, camera);
        renderer.autoClear = autoClear;
    }

    dispose() {
        clearTimeout(this._timer);
        this.onReady = null;
        this.enabled = false;
        this._set = '';
        this.kernel?.dispose();
        this.kernel = null;
        this._none.dispose();
        this.material.dispose();
        this.plane.geometry.dispose();
    }
}
