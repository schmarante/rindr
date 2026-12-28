// Photon pass of the caustics (caustics.js): one photon per invocation from a light source – every lamp (directional,
// point, spot, IES, rectangle, disc), the glowing meshes (emitters.js) and the HDRI (importance-sampled by the
// library's own table on the GPU – sampleDir of its environment, the same density the path tracer uses) – aimed at the
// casters: the bounding spheres of the
// glass and mirror objects, each its own (more than MAX_CASTERS: merged in a grid). Directional light and the HDRI:
// parallel rays from the disc across a caster picked by its area, started outside the scene; local lamps: from the lamp
// (rectangle / disc: a point on it) into the cone around a caster picked by its solid angle. The density is the
// mixture of all casters whose disc / cone contains the ray (overlaps counted – photon weight × Σ area / k resp.
// Σ solid angle / k), so no photon is wasted on the open floor and casters far apart keep fine cells. Traced through the
// casters with the path tracer's scene data (BVH, objects, its shading model's material records and surface record incl.
// textures – like pt-guides.js) and deposited into the hash grid where it lands on another surface after passing a caster.
//
// At glass (transmission > ½): smooth dielectric with the surface record's IOR (per wavelength with dispersion: a
// wavelength per photon sampled like the library's, its colour weight – rainbow edges), Fresnel picks reflection or
// refraction, total internal reflection reflects; rough glass tilts the normal by roughness²; √ colour per refraction
// (like the library's), absorption over the distance inside (attenuation colour/distance) on exit; thin walls pass
// straight (× colour).
// At a mirror (causticMirror – metal, smooth; the material's values like the megakernel): reflected, × Schlick's
// Fresnel with the metal's colour, rough ones tilted like glass.
// Anything else ends the photon: after at least one caster face it is deposited – flux as fixed point (× FIXED) into the
// cell's slot (key claimed by compare-exchange, linear probing, CAUSTICS_PROBES slots; a full table drops the photon).
// Opaque area lights (scene-lights.js `opaque`, rindr-opaque-lights): a path ray ends at one it meets from the front,
// so a photon ends where it crosses one from behind (travelling the way it emits) – parallel photons (HDRI, directional
// light) also on the way in from afar; a lamp's own photons start on it.
import { Vector3, Vector4, Matrix4, Quaternion, StorageBufferAttribute, Box3, Sphere, DataUtils, HalfFloatType } from 'three/webgpu';
import { uniform, globalId, storage, wgslFn } from 'three/tsl';
import { proxy, proxyFn, wgslTagFn, rayStruct } from 'three-mesh-bvh/webgpu';
import { offsetRayOriginFunc } from 'three-gpu-pathtracer/src/webgpu/nodes/utils.wgsl.js';
import { dispersionColorWeightFunc, sampleDispersionWavelengthFunc } from 'three-gpu-pathtracer/src/webgpu/nodes/material.wgsl.js';
import { hitRecordStruct } from 'three-gpu-pathtracer/src/webgpu/nodes/structs.wgsl.js';
import { debugLog } from './log.js';
import { CAUSTICS, CAUSTICS_HASH, CAUSTICS_PROBES, CAUSTICS_MIRROR } from './caustics.js';
import { isMirror } from './kernel-features.js';
import { EMITTERS, EMITTER_TABLE, MAX_EMITTERS } from './emitters.js';
import { TEX_LOD } from './texture-lod.js';

// Beer–Lambert absorption through glass for the photons (the library absorbs on its medium stack since 0.0.29 and no
// longer offers this helper)
const transmissionAttenuationFunc = wgslFn( /* wgsl */ `
	fn transmissionAttenuation( dist: f32, attColor: vec3f, attDist: f32 ) -> vec3f {
		return pow( attColor, vec3f( dist / attDist ) );
	}
` );

const FIXED = 32;          // grid units per photon of weight 1 (stochastic rounding – a cell overflows after ~1e8 photons)
const WORKGROUP = 64;
const MAX_SOURCES = 16;    // lamps + the HDRI + the glowing meshes (more: the dimmest ones get no photons)
const SOURCE_VEC4 = 5;     // vec4 per source (see prepare)
const MAX_CASTERS = 64;    // bounding spheres the photons aim at (more objects: merged)
const FILL_MAX = 0.6;      // fuller than this: larger cells (_checkFill) – photons without a slot would be lost
const BEAM_SLOTS = 4;      // ways through the air kept per photon (light-beams.js)
const MAX_LAMPS = 16;      // opaque area lights that stop photons (more: the first ones)
// IES profiles of the sources as tables: 180 angles from the axis (0…180°, like the profile textures' columns) × 72
// directions around it (5° steps, −180…180° like their rows; one row repeated for symmetric profiles)
const PROFILE_THETA = 180, PROFILE_PHI = 72;
const SOURCE_KIND = { directional: 0, point: 1, spot: 2, ies: 3, environment: 4, rect: 5, disc: 6, mesh: 7 };
const luminance = c => 0.2126 * c.x + 0.7152 * c.y + 0.0722 * c.z;

// pcg hash → uniform [0, 1)
const random = wgslTagFn/* wgsl */`
    fn causticRandom( state: ptr<function, u32> ) -> f32 {

        *state = *state * 747796405u + 2891336453u;
        var w = ( ( *state >> ( ( *state >> 28u ) + 4u ) ) ^ *state ) * 277803737u;
        w = ( w >> 22u ) ^ w;
        return f32( w >> 8u ) / 16777216.0;

    }
`;

// half float → float (table: the HDRI is scanned once per map)
let halfTable = null;
const halfToFloat = () => halfTable ??= Float32Array.from({ length: 65536 }, (_, i) => DataUtils.fromHalfFloat(i));
const UP = new Vector3(0, 1, 0);

/**
 * An IES lamp's profile texture (x: angle from the axis over its width, y: around it over its rows, red channel – half
 * or full float) → the photon kernel's table at `offset`: PROFILE_PHI rows of PROFILE_THETA values, sampled bilinearly
 * where the path tracer samples the texture (column x ↔ x / (width − 1) · 180°, row y ↔ y / height · 360° − 180°).
 */
function profileTable(texture, out, offset) {
    const { data, width, height } = texture.image;
    const half = texture.type === HalfFloatType || data instanceof Uint16Array;
    const table = half ? halfToFloat() : null;
    const channels = Math.max(1, Math.round(data.length / (width * height)));
    const at = (x, y) => { const v = data[(y * width + x) * channels]; return half ? table[v] : v; };
    for (let p = 0; p < PROFILE_PHI; p++) {
        const y = p / PROFILE_PHI * height, y0 = Math.floor(y) % height, y1 = (y0 + 1) % height, fy = y - Math.floor(y);
        for (let t = 0; t < PROFILE_THETA; t++) {
            const x = t / (PROFILE_THETA - 1) * (width - 1), x0 = Math.floor(x), x1 = Math.min(x0 + 1, width - 1), fx = x - x0;
            const top = at(x0, y0) * (1 - fx) + at(x1, y0) * fx, bottom = at(x0, y1) * (1 - fx) + at(x1, y1) * fx;
            out[offset + p * PROFILE_THETA + t] = Math.max(0, top * (1 - fy) + bottom * fy);
        }
    }
}

/** caster spheres → at most `max`: merged by a grid over their centres, coarser until few enough cells are taken */
function clusterSpheres(spheres, max) {
    if (spheres.length <= max) return spheres;
    const box = new Box3();
    for (const s of spheres) box.expandByPoint(s.center);
    let cell = Math.max(box.getSize(new Vector3()).length() / max, 1e-6);
    for (;;) {
        const groups = new Map();
        for (const s of spheres) {
            const key = ['x', 'y', 'z'].map(a => Math.floor((s.center[a] - box.min[a]) / cell)).join(',');
            const g = groups.get(key);
            if (g) g.union(s); else groups.set(key, s.clone());
        }
        if (groups.size <= max) return [...groups.values()];
        cell *= 1.1;
    }
}

export class CausticsKernel {
    constructor({ hashBits = 22, occupancy = 0.15, batch = 262144, minBatch = 65536, maxBatch = 4e6, beamPhotons = 65536 } = {}) {
        this.slots = 2 ** hashBits;
        this.occupancy = occupancy;
        this._batchRange = [minBatch, maxBatch];
        this.buffer = new StorageBufferAttribute(new Uint32Array(this.slots * 4 + 64), 1);   // + the count of cells in use
        this.grow = 1;         // cell side × this: the photons light more than the area behind the casters (_checkFill)
        this._run = 0;         // counts the restarts of the photons (a readback of an earlier run is ignored)
        // light beams (light-beams.js): the segments of one batch
        this.beamPhotons = beamPhotons;
        this.beamSegments = beamPhotons * BEAM_SLOTS;
        this.beamBuffer = new StorageBufferAttribute(new Float32Array(this.beamSegments * 12), 4);
        this.beamVersion = 0;  // casters, lights or materials changed: other beams
        this.photons = 0;      // photons emitted since the last clear
        this.batch = batch;    // photons per dispatch (adapt: by its GPU time)
        this.signature = '';
        this._bvhData = null;
        this._kernel = null;
        this._clearKernel = null;
        this._casterKey = null;   // scene version the casters were collected for
        this.ready = false;    // pipelines compiled

        // light sources: SOURCE_VEC4 vec4 per source (see prepare); IES tables per source; casters (centre, radius) and
        // the cdf of their areas
        this._sources = new StorageBufferAttribute(new Float32Array(MAX_SOURCES * SOURCE_VEC4 * 4), 4);
        this._profiles = new StorageBufferAttribute(new Float32Array(MAX_SOURCES * PROFILE_THETA * PROFILE_PHI), 1);
        this._casters = new StorageBufferAttribute(new Float32Array(MAX_CASTERS * 4), 4);
        this._casterCdf = new StorageBufferAttribute(new Float32Array(MAX_CASTERS), 1);
        // opaque area lights: centre (w: 1 disc), u, v (full width / height like the sources)
        this._lamps = new StorageBufferAttribute(new Float32Array(MAX_LAMPS * 3 * 4), 4);
        const p = this.params = {
            bvhData: { value: null },
            shadingModel: { value: null },   // the path tracer's (materials, surface record, dispersion)
            envInfo: { value: null },        // the library's environment (its importance sampling on the GPU)
            globalId,
            count: uniform(0, 'uint'),
            seed: uniform(0, 'uint'),
            sourceCount: uniform(0, 'uint'),
            casterCount: uniform(0, 'uint'),
            casterArea: uniform(0),                // Σ π r² of the casters
            lampCount: uniform(0, 'uint'),         // opaque area lights
            bounds: uniform(new Vector4()),        // the scene's bounding sphere (parallel photons start outside it)
        };
        const sources = storage(this._sources, 'vec4', MAX_SOURCES * SOURCE_VEC4).toReadOnly();
        const profiles = storage(this._profiles, 'float', MAX_SOURCES * PROFILE_THETA * PROFILE_PHI).toReadOnly();
        const casters = storage(this._casters, 'vec4', MAX_CASTERS).toReadOnly();
        const casterCdf = storage(this._casterCdf, 'float', MAX_CASTERS).toReadOnly();
        const lampData = storage(this._lamps, 'vec4', MAX_LAMPS * 3).toReadOnly();
        // glowing triangles (emitters.js)
        const emitters = storage(EMITTER_TABLE, 'vec4', MAX_EMITTERS * 4).toReadOnly();
        // cone from x around caster j: cos of its half angle (−1: x inside), 0 solid angle when it lies behind the
        // emitting side `side` (area lights; zero vector: all around)
        const cone = wgslTagFn/* wgsl */`
            fn causticCone( j: u32, x: vec3f, side: vec3f ) -> vec4f {

                let c = ${ casters }[ j ];
                let dv = c.xyz - x;
                let d2 = dot( dv, dv );
                let r2 = c.w * c.w;
                if ( dot( dv, side ) < - c.w ) {

                    return vec4f( 0.0, 0.0, 1.0, 1.0 );

                }
                if ( d2 <= r2 * 1.0001 ) {

                    return vec4f( 0.0, 0.0, 1.0, - 1.0 );

                }
                return vec4f( dv / sqrt( d2 ), sqrt( max( 0.0, 1.0 - r2 / d2 ) ) );

            }
        `;
        // an opaque area light crossed from behind on the line origin + t · d, t in (tMin, tMax) – `own`: the photon's
        // own lamp + 1 (0: none), not counted
        const lampBlocks = wgslTagFn/* wgsl */`
            fn causticLampBlocks( origin: vec3f, d: vec3f, tMin: f32, tMax: f32, own: u32 ) -> bool {

                for ( var i = 0u; i < ${ p.lampCount }; i ++ ) {

                    let c = ${ lampData }[ i * 3u ];
                    let u = ${ lampData }[ i * 3u + 1u ].xyz;
                    let v = ${ lampData }[ i * 3u + 2u ].xyz;
                    let n = cross( u, v );   // the light emits along − n
                    let dn = dot( d, n );
                    if ( i + 1u == own || dn >= 0.0 ) {

                        continue;

                    }
                    let t = dot( c.xyz - origin, n ) / dn;
                    if ( t <= tMin || t >= tMax ) {

                        continue;

                    }
                    let q = origin + d * t - c.xyz;
                    let a = vec2f( dot( q, u ) / dot( u, u ), dot( q, v ) / dot( v, v ) );
                    if ( select( max( abs( a.x ), abs( a.y ) ), length( a ), c.w > 0.5 ) <= 0.5 ) {

                        return true;

                    }

                }
                return false;

            }
        `;
        const V = SOURCE_VEC4;
        // emission of a local lamp towards `d` (unit, away from the lamp) relative to its intensity: 1 (point), the
        // spot's cone (smoothstep like the path tracer), the IES table (angles in the path tracer's frame: tilt from the
        // axis, twist from atan2 of the direction to the lamp along v and u)
        const emission = wgslTagFn/* wgsl */`
            fn causticEmission( source: u32, d: vec3f ) -> f32 {

                let axis = ${ sources }[ source * ${ V }u + 2u ];
                let su = ${ sources }[ source * ${ V }u + 3u ];
                let sv = ${ sources }[ source * ${ V }u + 4u ];
                let kind = u32( axis.w );
                let cosT = dot( d, axis.xyz );
                if ( kind == ${ SOURCE_KIND.spot }u ) {

                    return smoothstep( su.w, sv.w, cosT );

                }
                if ( kind != ${ SOURCE_KIND.ies }u ) {

                    return 1.0;

                }
                let x = acos( clamp( cosT, - 1.0, 1.0 ) ) / 3.14159265 * ${ PROFILE_THETA - 1 }.0;
                let y = ( atan2( dot( - d, sv.xyz ), dot( - d, su.xyz ) ) + 3.14159265 ) / 6.28318531 * ${ PROFILE_PHI }.0;
                let x0 = u32( floor( x ) );
                let x1 = min( x0 + 1u, ${ PROFILE_THETA - 1 }u );
                let y0 = u32( floor( y ) ) % ${ PROFILE_PHI }u;
                let y1 = ( y0 + 1u ) % ${ PROFILE_PHI }u;
                let fx = fract( x );
                let fy = fract( y );
                let base = source * ${ PROFILE_THETA * PROFILE_PHI }u;
                let a = mix( ${ profiles }[ base + y0 * ${ PROFILE_THETA }u + x0 ], ${ profiles }[ base + y0 * ${ PROFILE_THETA }u + x1 ], fx );
                let b = mix( ${ profiles }[ base + y1 * ${ PROFILE_THETA }u + x0 ], ${ profiles }[ base + y1 * ${ PROFILE_THETA }u + x1 ], fx );
                return mix( a, b, fy );

            }
        `;
        const grid = storage(this.buffer, 'uint', this.slots * 4).toAtomic();
        const raycastOutput = proxy('bvhData.value.fns.raycastFirstHit.outputType', p);
        const raycastFirstHit = proxyFn('bvhData.value.fns.raycastFirstHit', p);
        const sampleTrianglePoint = proxyFn('bvhData.value.fns.sampleTrianglePoint', p);
        const getSurfaceRecord = proxyFn('shadingModel.value.fns.getSurfaceRecord', p);
        const applyDispersion = proxyFn('shadingModel.value.fns.applyDispersion', p);
        const sampleEnvDir = proxyFn('envInfo.value.sampleDir', p);

        // a photon landed after a caster → into the cell of this point and side
        const depositGrid = wgslTagFn/* wgsl */`
            fn causticDeposit( position: vec3f, normal: vec3f, throughput: vec3f, rng: ptr<function, u32> ) -> void {

                let hk = ${ CAUSTICS_HASH }( position, normal, false );
                let fx = throughput * ${ FIXED }.0 + vec3f( ${ random }( rng ), ${ random }( rng ), ${ random }( rng ) );
                let q = vec3u( min( fx, vec3f( 65536.0 ) ) );
                let mask = ${ CAUSTICS.mask };
                for ( var i = 0u; i < ${ CAUSTICS_PROBES }u; i ++ ) {

                    let e = ( ( hk.x + i ) & mask ) * 4u;
                    var key = atomicLoad( &${ grid }[ e ] );
                    // empty: claim it (a spurious failure of the weak exchange is tried again – an empty
                    // slot left in the chain would end the lookups before this key)
                    for ( var t = 0u; key == 0u && t < 8u; t ++ ) {

                        let x = atomicCompareExchangeWeak( &${ grid }[ e ], 0u, hk.y );
                        key = select( x.old_value, hk.y, x.exchanged );
                        if ( x.exchanged ) { atomicAdd( &${ grid }[ ${ this.slots * 4 }u ], 1u ); }   // cells in use (_checkFill)

                    }
                    if ( key == hk.y ) {

                        if ( q.r > 0u ) { atomicAdd( &${ grid }[ e + 1u ], q.r ); }
                        if ( q.g > 0u ) { atomicAdd( &${ grid }[ e + 2u ], q.g ); }
                        if ( q.b > 0u ) { atomicAdd( &${ grid }[ e + 3u ], q.b ); }
                        break;

                    }

                }

            }
        `;
        // the beam kernel (light-beams.js): the photon's ways through the air instead – BEAM_SLOTS segments per photon,
        // 3 vec4 each: start + red, end + green, blue
        const beams = storage(this.beamBuffer, 'vec4', this.beamSegments * 3);
        const noDeposit = wgslTagFn/* wgsl */`
            fn causticDeposit( position: vec3f, normal: vec3f, throughput: vec3f, rng: ptr<function, u32> ) -> void {}
        `;
        const noSegment = wgslTagFn/* wgsl */`
            fn causticSegment( photon: u32, slot: u32, a: vec3f, b: vec3f, color: vec3f ) -> void {}
        `;
        const segment = wgslTagFn/* wgsl */`
            fn causticSegment( photon: u32, slot: u32, a: vec3f, b: vec3f, color: vec3f ) -> void {

                if ( slot >= ${ BEAM_SLOTS }u ) {

                    return;

                }
                let e = ( photon * ${ BEAM_SLOTS }u + slot ) * 3u;
                ${ beams }[ e ] = vec4f( a, color.r );
                ${ beams }[ e + 1u ] = vec4f( b, color.g );
                ${ beams }[ e + 2u ] = vec4f( color.b, 0.0, 0.0, 0.0 );

            }
        `;

        const shader = (deposit, segment) => wgslTagFn/* wgsl */`
            fn compute( globalId: vec3u, count: u32, seed: u32, sourceCount: u32 ) -> void {

                if ( globalId.x >= count || sourceCount == 0u ) {

                    return;

                }
                for ( var i = 0u; i < ${ BEAM_SLOTS }u; i ++ ) {

                    ${ segment }( globalId.x, i, vec3f( 0.0 ), vec3f( 0.0 ), vec3f( 0.0 ) );   // (beam kernel: unused ones empty)

                }
                ${ [TEX_LOD.decl] }
                rindrTexLodOff = true;   // texture filtering (texture-lod.js) is the camera's – photons read full resolution
                let objects = &${ proxy('bvhData.value.storage.objects', p) };
                let materials = &${ proxy('shadingModel.value.storage.materials', p) };
                var rng = ( globalId.x * 1973u ) ^ ( seed * 9277u + 26699u );
                _ = ${ random }( &rng );

                // source by its share (cdf)
                let pick = ${ random }( &rng );
                var source = 0u;
                for ( var i = 0u; i + 1u < sourceCount; i ++ ) {

                    if ( pick < ${ sources }[ i * ${ V }u + 1u ].w ) {

                        break;

                    }
                    source = i + 1u;

                }
                let s0 = ${ sources }[ source * ${ V }u ];
                var throughput = ${ sources }[ source * ${ V }u + 1u ].xyz;
                let s2 = ${ sources }[ source * ${ V }u + 2u ];
                let s3 = ${ sources }[ source * ${ V }u + 3u ];
                let s4 = ${ sources }[ source * ${ V }u + 4u ];
                let kind = u32( s2.w );
                let casterCount = ${ p.casterCount };
                var ray: ${ rayStruct };
                ray.maxDist = 0.0;
                if ( kind == ${ SOURCE_KIND.directional }u || kind == ${ SOURCE_KIND.environment }u ) {

                    // parallel light: direction to it (a lamp's, spread over its disc; the HDRI: by the library's sampling –
                    // radiance / its solid angle density)
                    var toLight = s0.xyz;
                    if ( kind == ${ SOURCE_KIND.environment }u ) {

                        let r1 = ${ random }( &rng );
                        let r2 = ${ random }( &rng );
                        let envSample = ${ sampleEnvDir }( vec2f( r1, r2 ) );
                        if ( envSample.pdf <= 0.0 ) {

                            return;

                        }
                        toLight = envSample.direction;
                        throughput *= envSample.color / envSample.pdf;

                    } else if ( s0.w > 0.0 ) {

                        let helper = select( vec3f( 0.0, 1.0, 0.0 ), vec3f( 1.0, 0.0, 0.0 ), abs( toLight.y ) > 0.9 );
                        let sx = normalize( cross( helper, toLight ) );
                        let sy = cross( toLight, sx );
                        let sr = sqrt( ${ random }( &rng ) ) * s0.w;
                        let sa = 6.283185307 * ${ random }( &rng );
                        toLight = normalize( toLight + ( sx * cos( sa ) + sy * sin( sa ) ) * sr );

                    }
                    // a caster by its area, a point on its disc across the light
                    let ra = ${ random }( &rng );
                    var ci = 0u;
                    for ( var j = 0u; j + 1u < casterCount; j ++ ) {

                        if ( ra < ${ casterCdf }[ j ] ) {

                            break;

                        }
                        ci = j + 1u;

                    }
                    let cs = ${ casters }[ ci ];
                    let helper = select( vec3f( 0.0, 1.0, 0.0 ), vec3f( 1.0, 0.0, 0.0 ), abs( toLight.y ) > 0.9 );
                    let tx = normalize( cross( helper, toLight ) );
                    let ty = cross( toLight, tx );
                    let r = sqrt( ${ random }( &rng ) ) * cs.w;
                    let phi = 6.283185307 * ${ random }( &rng );
                    let start = cs.xyz + ( tx * cos( phi ) + ty * sin( phi ) ) * r;
                    // density: every caster whose disc the ray crosses
                    var k = 0.0;
                    for ( var j = 0u; j < casterCount; j ++ ) {

                        let o = ${ casters }[ j ];
                        let dv = o.xyz - start;
                        let along = dot( dv, toLight );
                        if ( dot( dv, dv ) - along * along <= o.w * o.w * 1.0001 ) {

                            k += 1.0;

                        }

                    }
                    throughput *= ${ p.casterArea } / max( k, 1.0 );
                    let bounds = ${ p.bounds };
                    ray.origin = start + toLight * ( dot( bounds.xyz - start, toLight ) + bounds.w * 1.01 );
                    ray.direction = - toLight;

                } else {

                    // local lamp: from its position (rectangle / disc: a point on it, emitting along − its normal;
                    // glowing meshes: a triangle by its power, a point on it, emitting to the sides its material has)
                    var x = s0.xyz;
                    var side = vec3f( 0.0 );
                    var meshNormal = vec3f( 0.0 );
                    var meshSide = 0.0;
                    let area = kind == ${ SOURCE_KIND.rect }u || kind == ${ SOURCE_KIND.disc }u;
                    if ( kind == ${ SOURCE_KIND.mesh }u ) {

                        let re = ${ random }( &rng );
                        var lo = 0u;
                        var hi = ${ EMITTERS.count } - 1u;
                        while ( lo < hi ) {

                            let mid = ( lo + hi ) / 2u;
                            if ( ${ emitters }[ mid * 4u + 2u ].w < re ) { lo = mid + 1u; } else { hi = mid; }

                        }
                        let e1 = ${ emitters }[ lo * 4u + 1u ].xyz;
                        let e2 = ${ emitters }[ lo * 4u + 2u ].xyz;
                        var bu = ${ random }( &rng );
                        var bv = ${ random }( &rng );
                        if ( bu + bv > 1.0 ) {

                            bu = 1.0 - bu;
                            bv = 1.0 - bv;

                        }
                        x = ${ emitters }[ lo * 4u ].xyz + e1 * bu + e2 * bv;
                        meshNormal = normalize( cross( e1, e2 ) );
                        meshSide = ${ emitters }[ lo * 4u ].w;
                        // radiance ÷ area density of the pick (luminance of the material's emission / total)
                        throughput *= ${ emitters }[ lo * 4u + 3u ].xyz * ( ${ EMITTERS.total } / max( ${ emitters }[ lo * 4u + 1u ].w, 1e-30 ) );

                    }
                    if ( area ) {

                        let ru = ${ random }( &rng );
                        let rv = ${ random }( &rng );
                        if ( kind == ${ SOURCE_KIND.rect }u ) {

                            x += s2.xyz * ( ru - 0.5 ) + s3.xyz * ( rv - 0.5 );

                        } else {

                            let rr = 0.5 * sqrt( ru );
                            let ra = 6.283185307 * rv;
                            x += s2.xyz * ( rr * cos( ra ) ) + s3.xyz * ( rr * sin( ra ) );

                        }
                        side = - normalize( cross( s2.xyz, s3.xyz ) );

                    }
                    // into the cone around a caster picked by its solid angle from x
                    var total = 0.0;
                    for ( var j = 0u; j < casterCount; j ++ ) {

                        let cj = ${ cone }( j, x, side );
                        total += 1.0 - cj.w;

                    }
                    if ( total <= 0.0 ) {

                        return;

                    }
                    // a spot narrower than the casters: photons over its own cone (else nearly all of them end outside it)
                    let narrow = kind == ${ SOURCE_KIND.spot }u && 1.0 - s3.w < total;
                    let rc = ${ random }( &rng ) * total;
                    var acc = 0.0;
                    var c = vec4f( 0.0, 0.0, 1.0, 1.0 );
                    for ( var j = 0u; j < casterCount; j ++ ) {

                        c = ${ cone }( j, x, side );
                        acc += 1.0 - c.w;
                        if ( rc < acc ) {

                            break;

                        }

                    }
                    if ( narrow ) {

                        c = vec4f( s2.xyz, s3.w );
                        total = 1.0 - s3.w;

                    }
                    let axis = c.xyz;
                    let helper = select( vec3f( 0.0, 1.0, 0.0 ), vec3f( 1.0, 0.0, 0.0 ), abs( axis.y ) > 0.9 );
                    let tx = normalize( cross( helper, axis ) );
                    let ty = cross( axis, tx );
                    let cosT = 1.0 - ${ random }( &rng ) * ( 1.0 - c.w );
                    let sinT = sqrt( max( 0.0, 1.0 - cosT * cosT ) );
                    let phi = 6.283185307 * ${ random }( &rng );
                    let d = normalize( axis * cosT + ( tx * cos( phi ) + ty * sin( phi ) ) * sinT );
                    // density: every cone that contains d (solid angle 2π (1 − cos) each – the 2π is in the weight)
                    var k = 0.0;
                    for ( var j = 0u; j < casterCount; j ++ ) {

                        let cj = ${ cone }( j, x, side );
                        if ( cj.w < 1.0 && dot( d, cj.xyz ) >= cj.w ) {

                            k += 1.0;

                        }

                    }
                    throughput *= 6.283185307 * total / select( max( k, 1.0 ), 1.0, narrow );
                    if ( area ) {

                        throughput *= max( 0.0, dot( d, side ) );

                    } else if ( kind == ${ SOURCE_KIND.mesh }u ) {

                        // the sides the material has (like the path tracer: a one-sided face is not hit from behind –
                        // its back neither glows nor stops the photon)
                        let mc = dot( d, meshNormal );
                        throughput *= select( select( max( 0.0, mc ), max( 0.0, - mc ), meshSide == 1.0 ), abs( mc ), meshSide == 2.0 );

                    } else {

                        throughput *= ${ emission }( source, d );

                    }
                    if ( max( max( throughput.r, throughput.g ), throughput.b ) <= 0.0 ) {

                        return;

                    }
                    ray.origin = x;
                    if ( kind == ${ SOURCE_KIND.mesh }u ) {

                        // off its own triangle
                        ray.origin = ${ offsetRayOriginFunc }( x, d, select( - meshNormal, meshNormal, dot( d, meshNormal ) > 0.0 ) );

                    }
                    ray.direction = d;

                }

                let wavelength = ${ sampleDispersionWavelengthFunc }( ${ random }( &rng ) );
                var dispersed = false;
                var casterFaces = 0u;
                var beamSlot = 0u;
                // opaque area lights: the photon's own lamp (rectangle / disc: its index + 1 in s4.w), the way in from
                // afar for parallel photons
                let ownLamp = select( 0u, u32( s4.w ), kind == ${ SOURCE_KIND.rect }u || kind == ${ SOURCE_KIND.disc }u );
                var lampFrom = select( 0.0, - 3.0e38, kind == ${ SOURCE_KIND.directional }u || kind == ${ SOURCE_KIND.environment }u );

                for ( var bounce = 0u; bounce < 16u; bounce ++ ) {

                    // set to zero explicitly: without it the last round's hit stays in the loop, and only nearer ones count
                    var hit = ${ raycastOutput }();
                    let didHit = ${ raycastFirstHit }( ray, &hit );
                    if ( ${ p.lampCount } > 0u && ${ lampBlocks }( ray.origin, ray.direction, lampFrom, select( 3.0e38, hit.dist, didHit ), select( 0u, ownLamp, bounce == 0u ) ) ) {

                        break;

                    }
                    lampFrom = 0.0;
                    // the way just flown, for the beam kernel: behind a caster – a spot's light also on its way to it –
                    // and through air (a back face ends a way inside the glass)
                    if ( ( casterFaces > 0u || kind == ${ SOURCE_KIND.spot }u || kind == ${ SOURCE_KIND.ies }u ) && ! ( didHit && hit.side < 0.0 ) ) {

                        ${ segment }( globalId.x, beamSlot, ray.origin, ray.origin + ray.direction * select( ${ p.bounds }.w * 4.0, hit.dist, didHit ), throughput );
                        beamSlot ++;

                    }
                    if ( ! didHit ) {

                        break;

                    }
                    let objectInfo = ( *objects )[ hit.objectIndex ];
                    let materialInfo = ( *materials )[ objectInfo.materialIndex ];
                    var vertexData = ${ sampleTrianglePoint }( hit.barycoord, hit.indices.xyz, objectInfo.attributesOffset );
                    vertexData.normal = normalize( transpose( objectInfo.inverseMatrixWorld ) * vec4f( vertexData.normal.xyz, 0.0 ) );
                    vertexData.tangent = vec4f( ( objectInfo.matrixWorld * vec4f( vertexData.tangent.xyz, 0.0 ) ).xyz, vertexData.tangent.w );
                    vertexData.position = ( objectInfo.matrixWorld * vec4f( vertexData.position, 1.0 ) ).xyz;
                    let position = vertexData.position.xyz;

                    // volumes (clouds, splats): their box is stepped over
                    if ( materialInfo.fogVolume == 3 || materialInfo.fogVolume == 6 ) {

                        ray.origin = ${ offsetRayOriginFunc }( position, ray.direction, hit.normal );
                        continue;

                    }
                    var hitRecord = ${ hitRecordStruct }();
                    hitRecord.barycoord = hit.barycoord;
                    hitRecord.objectIndex = i32( hit.objectIndex );
                    hitRecord.normal = hit.normal;
                    hitRecord.side = hit.side;
                    hitRecord.indices = hit.indices.xyz;
                    hitRecord.dist = hit.dist;
                    hitRecord.bounce = bounce;
                    var surface = ${ getSurfaceRecord }( materialInfo, objectInfo.color, vertexData, hitRecord, - ray.direction, 0.0 );
                    if ( ${ random }( &rng ) > surface.opacity ) {

                        ray.origin = ${ offsetRayOriginFunc }( position, ray.direction, hit.normal );
                        continue;

                    }

                    // mirror: reflected (Schlick with the metal's colour; rough ones tilted like glass)
                    if ( ${ CAUSTICS_MIRROR }( materialInfo.metalness, materialInfo.roughness, materialInfo.transmission, materialInfo.matte != 0 ) ) {

                        casterFaces ++;
                        var mn = surface.normal;
                        if ( dot( mn, ray.direction ) > 0.0 ) {

                            mn = - mn;

                        }
                        let mr = surface.roughness * surface.roughness;
                        if ( mr > 1e-4 ) {

                            let z = 1.0 - 2.0 * ${ random }( &rng );
                            let rr = sqrt( max( 0.0, 1.0 - z * z ) );
                            let a = 6.283185307 * ${ random }( &rng );
                            let tilted = normalize( mn + vec3f( rr * cos( a ), rr * sin( a ), z ) * mr );
                            mn = select( mn, tilted, dot( tilted, ray.direction ) < 0.0 );

                        }
                        let cosI = clamp( - dot( ray.direction, mn ), 0.0, 1.0 );
                        throughput *= surface.color + ( vec3f( 1.0 ) - surface.color ) * pow( 1.0 - cosI, 5.0 );
                        let reflected = reflect( ray.direction, mn );
                        if ( max( max( throughput.r, throughput.g ), throughput.b ) < 1e-3 || dot( reflected, hit.normal ) <= 0.0 ) {

                            break;

                        }
                        ray.origin = ${ offsetRayOriginFunc }( position, reflected, hit.normal );
                        ray.direction = reflected;
                        continue;

                    }
                    if ( materialInfo.matte != 0 || surface.transmission <= 0.5 ) {

                        // landed after a caster → into the cell of this point and side (hit.normal faces the photon)
                        if ( casterFaces > 0u ) {

                            ${ deposit }( position, hit.normal, throughput, &rng );

                        }
                        break;

                    }

                    // glass
                    casterFaces ++;
                    if ( ${ applyDispersion }( &surface, wavelength ) && ! dispersed ) {

                        dispersed = true;
                        throughput *= ${ dispersionColorWeightFunc }( wavelength );

                    }
                    // leaving the volume: absorbed over the way inside
                    if ( hit.side < 0.0 && ! surface.thinWall ) {

                        throughput *= ${ transmissionAttenuationFunc }( hit.dist, materialInfo.attenuationColor, materialInfo.attenuationDistance );

                    }

                    var n = surface.normal;
                    if ( dot( n, ray.direction ) > 0.0 ) {

                        n = - n;

                    }
                    let rough = surface.roughness * surface.roughness;
                    if ( rough > 1e-4 ) {

                        let z = 1.0 - 2.0 * ${ random }( &rng );
                        let rr = sqrt( max( 0.0, 1.0 - z * z ) );
                        let a = 6.283185307 * ${ random }( &rng );
                        let tilted = normalize( n + vec3f( rr * cos( a ), rr * sin( a ), z ) * rough );
                        n = select( n, tilted, dot( tilted, ray.direction ) < 0.0 );

                    }

                    var direction = ray.direction;
                    if ( surface.thinWall ) {

                        // thin wall: through unbent (or reflected by Fresnel)
                        let cosI = clamp( - dot( ray.direction, n ), 0.0, 1.0 );
                        let f0 = pow( ( surface.ior - 1.0 ) / ( surface.ior + 1.0 ), 2.0 );
                        let fresnel = f0 + ( 1.0 - f0 ) * pow( 1.0 - cosI, 5.0 );
                        if ( ${ random }( &rng ) < fresnel ) {

                            direction = reflect( ray.direction, n );

                        } else {

                            throughput *= surface.color;

                        }

                    } else {

                        // eta = n1 / n2 across this face
                        let eta = select( max( surface.ior, 1.0 ), 1.0 / max( surface.ior, 1.0 ), hit.side > 0.0 );
                        let cosI = clamp( - dot( ray.direction, n ), 0.0, 1.0 );
                        let sin2T = eta * eta * ( 1.0 - cosI * cosI );
                        var fresnel = 1.0;
                        if ( sin2T < 1.0 ) {

                            let cosT = sqrt( 1.0 - sin2T );
                            let rs = ( eta * cosI - cosT ) / ( eta * cosI + cosT );
                            let rp = ( cosI - eta * cosT ) / ( cosI + eta * cosT );
                            fresnel = 0.5 * ( rs * rs + rp * rp );

                        }
                        if ( ${ random }( &rng ) < fresnel ) {

                            direction = reflect( ray.direction, n );

                        } else {

                            direction = normalize( eta * ray.direction + ( eta * cosI - sqrt( 1.0 - sin2T ) ) * n );
                            throughput *= sqrt( surface.color );   // √ per refraction, like the library's

                        }

                    }
                    if ( max( max( throughput.r, throughput.g ), throughput.b ) < 1e-3 ) {

                        break;

                    }
                    ray.origin = ${ offsetRayOriginFunc }( position, direction, hit.normal );
                    ray.direction = direction;

                }

            }
        `;
        this._fn = shader(depositGrid, noSegment)(p);
        this._beamFn = shader(noDeposit, segment)(p);

        const clear = storage(this.buffer, 'uint', this.slots * 4);
        const cleared = this.slots * 4 + 64;
        this._clearFn = wgslTagFn/* wgsl */`
            fn compute( globalId: vec3u ) -> void {

                let start = globalId.x * 64u;
                for ( var i = 0u; i < 64u; i ++ ) {

                    if ( start + i < ${ cleared }u ) {

                        ${ clear }[ start + i ] = 0u;

                    }

                }

            }
        `({ globalId });
    }

    // scene data changed (or its ray test, the shading model): build the photon kernel anew – in the build context of
    // the path tracer's megakernel (the shading model's functions take their parts from it: contextProxy – bvhData,
    // shadingModel, random …), like pt-guides.js
    _build(pathTracer) {
        const bvhData = pathTracer._bvhData;
        this._bvhData = bvhData;
        this._raycast = bvhData.fns.raycastFirstHit;
        this._shadingModel = pathTracer.getShadingModel();
        this._graphs = this._shadingModel.materialGraphs?.evaluateFn ?? null;   // the traced node graphs (surface record)
        this._envInfo = pathTracer._lightsInfo?.envInfo ?? null;
        this.params.bvhData.value = bvhData;
        this.params.shadingModel.value = this._shadingModel;
        this.params.envInfo.value = this._envInfo;
        const kernelOf = fn => {
            const node = fn.context({ ...(pathTracer._pathTracer?.kernel?.context ?? { bvhData, shadingModel: this._shadingModel }) });
            node.parameters = fn.parameters;
            return node.computeKernel([WORKGROUP, 1, 1]);
        };
        this._kernel = kernelOf(this._fn);
        this.beamKernel = kernelOf(this._beamFn);   // compiled when beams are wanted (pathtracer.js beamSource)
        this._clearKernel ??= this._clearFn.computeKernel([WORKGROUP, 1, 1]);
    }

    /**
     * Set up for this frame: casters (bounding spheres of the glass / mirror objects, per scene version), sources (all
     * lamps, the HDRI), cell size; a change clears the grid. Returns false when there is nothing to trace (no caster,
     * no light).
     * Per source SOURCE_VEC4 vec4:
     *   0: directional: direction to the light, tan of the disc's angular radius – point / spot / IES / rectangle / disc:
     *      position (centre)
     *   1: photon weight (rgb), cdf of the pick
     *   2: spot / IES: axis (towards its target) – rectangle / disc: u (full width); kind (SOURCE_KIND)
     *   3: spot / IES: u of the lamp's frame (like the path tracer's light record), cos of the spot's cone – rectangle /
     *      disc: v (full height)
     *   4: spot / IES: v of the lamp's frame, cos of the inner cone (penumbra) – rectangle / disc: w = its index + 1
     *      among the opaque area lights (0: not opaque)
     * Photon weight = what the source sends per unit of the kernel's geometry, ÷ (pick · Σ estimated flux): directional
     * E, HDRI 1 (its radiance / the library's sampling density in the kernel) – both × Σ caster area / k there; point /
     * spot / IES the intensity, rectangle / disc radiance × area – × 2π Σ (1 − cos) / k and the emission towards the
     * photon (cone, profile, cos at the light) there. The estimated flux only steers the picking (HDRI: its irradiance
     * estimate from the sum of the library's sampling table – firefly-clamp.js EnvironmentSum).
     * @param {object} o { pathTracer (the library's WebGPUPathTracer: scene data, shading model, environment), env
     *   (firefly-clamp.js EnvironmentSum or null), version (scene data / materials / transforms), emitters (emitters.js
     *   EmitterTable – the glowing triangles) }
     */
    prepare({ pathTracer, env, version, emitters }) {
        const bvhData = pathTracer._bvhData, scene = pathTracer.scene;
        if (bvhData !== this._bvhData || bvhData.fns.raycastFirstHit !== this._raycast || pathTracer.getShadingModel() !== this._shadingModel
            || (pathTracer._lightsInfo?.envInfo ?? null) !== this._envInfo
            || (pathTracer.getShadingModel().materialGraphs?.evaluateFn ?? null) !== this._graphs) this._build(pathTracer);
        scene.updateMatrixWorld();
        // casters and the scene's bounds: once per scene version
        if (this._casterKey !== version || version < 0) {
            this._casterKey = version;
            const all = new Box3(), part = new Box3(), spheres = [];
            scene.traverseVisible(o => {
                if (!o.isMesh || !o.geometry) return;
                if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
                const bounds = (o.isInstancedMesh || o.isBatchedMesh) ? (o.boundingBox ?? (o.computeBoundingBox(), o.boundingBox)) : o.geometry.boundingBox;
                part.copy(bounds).applyMatrix4(o.matrixWorld);
                all.union(part);
                const mats = Array.isArray(o.material) ? o.material : [o.material];
                if (mats.some(m => m && ((m.transmission ?? 0) > 0.5 || isMirror(m)))) spheres.push(part.getBoundingSphere(new Sphere()));
            });
            this._spheres = clusterSpheres(spheres.filter(s => s.radius > 0), MAX_CASTERS);
            this._bounds = all.isEmpty() ? null : all.getBoundingSphere(new Sphere());
            const a = this._casters.array, cdf = this._casterCdf.array;
            const areaSum = this._spheres.reduce((t, s) => t + Math.PI * s.radius ** 2, 0);
            let acc = 0;
            this._spheres.forEach((s, i) => {
                a.set([s.center.x, s.center.y, s.center.z, s.radius], i * 4);
                acc += Math.PI * s.radius ** 2;
                cdf[i] = i === this._spheres.length - 1 ? 2 : acc / areaSum;
            });
            this._areaSum = areaSum;
            this._casters.needsUpdate = this._casterCdf.needsUpdate = true;
        }
        const spheres = this._spheres;
        if (!spheres.length || !this._bounds) return false;
        const areaSum = this._areaSum;
        // solid angle 2π Σ (1 − cos) of the cones from x around the casters; facing: only the side a surface emits to
        const coneSum = (x, facing = null) => spheres.reduce((t, s) => {
            const dv = s.center.clone().sub(x), d = dv.length();
            if (d <= s.radius * 1.0001) return t + 4 * Math.PI;
            const omega = 2 * Math.PI * (1 - Math.sqrt(1 - (s.radius / d) ** 2));
            return t + omega * (facing ? Math.min(1, Math.max(0, dv.dot(facing) / d + s.radius / d)) : 1);
        }, 0);

        const sources = [];
        const lamps = [], opaque = [];
        scene.traverseVisible(o => {
            if (o.isLight && o.intensity > 0 && (o.isDirectionalLight || o.isPointLight || o.isSpotLight || o.isRectAreaLight)) lamps.push(o);
            if (o.isRectAreaLight && o.userData?.rindr?.opaque && opaque.length < MAX_LAMPS) opaque.push(o);
        });
        // the opaque area lights (like the sources' frame: u, v full width / height, emitting along − (u × v))
        const lampFrame = o => {
            const q = o.getWorldQuaternion(new Quaternion());
            return { u: new Vector3(o.width, 0, 0).applyQuaternion(q), v: new Vector3(0, o.height, 0).applyQuaternion(q) };
        };
        const lampArray = this._lamps.array;
        const lampSig = opaque.map((o, i) => {
            const c = new Vector3().setFromMatrixPosition(o.matrixWorld), { u, v } = lampFrame(o);
            const row = [c.x, c.y, c.z, o.isCircular ? 1 : 0, u.x, u.y, u.z, 0, v.x, v.y, v.z, 0];
            lampArray.set(row, i * 12);
            return row;
        });
        for (const o of lamps) {
            const color = new Vector3(o.color.r, o.color.g, o.color.b).multiplyScalar(o.intensity);
            const position = new Vector3().setFromMatrixPosition(o.matrixWorld);
            if (o.isDirectionalLight) {
                o.target.updateMatrixWorld();
                const dir = position.sub(new Vector3().setFromMatrixPosition(o.target.matrixWorld)).normalize();
                sources.push({ kind: SOURCE_KIND.directional, dir, weight: color, flux: luminance(color) * areaSum, radius: 0 });
                continue;
            }
            if (o.isRectAreaLight) {
                // like the path tracer's light record: u, v = width, height along the lamp's x, y; emits along − (u × v)
                const { u, v } = lampFrame(o);
                const area = u.clone().cross(v).length() * (o.isCircular ? Math.PI / 4 : 1);
                if (!(area > 0)) continue;
                const facing = u.clone().cross(v).normalize().negate();
                sources.push({ kind: o.isCircular ? SOURCE_KIND.disc : SOURCE_KIND.rect, dir: position, weight: color.clone().multiplyScalar(area),
                    flux: luminance(color) * area * coneSum(position, facing), axis: u, u: v, cone: 0, penumbra: opaque.indexOf(o) + 1 });
                continue;
            }
            const source = { kind: SOURCE_KIND.point, dir: position, weight: color, flux: luminance(color) * coneSum(position),
                axis: new Vector3(0, -1, 0), u: new Vector3(1, 0, 0), v: new Vector3(0, 1, 0), cone: 0, penumbra: 0, ies: null };
            if (o.isSpotLight) {
                // the lamp's frame like the path tracer's light record (lookAt from the lamp to its target, world up)
                o.target.updateMatrixWorld();
                const target = new Vector3().setFromMatrixPosition(o.target.matrixWorld);
                const q = new Quaternion().setFromRotationMatrix(new Matrix4().lookAt(position, target, UP));
                source.u.set(1, 0, 0).applyQuaternion(q);
                source.v.set(0, 1, 0).applyQuaternion(q);
                source.axis.copy(target).sub(position).normalize();
                if (o.iesMap?.image?.data) { source.kind = SOURCE_KIND.ies; source.ies = o.iesMap; }
                else {
                    source.kind = SOURCE_KIND.spot; source.cone = Math.cos(o.angle); source.penumbra = Math.cos(o.angle * (1 - o.penumbra));
                    source.flux = luminance(color) * Math.min(coneSum(position), 2 * Math.PI * (1 - source.cone));   // (narrow, see the kernel)
                }
            }
            sources.push(source);
        }
        // the glowing meshes: one source over all their triangles (flux estimate per mesh: power × the casters' solid
        // angle from its centre × ½ – the mean |cos| towards them)
        let glowing = null;
        if (emitters?.info) {
            const flux = emitters.info.meshes.reduce((t, m) => t + m.power * coneSum(m.center), 0) * 0.5;
            glowing = { kind: SOURCE_KIND.mesh, dir: new Vector3(), weight: new Vector3(1, 1, 1), flux, u: new Vector3(), penumbra: 0,
                cone: emitters.info.count, glowId: emitters.id };
            if (flux > 0) sources.push(glowing);
        }
        // the HDRI: sampled in the kernel by the library's table (turned and scaled like the environment); its flux
        // estimated from the table's sum (∫ luminance dΩ ≈ 4 × the library's irradiance estimate) × Σ caster area
        let environment = null;
        const envInfo = this._envInfo, intensity = envInfo?.intensityNode.value ?? 0;
        const image = env?.map && env.map === envInfo?.mapNode.value ? env.map.image : null;
        if (image?.width && image.height && env.value > 0 && intensity > 0) {
            const flux = 4 * intensity * Math.PI * Math.PI * env.value / (2 * image.width * image.height) * areaSum;
            environment = { kind: SOURCE_KIND.environment, dir: new Vector3(), weight: new Vector3(1, 1, 1), flux,
                envId: `${env.map.uuid}:${env.map.version}:${envInfo.rotationNode.value.elements.join(':')}` };
            sources.push(environment);
        }
        sources.sort((a, b) => b.flux - a.flux);
        sources.length = Math.min(sources.length, MAX_SOURCES);
        CAUSTICS.env.value = environment && sources.includes(environment) ? 1 : 0;
        CAUSTICS.emitters.value = glowing && sources.includes(glowing) ? 1 : 0;
        // pick ∝ estimated flux; weight ÷ (pick · Σ) – every photon carries about 1 (FIXED units)
        const sum = sources.reduce((t, l) => t + l.flux, 0);
        if (!(sum > 0)) return false;
        const a = this._sources.array, V = SOURCE_VEC4 * 4;
        let cdf = 0;
        sources.forEach((l, i) => {
            const pick = l.flux / sum, w = l.weight.clone().divideScalar(pick * sum);
            cdf += pick;
            a.set([l.dir.x, l.dir.y, l.dir.z, l.kind === SOURCE_KIND.directional ? Math.tan(l.radius) : 0], i * V);
            a.set([w.x, w.y, w.z, i === sources.length - 1 ? 2 : cdf], i * V + 4);
            const axis = l.axis ?? UP, u = l.u ?? UP, v = l.v ?? UP;
            a.set([axis.x, axis.y, axis.z, l.kind], i * V + 8);
            a.set([u.x, u.y, u.z, l.cone ?? 0], i * V + 12);
            a.set([v.x, v.y, v.z, l.penumbra ?? 0], i * V + 16);
        });
        const p = this.params;
        p.sourceCount.value = sources.length;
        p.casterCount.value = spheres.length;
        p.casterArea.value = areaSum;
        p.lampCount.value = opaque.length;
        p.bounds.value.set(this._bounds.center.x, this._bounds.center.y, this._bounds.center.z, this._bounds.radius);
        // cell side: the lit area behind the casters (~3 × their cross-sections) at the table's occupancy
        const side = Math.sqrt(3 * areaSum / (this.slots * this.occupancy)) * this.grow;
        const sig = [version, spheres.map(s => [s.center.toArray(), s.radius]), sources.map(l => [l.kind, l.dir.toArray(), l.weight.toArray(), l.flux,
            l.radius ?? 0, l.axis?.toArray() ?? 0, l.u?.toArray() ?? 0, l.v?.toArray() ?? 0, l.cone ?? 0, l.penumbra ?? 0,
            l.ies ? `${l.ies.uuid}:${l.ies.version}` : 0, l.envId ?? 0, l.glowId ?? 0]), lampSig].flat(4).join(',');
        if (sig !== this.signature) {
            this.signature = sig;
            this.beamVersion++;
            this.photons = 0;
            this._needsClear = true;
            this._sources.needsUpdate = true;
            this._lamps.needsUpdate = true;
            sources.forEach((l, i) => { if (l.ies) profileTable(l.ies, this._profiles.array, i * PROFILE_THETA * PROFILE_PHI); });
            if (sources.some(l => l.ies)) this._profiles.needsUpdate = true;
        }
        if (this._regrow) {   // the same light in larger cells: the photons again, the picture's samples stay
            this._regrow = false;
            this.photons = 0;
            this._needsClear = true;
        }
        this._sum = sum;
        this._cellArea = side * side;
        const c = spheres[0].center;
        CAUSTICS.cell.value.set(c.x, c.y, c.z, side);
        CAUSTICS.mask.value = this.slots - 1;
        CAUSTICS.grid.value = this.buffer;
        return true;
    }

    /** GPU time of the last photon dispatch → batch size for `budgetMs` (pathtracer.js) */
    adapt(ms, budgetMs) {
        const f = Math.min(Math.max(budgetMs / ms, 0.5), 2);
        this.batch = Math.round(Math.min(Math.max(this.batch * f, this._batchRange[0]), this._batchRange[1]));
    }

    /** trace `count` photons (one dispatch; first clears the grid if needed) and update the normalisation */
    trace(renderer, count) {
        if (this._needsClear) {
            this._needsClear = false;
            this._run++;
            renderer.compute(this._clearKernel, [Math.ceil((this.slots * 4 + 64) / 64 / WORKGROUP), 1, 1]);
        }
        const p = this.params;
        p.count.value = count;
        p.seed.value = (p.seed.value + 1) >>> 0;
        renderer.compute(this._kernel, [Math.ceil(count / WORKGROUP), 1, 1]);
        this.photons += count;
        // irradiance per grid unit: flux per photon (Σ luminance of the sources' flux / photons) / FIXED / cell face
        CAUSTICS.table.value.x = this._sum / (this.photons * FIXED * this._cellArea);
        this._checkFill(renderer);
    }

    // Cells in use, read back now and then: light scattered over far more than the area behind the casters (large walls,
    // a bright HDRI) fills the table, photons without a slot are lost – the light turns blotchy, more with every photon.
    // Before that: cells of twice the side and the photons once more.
    _checkFill(renderer) {
        if (this._reading) return;
        const run = this._run;
        this._reading = renderer.getArrayBufferAsync(this.buffer, null, this.slots * 16, 4).then(data => {
            const fill = new Uint32Array(data)[0] / this.slots;
            if (run !== this._run || this._regrow || fill <= FILL_MAX) return;
            this.grow *= 2;
            this._regrow = true;
            debugLog(`[Caustics] ${(fill * 100).toFixed(0)} % of the cells in use after ${(this.photons / 1e6).toFixed(0)} million photons – cells × ${this.grow}`);
        }).catch(() => {}).finally(() => { this._reading = null; });
    }

    /** the table's fill known for all photons traced so far – prepare() says whether they start over in larger cells */
    async checkedFill(renderer) {
        await this._reading;
        this._checkFill(renderer);
        await this._reading;
    }

    /** the ways of `beamPhotons` new photons through the air (light-beams.js) */
    traceBeams(renderer) {
        const p = this.params;
        p.count.value = this.beamPhotons;
        p.seed.value = (p.seed.value + 1) >>> 0;
        renderer.compute(this.beamKernel, [Math.ceil(this.beamPhotons / WORKGROUP), 1, 1]);
    }

    /** flux of a photon of weight 1 in a beam batch */
    get beamFlux() { return this._sum / this.beamPhotons; }

    get beamBounds() { return this._bounds; }

    /** the two compute nodes – for compiling them asynchronously before the first trace */
    get kernels() {
        return [this._clearKernel, this._kernel];
    }

    dispose() {
        for (const b of [this.buffer, this.beamBuffer, this._sources, this._profiles, this._casters, this._casterCdf, this._lamps]) b.dispose?.();
        CAUSTICS.on.value = 0;
    }
}
