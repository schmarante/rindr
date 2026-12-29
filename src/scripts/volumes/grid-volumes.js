// Grid volumes: participating media from voxel grids – smoke, clouds, fire (pbrt "nanovdb" / "uniformgrid" media; the
// OpenVDB family). Built for the path tracer's shared volume walk (volume-pt.js, volume-walk.patch.wgsl) like the cloud
// material's volumes:
//  - data: per volume a dense 8-bit grid (density / its maximum, temperature / its maximum for fire) in one 3D texture
//    atlas (volumes stacked along z, RG), and per block of 8³ samples the largest density (majorant atlas, R) – the walk
//    jumps empty blocks and samples dense ones with their own bound instead of the whole volume's
//  - proxy: a unit box per volume (matrix: unit box → model space, mm), placed under its model root every frame; the
//    path tracer sees it as a volume box (stand-in ptVolume 3) and tracks the medium inside from GRID_MEDIA
//  - medium: grey extinction (σt at the grid's maximum, per world unit), RGB single-scattering albedo, Henyey-Greenstein
//    g, emission from temperature (pbrt: σa · Lescale · blackbody, table over the stored temperature – GRID_EMISSION)
//  - raster: ray march through the box (density, emission, an ambient and one key light with a short shadow march) –
//    a preview; HQ is the real thing
import * as THREE from 'three/webgpu';
import { Fn, uniform, texture, texture3D, vec2, vec3, vec4, float, If, Loop, Break, max, min, exp, clamp, dot, normalize, mix, floor, fract,
    positionWorld, cameraPosition, modelWorldMatrixInverse, screenCoordinate } from 'three/tsl';
import { MeshBVH } from 'three-mesh-bvh';
import { DataUtils } from 'three/webgpu';
import { hideInOverridePasses } from '../materials/override-hide.js';
import { memoryBudget } from '../memory-budget.js';
import { onPlayerSwitch } from '../player-slots.js';

export const GRID_SLOTS = 2;                 // grid volumes at the same time
export const GRID_BLOCK = 8;                 // samples per majorant block (vdb-import.js BLOCK)
export const GRID_EMISSION_STEPS = 32;       // entries of the emission table over the stored temperature
const RASTER_STEPS = 96, RASTER_LIGHT_STEPS = 4;

/** samples a grid volume may have on this device (vdb-import.js reduces finer grids): 4 % of the memory budget at 2
 *  bytes per sample, 8–64 million */
export const gridVoxelBudget = () => Math.min(Math.max(memoryBudget() * 0.04 / 2, 8e6), 64e6);

function texture3DOf(data, w, h, d, format) {
    const t = new THREE.Data3DTexture(data, w, h, d);
    t.format = format;
    t.type = THREE.UnsignedByteType;
    t.minFilter = t.magFilter = format === THREE.RedFormat ? THREE.NearestFilter : THREE.LinearFilter;
    t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping;
    t.unpackAlignment = 1;
    t.needsUpdate = true;
    return t;
}
function emissionTexture(data) {
    const t = new THREE.DataTexture(data, GRID_EMISSION_STEPS, GRID_SLOTS, THREE.RGBAFormat, THREE.HalfFloatType);
    t.minFilter = t.magFilter = THREE.NearestFilter;
    t.needsUpdate = true;
    return t;
}

// shared textures (raster materials and the path tracer's kernel read the same objects); set() replaces their images
// – the objects stay, nodes built on them keep working
export const GRID_TEXTURES = {
    atlas: texture3DOf(new Uint8Array(2), 1, 1, 1, THREE.RGFormat),
    blocks: texture3DOf(new Uint8Array(1), 1, 1, 1, THREE.RedFormat),
    emission: emissionTexture(new Uint16Array(GRID_EMISSION_STEPS * GRID_SLOTS * 4)),
};
function replaceImage(tex, data, width, height, depth = undefined) {
    tex.dispose();   // the GPU copy has the old size
    tex.image = depth === undefined ? { data, width, height } : { data, width, height, depth };
    tex.needsUpdate = true;
}
export const GRID_ATLAS = uniform(new THREE.Vector4(1, 1, 1, 0));   // atlas texels W, H, D
// per volume: world → unit box; (σt per world unit at the grid's maximum, g, emissive 0/1, shown 0/1); albedo;
// sample dims; atlas (z offset, block z offset, –, –); block dims
export const GRID_MEDIA = Array.from({ length: GRID_SLOTS }, () => ({
    inverse: uniform(new THREE.Matrix4()), params: uniform(new THREE.Vector4()), albedo: uniform(new THREE.Vector4(1, 1, 1, 0)),
    dims: uniform(new THREE.Vector3(1, 1, 1)), offset: uniform(new THREE.Vector4()), blockDims: uniform(new THREE.Vector3(1, 1, 1)),
}));

// --- raster (TSL): density and temperature in a volume's box ---
function sampleGrid(m, local) {
    const u = local.x.add(0.5).mul(m.dims.x).div(GRID_ATLAS.x);
    const v = local.y.add(0.5).mul(m.dims.y).div(GRID_ATLAS.y);
    const w = clamp(local.z.add(0.5).mul(m.dims.z), 0.5, m.dims.z.sub(0.5)).add(m.offset.x).div(GRID_ATLAS.z);
    const s = texture3D(GRID_TEXTURES.atlas, vec3(u, v, w)).rg;
    return vec2(s.x.mul(s.x), s.y);   // density stored as its square root (vdb-import.js quantize)
}
function emissionAt(slot, t) {
    const x = t.mul(GRID_EMISSION_STEPS - 1);
    const i = floor(x), f = fract(x);
    const row = (slot + 0.5) / GRID_SLOTS;
    const a = texture(GRID_TEXTURES.emission, vec2(i.add(0.5).div(GRID_EMISSION_STEPS), row)).rgb;
    const b = texture(GRID_TEXTURES.emission, vec2(min(i.add(1.5), GRID_EMISSION_STEPS - 0.5).div(GRID_EMISSION_STEPS), row)).rgb;
    return mix(a, b, f);
}
// light for the raster preview: ambient radiance, key light (direction towards it, irradiance)
const rasterLight = { ambient: uniform(new THREE.Color(0.5, 0.5, 0.5)), dir: uniform(new THREE.Vector3(0.3, 1, 0.2).normalize()), color: uniform(new THREE.Color(1, 1, 1)) };

function gridNode(slot) {
    const m = GRID_MEDIA[slot];
    return Fn(() => {
        const ro = cameraPosition, rd = normalize(positionWorld.sub(cameraPosition));
        const lo = modelWorldMatrixInverse.mul(vec4(ro, 1)).xyz;
        const ld = modelWorldMatrixInverse.mul(vec4(rd, 0)).xyz;
        const inv = vec3(1).div(ld.add(1e-12));
        const t0 = vec3(-0.5).sub(lo).mul(inv), t1 = vec3(0.5).sub(lo).mul(inv);
        const tNear = max(max(max(min(t0.x, t1.x), min(t0.y, t1.y)), min(t0.z, t1.z)), 0).toVar();
        const tFar = min(min(max(t0.x, t1.x), max(t0.y, t1.y)), max(t0.z, t1.z)).toVar();
        const dt = max(tFar.sub(tNear), 0).div(RASTER_STEPS).toVar();
        const sigma = m.params.x.toVar(), albedo = m.albedo.xyz.toVar();
        const jitter = fract(fract(dot(screenCoordinate.xy, vec2(0.06711056, 0.00583715))).mul(52.9829189));
        const t = tNear.add(dt.mul(jitter)).toVar();
        const transmittance = float(1).toVar(), color = vec3(0).toVar();
        const L = rasterLight.dir, lightLocal = modelWorldMatrixInverse.mul(vec4(L, 0)).xyz.toVar();
        const upLocal = modelWorldMatrixInverse.mul(vec4(0, 1, 0, 0)).xyz.toVar();
        Loop(RASTER_STEPS, () => {
            If(t.greaterThanEqual(tFar).or(transmittance.lessThan(0.005)), () => { Break(); });
            const local = lo.add(ld.mul(t)).toVar();
            const s = sampleGrid(m, local).toVar();
            If(s.x.greaterThan(0.0005), () => {
                const absorb = exp(s.x.mul(sigma).mul(dt).negate());
                // key light: optical depth towards it through the box (doubling steps)
                const tau = float(0).toVar();
                const reach = float(0.02).toVar(), from = float(0).toVar();
                Loop(RASTER_LIGHT_STEPS, () => {
                    const pl = local.add(lightLocal.mul(from.add(reach.mul(0.5)).div(max(dot(lightLocal, lightLocal), 1e-12).sqrt())));
                    tau.addAssign(sampleGrid(m, pl).x.mul(reach));
                    from.addAssign(reach);
                    reach.mulAssign(2);
                });
                // tau in box units → world: the box's size along the light ≈ 1 / |lightLocal|
                // light scattered many times seen as octaves of ever weaker extinction (as the cloud material's preview):
                // bright soft insides of white clouds, dark smoke stays dark (weights × albedo)
                const tauKey = tau.mul(sigma).div(max(dot(lightLocal, lightLocal), 1e-12).sqrt()).toVar();
                const a = albedo.x;
                const key = rasterLight.color.mul(exp(tauKey.negate()).add(exp(tauKey.mul(-0.25)).mul(a.mul(0.6))).add(exp(tauKey.mul(-0.06)).mul(a.mul(a).mul(0.4)))).mul(1 / (4 * Math.PI));
                // ambient from the sky: dimmed by the medium above (the same doubling steps upwards) and by the albedo's
                // multiple scattering – dark smoke stays dark, a white cloud's core light (HQ: many scatterings)
                const tauUp = float(0).toVar();
                const reachUp = float(0.02).toVar(), fromUp = float(0).toVar();
                Loop(RASTER_LIGHT_STEPS, () => {
                    const pu = local.add(upLocal.mul(fromUp.add(reachUp.mul(0.5)).div(max(dot(upLocal, upLocal), 1e-12).sqrt())));
                    tauUp.addAssign(sampleGrid(m, pu).x.mul(reachUp));
                    fromUp.addAssign(reachUp);
                    reachUp.mulAssign(2);
                });
                const tauAmb = tauUp.mul(sigma).div(max(dot(upLocal, upLocal), 1e-12).sqrt()).mul(float(1).sub(albedo.x.mul(0.9))).toVar();
                // plus a soft share (ground bounce, light scattered round the cloud – HQ lights undersides too)
                const ambient = rasterLight.ambient.mul(exp(tauAmb.negate()).mul(0.7).add(exp(tauAmb.mul(-0.12)).mul(0.3)));
                const scattered = key.add(ambient).mul(albedo);
                const emitted = m.params.z.greaterThan(0.5).select(emissionAt(slot, s.y).mul(vec3(1).sub(albedo)), vec3(0));
                color.addAssign(scattered.add(emitted).mul(float(1).sub(absorb)).mul(transmittance));
                transmittance.mulAssign(absorb);
            });
            t.addAssign(dt);
        });
        return vec4(color, transmittance.oneMinus());
    })();
}

function gridMaterial(slot) {
    const material = new THREE.MeshBasicNodeMaterial({ side: THREE.FrontSide, transparent: true, depthWrite: false, depthTest: true });
    const result = gridNode(slot);
    material.colorNode = result.rgb.div(max(result.a, 1e-4));
    material.opacityNode = result.a;
    material.userData.noBatch = true;
    material.allowOverride = false;
    // path tracer: the box marks a volume (volume walk); the medium comes from GRID_MEDIA
    material.userData.ptStandIn = { ptVolume: 3, transmission: 0, side: THREE.DoubleSide, color: { r: 1, g: 1, b: 1 } };
    return material;
}

// The atlas, the block grid, the emission table and the media are the page's (notes/player.md, stage 3): a volume of any
// player takes a free page slot (GRID_SLOTS for the page – index k = GRID_MEDIA[k] = each system's mesh k) and the
// upload packs the volumes of every player
const pageSlots = new Array(GRID_SLOTS).fill(null);   // page slot → the slot entry (of some system) showing a volume there
const systems = new Set();
// another player becomes the current one: no volume shown for the path tracer until its system shows its own (showMedia)
onPlayerSwitch(() => { for (const m of GRID_MEDIA) { m.params.value.w = 0; m.albedo.value.w = 0; } });

/**
 * The grid volumes of the loaded models. set(volumes, root, holders): volumes as the importer delivers them (see
 * pbrt-import.js `result.volumes`), each placed in its holder's space – its own Scene Graph node (`volume.node`, the
 * model's node groups), else the model root. The holder moves, hides and explodes it like any object.
 */
export class GridVolumeSystem {
    constructor(scene, renderer) {
        this.group = new THREE.Group();
        this.group.name = 'grid volumes';
        scene.add(this.group);
        const box = new THREE.BoxGeometry(1, 1, 1);
        box.boundsTree = new MeshBVH(box);   // the path tracer needs it before setScene
        this.slots = Array.from({ length: GRID_SLOTS }, (_, k) => {
            const mesh = new THREE.Mesh(box, gridMaterial(k));
            mesh.visible = false;
            mesh.renderOrder = 10;
            mesh.frustumCulled = false;
            mesh.matrixAutoUpdate = false;
            mesh.userData.gridVolumeProxy = true;
            this.group.add(mesh);
            return { mesh, volume: null, root: null, holder: null, local: new THREE.Matrix4() };
        });
        // outline of a volume box when its Scene Graph entry is hovered or selected (the highlighter outlines meshes only)
        const edges = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
        this.outlines = this.slots.map(() => {
            const line = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: OUTLINE_SELECT, depthTest: false, transparent: true }));
            line.visible = false;
            line.renderOrder = 11;
            line.matrixAutoUpdate = false;
            line.frustumCulled = false;
            line.userData.gridVolumeProxy = true;
            this.group.add(line);
            return line;
        });
        this._outlined = [null, null];   // selected, hovered object
        hideInOverridePasses(renderer, this.group, { keepPlain: true });
        this.onChange = null;   // proxies appeared/disappeared (path tracer: scene, materials)
        systems.add(this);
    }

    get active() { return this.slots.some(s => s.volume); }

    /** this player's volumes for the path tracer again (its player became the current one – the media are the page's) */
    showMedia() {
        this.slots.forEach((s, k) => {
            if (!s.volume || pageSlots[k] !== s) return;
            GRID_MEDIA[k].params.value.w = s.mesh.visible ? 1 : 0;
            GRID_MEDIA[k].albedo.value.w = s.mesh.visible ? 1 : 0;
        });
    }

    /** the volumes placed in an object (a model root, a node – its own or one above it) */
    volumesOf(object) { return object ? this.slots.filter(s => s.volume && within(s.holder, object)).map(s => s.volume) : []; }

    /** outline the boxes of the volumes in the selected / hovered object (highlight.js colours) */
    outline(selected, hovered) {
        this._outlined = [selected || null, hovered || null];
    }

    /** the media (σt, albedo, g, emission) again from the volumes – after their look changed (volume-look.js) */
    restyle() {
        const emission = GRID_TEXTURES.emission.image.data;
        emission.fill(0);
        pageSlots.forEach((s, k) => { if (s?.volume) this._style(k, s.volume, emission); });   // every player's
        GRID_TEXTURES.emission.needsUpdate = true;
    }

    _style(k, v, emission) {
        const m = GRID_MEDIA[k];
        m.params.value.x = v.sigma;
        m.params.value.y = v.g;
        m.params.value.z = v.emission ? 1 : 0;
        m.albedo.value.x = v.albedo[0];
        m.albedo.value.y = v.albedo[1];
        m.albedo.value.z = v.albedo[2];
        if (v.emission) for (let i = 0; i < GRID_EMISSION_STEPS; i++) for (let c = 0; c < 3; c++) emission[(k * GRID_EMISSION_STEPS + i) * 4 + c] = DataUtils.toHalfFloat(v.emission[3 * i + c]);
    }

    /** the volumes of a model (replaces those of the same root; null/[] removes them) */
    set(volumes, root, holders = null) {
        this.slots.forEach((s, k) => {
            if (s.root !== root && root) return;
            s.volume = null; s.root = null; s.holder = null;
            if (pageSlots[k] === s) pageSlots[k] = null;
        });
        for (const v of volumes || []) {
            const k = this.slots.findIndex((x, i) => !x.volume && !pageSlots[i]);   // free on the page
            if (k < 0) { console.warn(`Grid volumes: only ${GRID_SLOTS} at a time`); break; }
            const s = this.slots[k];
            pageSlots[k] = s;
            s.volume = v;
            s.root = root;
            s.holder = holders?.[v.node] || root;
            s.local.fromArray(v.matrix);
        }
        this._upload();
        this.onChange?.();
    }

    clear() { this.set([], null); }

    /** the player is gone: its page slots are free */
    dispose() {
        this.onChange = null;
        if (this.active) this.clear();
        systems.delete(this);
    }

    // atlas: the volumes of every player stacked along z (RG: density, temperature), the majorant blocks likewise (R)
    _upload() {
        for (const sys of systems) sys.slots.forEach((s, k) => { if (pageSlots[k] !== s) s.mesh.visible = false; });
        const slots = pageSlots.map(s => s ?? { volume: null, mesh: null });
        const used = slots.filter(s => s.volume);
        const W = Math.max(1, ...used.map(s => s.volume.dims[0])), H = Math.max(1, ...used.map(s => s.volume.dims[1]));
        const D = Math.max(1, used.reduce((a, s) => a + s.volume.dims[2], 0));
        const BW = Math.max(1, ...used.map(s => s.volume.blockDims[0])), BH = Math.max(1, ...used.map(s => s.volume.blockDims[1]));
        const BD = Math.max(1, used.reduce((a, s) => a + s.volume.blockDims[2], 0));
        const atlas = new Uint8Array(W * H * D * 2), blocks = new Uint8Array(BW * BH * BD);
        const emission = new Uint16Array(GRID_EMISSION_STEPS * GRID_SLOTS * 4);
        let z = 0, bz = 0;
        slots.forEach((s, k) => {
            const m = GRID_MEDIA[k], v = s.volume;
            if (!v) { m.albedo.value.w = 0; m.params.value.w = 0; return; }
            const [nx, ny, nz] = v.dims;
            for (let zz = 0; zz < nz; zz++) for (let y = 0; y < ny; y++) {
                const src = (zz * ny + y) * nx, dst = ((z + zz) * H + y) * W;
                for (let x = 0; x < nx; x++) {
                    atlas[2 * (dst + x)] = v.density[src + x];
                    if (v.temperature) atlas[2 * (dst + x) + 1] = v.temperature[src + x];
                }
            }
            const [bx, by, bzn] = v.blockDims;
            for (let zz = 0; zz < bzn; zz++) for (let y = 0; y < by; y++) blocks.set(v.blocks.subarray((zz * by + y) * bx, (zz * by + y + 1) * bx), ((bz + zz) * BH + y) * BW);
            m.dims.value.set(nx, ny, nz);
            m.blockDims.value.set(bx, by, bzn);
            m.offset.value.set(z, bz, 0, 0);
            m.params.value.w = 1;
            m.albedo.value.w = 1;
            this._style(k, v, emission);
            z += nz;
            bz += bzn;
            s.mesh.visible = true;
        });
        replaceImage(GRID_TEXTURES.atlas, atlas, W, H, D);
        replaceImage(GRID_TEXTURES.blocks, blocks, BW, BH, BD);
        replaceImage(GRID_TEXTURES.emission, emission, GRID_EMISSION_STEPS, GRID_SLOTS);
        GRID_ATLAS.value.set(W, H, D, 0);
    }

    /** every frame: proxies under their model roots (moved, hidden), the uniforms of the volume walk */
    update(light = null) {
        if (light) {
            rasterLight.ambient.value.copy(light.ambient);
            rasterLight.dir.value.copy(light.dir);
            rasterLight.color.value.copy(light.color);
        }
        this.slots.forEach((s, k) => {
            const m = GRID_MEDIA[k];
            const line = this.outlines[k];
            line.visible = false;
            if (!s.volume) return;
            let shown = !!s.holder?.parent;
            for (let o = s.holder; o && shown; o = o.parent) shown = o.visible;
            if (shown !== s.mesh.visible) { s.mesh.visible = shown; this.onChange?.(); }
            m.params.value.w = shown ? 1 : 0;
            m.albedo.value.w = shown ? 1 : 0;
            if (!shown) return;
            s.holder.updateWorldMatrix(true, false);
            s.mesh.matrix.multiplyMatrices(s.holder.matrixWorld, s.local);
            s.mesh.matrixWorld.copy(s.mesh.matrix);
            const [selected, hovered] = this._outlined;
            if (within(s.holder, hovered) || within(s.holder, selected)) {
                line.material.color.setHex(within(s.holder, hovered) ? OUTLINE_HOVER : OUTLINE_SELECT);
                line.matrix.copy(s.mesh.matrix);
                line.matrixWorld.copy(s.mesh.matrix);
                line.visible = true;
            }
            m.inverse.value.copy(s.mesh.matrixWorld).invert();
            // camera inside the box: back faces (the front ones are behind it)
            if (light?.camera) {
                const local = _p.copy(light.camera.position).applyMatrix4(m.inverse.value);
                const inside = Math.max(Math.abs(local.x), Math.abs(local.y), Math.abs(local.z)) < 0.5 + 1e-3;
                const side = inside ? THREE.BackSide : THREE.FrontSide;
                if (s.mesh.material.side !== side) { s.mesh.material.side = side; s.mesh.material.depthTest = !inside; s.mesh.material.needsUpdate = true; }
            }
        });
    }
}
const _p = new THREE.Vector3();
const OUTLINE_SELECT = 0x38bdf8, OUTLINE_HOVER = 0xffab33;   // as highlight.js: sky-400, amber
// object at or below `ancestor`
function within(object, ancestor) {
    if (!ancestor) return false;
    for (let o = object; o; o = o.parent) if (o === ancestor) return true;
    return false;
}

/** bounds of volumes in their model's space (their unit boxes through their matrices) */
export { volumeBounds } from './volume-bounds.js';   // (kept here for older imports)
