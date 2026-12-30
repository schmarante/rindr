// Rounded edges (shading only): within a radius around sharp edges the shading normal turns towards the neighbouring
// face as if the edge were a fillet – the geometry and the silhouette stay sharp. Material parameter `edgeRadius`
// (scene units, mm for CAD; 0 = off), `edgeStrength` (0…1, scales the tilt like a bump amount), `edgeConcave` (inner
// edges too).
//
// Edge wear (`edgeWear` 0…1): outer edges polished by use – within the same radius the roughness goes down towards the edge.
// Only real edges count (the segments below): borders of triangles on flat or smooth faces and UV seams stay invisible,
// however finely the part is tessellated.
//
// Raster and path tracer evaluate the same WGSL function (EDGE_WGSL) on the same data – they agree exactly:
//   - per geometry a block of precomputed data (edges-build.js, in workers – edges-worker.js): the sharp edge
//     segments with the normals of both sides, and per vertex the list of segments that can reach the triangles
//     this vertex is the first (provoking) vertex of. All blocks live in one storage buffer (EDGE_DATA); a geometry's
//     block start is its "base" (raster: per-object uniform; path tracer: a spare field of its transform)
//   - fragment / hit point: object-space position + interpolated normal, list of the triangle's first vertex
//     (raster: flat varying of the vertex index; path tracer: the hit's first index), for every segment within the
//     band the normal tilts towards the other side like a circular fillet of that radius; the tilts of several edges
//     add up (box corners blend continuously)
// Only materials with the option pay: the raster shader gets the extra code only then (cache key `edges`), the path
// tracer branches on the stand-in field.
import * as THREE from 'three/webgpu';
import { storage, uniform, varying, vertexIndex, positionGeometry, normalGeometry, positionView, normalViewGeometry,
    dFdx, dFdy, vec3, select, faceDirection, wgsl } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';
import { EDGE_SHAPE } from './edges-build.js';
import { workersWithin } from '../memory-budget.js';
import { debugLog } from '../log.js';

export const EDGE_NONE = 0xffffffff;   // base of a geometry without data
const MAX_LIST = 48;                  // segments per list the shader looks at
const OWN_SIDE = 0.7;                 // the fragment's normal must be this close to one side of the segment
const HEADROOM = 1.5;                 // lists are built for this much more radius (slider drags need no rebuild)
// path tracer: bounces that bend the normal (0 = camera ray) – later bounces barely show it but cost the loop
export const EDGE_BOUNCES = '2u';

const f = v => (Number.isInteger(v) ? `${v}.0` : String(v));

// all geometry blocks (vec4); replaced when blocks are added or rebuilt (bindings follow the attribute)
export const EDGE_DATA = storage(new THREE.StorageBufferAttribute(new Float32Array(16), 4), 'vec4').toReadOnly().setName('rindr_edges');

/**
 * Normal of a point near sharp edges, object space. p, n = position and interpolated normal; vertex = the triangle's
 * first vertex; base = block start (EDGE_NONE: none); radius = fillet radius in object units, < 0 = convex edges only;
 * strength = scale of the tilt (a bump amount: the slope of the fillet's height field, 1 = the full fillet).
 */
export const EDGE_WGSL = wgslTagFn/* wgsl */`
    fn rindrEdgeNormal( p: vec3f, n: vec3f, vertex: u32, base: u32, radius: f32, strength: f32 ) -> vec3f {

        let nn = normalize( n );
        if ( base == ${ EDGE_NONE }u || radius == 0.0 ) {

            return nn;

        }
        let r = abs( radius );
        let concave = radius > 0.0;
        // vertex table and list entries hold integers as their bits (edges-build.js)
        let tv = bitcast<vec4u>( ${ EDGE_DATA }[ base + vertex / 2u ] );
        let info = select( tv.xy, tv.zw, ( vertex & 1u ) == 1u );
        let start = info.x;
        let count = min( info.y, ${ MAX_LIST }u );
        var tilt = vec3f( 0.0 );
        for ( var i = 0u; i < count; i ++ ) {

            let s = start + i;
            let slot = bitcast<vec4u>( ${ EDGE_DATA }[ base + s / 4u ] );
            let rec = base + slot[ s % 4u ];
            let r0 = ${ EDGE_DATA }[ rec ];
            let r1 = ${ EDGE_DATA }[ rec + 1u ];
            let r2 = ${ EDGE_DATA }[ rec + 2u ];
            // cut planes at both ends (length 2 = concave edge), then the distance to the edge line – most entries
            // end here, before the normals are read
            let c0 = vec3f( r0.w, r1.w, r2.x );
            let c1 = r2.yzw;
            if ( ( ! concave && dot( c0, c0 ) > 2.25 ) || dot( p - r0.xyz, c0 ) < 0.0 || dot( p - r1.xyz, c1 ) < 0.0 ) {

                continue;

            }
            let ab = r1.xyz - r0.xyz;
            let ap = p - r0.xyz;
            let along = dot( ap, ab ) / max( dot( ab, ab ), 1e-30 );
            let d = length( ap - ab * along );
            if ( d >= r * ${ f(EDGE_SHAPE.tanMax) } ) {

                continue;

            }
            let r3 = ${ EDGE_DATA }[ rec + 3u ];
            let r4 = ${ EDGE_DATA }[ rec + 4u ];
            let r5 = ${ EDGE_DATA }[ rec + 5u ];
            let t = clamp( along, 0.0, 1.0 );
            let na = normalize( mix( r3.xyz, r4.xyz, t ) );
            let nb = normalize( mix( r5.xyz, vec3f( r3.w, r4.w, r5.w ), t ) );
            let da = dot( nn, na );
            let db = dot( nn, nb );
            if ( max( da, db ) < ${ f(OWN_SIDE) } ) {

                continue;

            }
            let own = select( nb, na, da >= db );
            let other = select( na, nb, da >= db );
            let c = clamp( dot( own, other ), - 1.0, 1.0 );
            let half = 0.5 * acos( c );
            // at most half the narrower side's width (|c1| - 1, edges-build.js: strips between two edges, slivers)
            let band = min( r * min( tan( half ), ${ f(EDGE_SHAPE.tanMax) } ), length( c1 ) - 1.0 );
            let perp = other - own * c;
            let pl = length( perp );
            if ( d >= band || pl < 1e-6 ) {

                continue;

            }
            // circular profile: sin of the normal's angle grows linearly towards the edge, half the turn on the edge
            let sphi = ( 1.0 - d / band ) * sin( half );
            tilt += perp * ( sphi * inverseSqrt( max( 1.0 - sphi * sphi, 1e-6 ) ) / pl );

        }
        return normalize( nn + tilt * strength );

    }
`;

/**
 * How much of its roughness a point near outer edges keeps, 1 … 0.2 (object space, as above; `wear` 0…1). From the full turn
 * of the fillet's normal: nothing at the end of the radius, most on the edge; blunt edges wear less.
 */
export const EDGE_WEAR_WGSL = wgslTagFn/* wgsl */`
    fn rindrEdgeWear( p: vec3f, n: vec3f, vertex: u32, base: u32, radius: f32, wear: f32 ) -> f32 {

        let bent = ${ EDGE_WGSL }( p, n, vertex, base, - abs( radius ), 1.0 );
        return 1.0 - 0.8 * wear * smoothstep( 0.0, 0.2, 1.0 - dot( bent, normalize( n ) ) );

    }
`;

// path tracer: the wear at the current hit – set by the megakernel with the object-space point (rindr-edges), applied to the
// roughness and cleared in RINDR's surface record (pt-shading.js); 0 = none (other kernels never set it)
const WEAR = wgsl(/* wgsl */`
var<private> rindrEdgeWearShare: f32;
`);
export const EDGE_WEAR_PT = {
    decl: WEAR,
    set: wgslTagFn/* wgsl */`
        ${ [WEAR] }
        fn rindrEdgeSetWear( share: f32 ) -> void {

            rindrEdgeWearShare = share;

        }
    `,
};

// --- per-geometry blocks ---

const RECORDS = new WeakMap();   // geometry → { data, built, base, rotated, pending }
let packed = [];                 // geometries in EDGE_DATA
// every player's system (notes/player.md, stage 3): EDGE_DATA is the page's, it holds the geometries of all of them
const systems = new Set();

/** block start of a geometry in EDGE_DATA (EDGE_NONE: no data) – raster uniform, path tracer transform field. A cluster
 *  LOD cut (lod/lod-store.js) indexes the vertices of its source → the source's block */
export function edgeBase(geometry) {
    const rec = geometry && RECORDS.get(geometry.userData?.lodSource ?? geometry);
    return rec && rec.base >= 0 ? rec.base : EDGE_NONE;
}

// the triangle's first vertex (provoking vertex: flat varying), block start and object-space radius per object
const EDGE_VERTEX = varying(vertexIndex, 'v_rindrEdgeVertex').setInterpolation('flat', 'first');
const EDGE_BASE = uniform(EDGE_NONE, 'uint').onObjectUpdate(({ object }) => edgeBase(object.geometry));

/**
 * Raster: the view-space normal `normal` (normal maps included) with the edge rounding applied. radius = uniform,
 * world units, < 0 = convex edges only; strength = uniform (0…1). Object → view via the screen derivatives of the
 * position (works for instanced/batched meshes, whose instance matrix the fragment shader does not know).
 */
export function edgeNormalView(normal, radius, strength) {
    const dxo = dFdx(positionGeometry), dyo = dFdy(positionGeometry);
    const dxv = dFdx(positionView), dyv = dFdy(positionView);
    const lo = dxo.dot(dxo).add(dyo.dot(dyo)), lv = dxv.dot(dxv).add(dyv.dot(dyv));
    const scale = lv.div(lo.max(1e-30)).sqrt();   // world/view units per object unit (uniform scale)
    const no = normalGeometry.normalize();
    const bent = EDGE_WGSL(positionGeometry, no, EDGE_VERTEX, EDGE_BASE, radius.div(scale.max(1e-30)), strength);
    // bent = a·dxo + b·dyo + c·no  →  view: (a·dxv + b·dyv) / scale + c·normalViewGeometry
    const cyn = dyo.cross(no), cnx = no.cross(dxo), cxy = dxo.cross(dyo);
    const det = dxo.dot(cyn);
    const ok = det.abs().greaterThan(lo.mul(lo.sqrt()).mul(1e-6));
    const a = bent.dot(cyn).div(det), b = bent.dot(cnx).div(det), c = bent.dot(cxy).div(det);
    const view = dxv.mul(a).add(dyv.mul(b)).div(scale.max(1e-30)).add(normalViewGeometry.mul(c)).normalize();
    const delta = select(ok, view.sub(normalViewGeometry), vec3(0));
    return normal.add(delta.mul(faceDirection)).normalize();
}

/** Raster: the share of the roughness left by the edge wear (parameters as edgeNormalView's, wear = uniform 0…1) */
export function edgeWearNode(radius, wear) {
    const dxo = dFdx(positionGeometry), dyo = dFdy(positionGeometry), dxv = dFdx(positionView), dyv = dFdy(positionView);
    const scale = dxv.dot(dxv).add(dyv.dot(dyv)).div(dxo.dot(dxo).add(dyo.dot(dyo)).max(1e-30)).sqrt();
    return EDGE_WEAR_WGSL(positionGeometry, normalGeometry.normalize(), EDGE_VERTEX, EDGE_BASE, radius.div(scale.max(1e-30)), wear);
}

// --- system: keeps the blocks of all geometries with rounded-edge materials up to date ---

function needsEdges(material) {
    return !!material?.edges && material.userData.edges?.radius > 0;
}

function maxScale(m) {
    const e = m.elements;
    return Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10])) || 1;
}

// shared = into a SharedArrayBuffer (one copy for all workers of a split build – cross-origin isolated pages only)
function copyOf(array, shared) {
    if (!shared) return array.slice();
    const out = new array.constructor(new SharedArrayBuffer(array.byteLength));
    out.set(array);
    return out;
}

function readXYZ(attr, shared) {
    if (!attr) return null;
    if (!attr.isInterleavedBufferAttribute && attr.itemSize === 3 && attr.array instanceof Float32Array) return copyOf(attr.array, shared);
    const out = new Float32Array(attr.count * 3);
    for (let i = 0; i < attr.count; i++) { out[i * 3] = attr.getX(i); out[i * 3 + 1] = attr.getY(i); out[i * 3 + 2] = attr.getZ(i); }
    return shared ? copyOf(out, true) : out;
}

// workers: geometries are built side by side, one from SPLIT triangles by several workers (the flood – the expensive
// part – split among them); as many as the memory budget allows (notes/memory.md), at most half the cores, 4
const SPLIT = 400_000;
const WORKER_BYTES = 256 * 2 ** 20;
const BYTES_PER_TRIANGLE = 120;   // a worker's arrays for a geometry it prepares (topology, lists, input copies)

export class EdgeSystem {
    /**
     * @param {() => THREE.Object3D[]} getRoots  model roots
     * @param {() => number|undefined} [maxBytes]  largest storage buffer the device binds (all blocks share one)
     */
    constructor(getRoots, maxBytes) {
        this.getRoots = getRoots;
        this.maxBytes = maxBytes;
        this._scan = true;
        this._need = new Map();      // geometry → radius in its own units (most of its meshes)
        this._queue = [];
        this._running = 0;           // builds in flight
        this._workers = null;        // [{ worker, idle }] (false: no workers – built on the main thread)
        this._jobs = new Map();      // message id → handler
        this._jobId = 0;
        this.onChange = null;        // (rebuild) – new data; rebuild = triangle corners rotated (path tracer scene)
        this.stats = { geometries: 0, vec4: 0, buildMs: 0 };
        systems.add(this);
    }

    /** builds in flight or waiting */
    get busy() {
        return this._running > 0 || this._queue.length > 0;
    }

    /** materials, assignments or the model changed – search again on the next update */
    invalidate() {
        this._scan = true;
    }

    /** the player is gone: its geometries leave the page's buffer */
    dispose() {
        this.onChange = null;
        this._queue = [];
        this._need = new Map();
        systems.delete(this);
        if (systems.size) this._repack();
    }

    /** every frame (cheap unless invalidated) */
    update() {
        if (!this._scan) return;
        this._scan = false;
        const need = new Map();
        for (const root of this.getRoots()) {
            root?.traverse(o => {
                if (!o.isMesh || Array.isArray(o.material) || !needsEdges(o.material) || !o.geometry?.attributes?.position) return;
                const local = o.material.userData.edges.radius / maxScale(o.matrixWorld);
                need.set(o.geometry, Math.max(need.get(o.geometry) ?? 0, local));
            });
        }
        this._need = need;
        for (const [geometry, radius] of need) {
            const rec = RECORDS.get(geometry);
            if (rec?.pending) continue;
            if (!rec || radius > rec.built || radius < rec.built / (HEADROOM * HEADROOM * 2)) this._enqueue(geometry, radius * HEADROOM);
        }
        this._repack();
    }

    _enqueue(geometry, radius) {
        const rec = RECORDS.get(geometry) ?? { data: null, built: 0, base: -1, rotated: false, pending: false };
        rec.pending = true;
        RECORDS.set(geometry, rec);
        this._queue.push({ geometry, radius });
        this._next();
    }

    _pool() {
        if (this._workers === null) {
            const cores = globalThis.navigator?.hardwareConcurrency || 4;
            const size = workersWithin(WORKER_BYTES, 0, Math.max(1, Math.min(4, Math.floor(cores / 2))));
            this._workers = [];
            try {
                for (let i = 0; i < size; i++) {
                    const worker = new Worker(new URL('./edges-worker.js', import.meta.url), { type: 'module', name: 'edges' });
                    worker.onmessage = ({ data }) => this._jobs.get(data.id)?.(data);
                    this._workers.push({ worker, idle: true });
                }
            } catch {
                for (const w of this._workers) w.worker.terminate();
                this._workers = false;
            }
        }
        return this._workers;
    }

    // start what the idle workers can take, in order: a big geometry waits until enough of them are idle
    _next() {
        const pool = this._pool();
        while (this._queue.length) {
            const { geometry, radius } = this._queue[0];
            const rec = RECORDS.get(geometry);
            if (!this._need.has(geometry)) { this._queue.shift(); rec.pending = false; continue; }
            const triangles = geometry.index ? geometry.index.count / 3 : geometry.attributes.position.count / 3;
            let parts = 1;
            if (pool) {
                const idle = pool.filter(w => w.idle);
                const want = triangles >= SPLIT ? Math.min(pool.length, Math.ceil(triangles / SPLIT), workersWithin(triangles * BYTES_PER_TRIANGLE, 0, pool.length)) : 1;
                if (idle.length < want && (this._running || !idle.length)) return;
                parts = Math.min(want, idle.length);
            } else if (this._running) return;
            this._queue.shift();
            this._build(geometry, radius, rec, parts);
        }
        this._settle();
    }

    _build(geometry, radius, rec, parts) {
        this._running++;
        const shared = parts > 1 && !!globalThis.crossOriginIsolated;
        const input = {
            positions: readXYZ(geometry.attributes.position, shared),
            normals: readXYZ(geometry.attributes.normal, shared),
            index: geometry.index ? copyOf(geometry.index.array, shared) : null,
            radius, rotate: !rec.rotated,
        };
        const indexVersion = geometry.index?.version;
        const done = () => { this._running--; this._next(); };
        this._run(input, parts).then(result => {
            rec.pending = false;
            if (geometry.index && geometry.index.version !== indexVersion) { this._enqueue(geometry, radius); done(); return; }   // changed meanwhile
            let rebuild = false;
            if (result.index) {
                geometry.index.array.set(result.index);
                geometry.index.needsUpdate = true;
                rebuild = true;
            }
            rec.rotated = true;
            rec.data = result.data;
            rec.built = radius;
            this.stats.buildMs += result.stats.ms;
            this._dirty = true;
            this._rebuild ||= rebuild;
            done();
        }, err => {
            console.warn('[edges] build failed:', err);
            rec.pending = false;
            done();
        });
    }

    // new blocks go to the GPU once the queue has run dry: a first build rotates triangle corners (new path tracer
    // scene) – one repack per finished block meant a full scene rebuild and a new storage buffer per geometry (a CAD
    // model with ~100 geometries: ~100 rebuilds within a minute, an HQ render restarting all the time)
    _settle() {
        if (!this._running && !this._queue.length) this._repack();
    }

    // one geometry on `parts` idle workers (1: whole; more: each floods its part, the first assembles)
    _run(input, parts) {
        const pool = this._workers;
        if (!pool) return import('./edges-build.js').then(m => m.buildEdgeData(input));
        const workers = pool.filter(w => w.idle).slice(0, parts);
        for (const w of workers) w.idle = false;
        const id = ++this._jobId;
        return new Promise((resolve, reject) => {
            const floods = [];
            let waiting = workers.length, failed = false;
            const finish = (fn, value) => {
                this._jobs.delete(id);
                for (const w of workers) w.idle = true;
                fn(value);
            };
            const assemble = () => workers[0].worker.postMessage({ id, assemble: floods }, floods.flatMap(f => [f.t.buffer, f.e.buffer, f.d.buffer, f.limits.buffer]));
            this._jobs.set(id, data => {
                if (failed) return;
                if (data.error) {
                    failed = true;
                    if (workers.length > 1) workers[0].worker.postMessage({ id, cancel: true });
                    finish(reject, new Error(data.error));
                } else if (data.result) finish(resolve, data.result);
                else {
                    if (data.flood) floods.push(data.flood);
                    if (--waiting === 0) assemble();
                }
            });
            if (workers.length === 1) {
                const transfer = [input.positions.buffer, input.index?.buffer, input.normals?.buffer].filter(Boolean);
                workers[0].worker.postMessage({ id, input }, transfer);
                return;
            }
            // shared buffers go to every worker as they are; otherwise each gets a copy (the last one the original)
            const shared = typeof SharedArrayBuffer !== 'undefined' && input.positions.buffer instanceof SharedArrayBuffer;
            workers.forEach((w, part) => {
                const last = part === workers.length - 1 && !shared;
                const transfer = last ? [input.positions.buffer, input.index?.buffer, input.normals?.buffer].filter(Boolean) : [];
                w.worker.postMessage({ id, input, part, parts: workers.length }, transfer);
            });
        });
    }

    // all blocks of the geometries in use – by every player's system – into one buffer (new bases); onChange when anything
    // changed (every system: the bases of its geometries may have moved)
    _repack() {
        let list = [...new Set([...systems].flatMap(s => [...s._need.keys()]))].filter(g => RECORDS.get(g)?.data);
        // the device's binding limit (WebGPU's default 128 MB on many devices): the smallest blocks first, the rest
        // stays without rounding
        const limit = (this.maxBytes?.() || 128 * 2 ** 20) / 16;
        let sum = 0;
        for (const g of list) sum += RECORDS.get(g).data.length / 4;
        if (sum > limit) {
            const fit = new Set();
            sum = 0;
            for (const g of [...list].sort((a, b) => RECORDS.get(a).data.length - RECORDS.get(b).data.length)) {
                const n = RECORDS.get(g).data.length / 4;
                if (sum + n > limit) break;
                sum += n;
                fit.add(g);
            }
            if (!this._warned) debugLog('[edges]', list.length - fit.size, 'geometries left without rounded edges: edge data exceeds the device limit');
            this._warned = true;
            list = list.filter(g => fit.has(g));
        }
        const same = list.length === packed.length && list.every((g, i) => g === packed[i]);
        if (same && !this._dirty) return;
        this._dirty = false;
        for (const g of packed) { const rec = RECORDS.get(g); if (rec) rec.base = -1; }
        let total = 0;
        for (const g of list) total += RECORDS.get(g).data.length / 4;
        const array = new Float32Array(Math.max(total, 4) * 4);
        let base = 0;
        for (const g of list) {
            const rec = RECORDS.get(g);
            array.set(rec.data, base * 4);
            rec.base = base;
            base += rec.data.length / 4;
        }
        const old = EDGE_DATA.value;
        EDGE_DATA.value = new THREE.StorageBufferAttribute(array, 4);
        old.dispose?.();
        packed = list;
        this.stats.geometries = list.length;
        this.stats.vec4 = total;
        const rebuild = this._rebuild;
        this._rebuild = false;
        this.onChange?.(rebuild);
        for (const s of systems) if (s !== this) s.onChange?.(false);
    }
}
