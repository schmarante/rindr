// The photons of the light spots under glass (ground-caustics.js), loaded on demand: rays of the lamps through the
// glass' own triangles (three-mesh-bvh on the graphics card) down to the ground plane, counted per texel of a map there.
//
// Each photon has a budget of BVH nodes, as an invalid or very long ray would hold up the graphics card (a frame that
// takes too long ends the browser's GPU process); used up → the photon is dropped.
import * as THREE from 'three/webgpu';
import { globalId, storage, textureStore, uniform, wgsl } from 'three/tsl';
import { BVHComputeData, wgslTagFn, rayStruct, rayIntersectionResultStruct, bvhNodeStruct, bvhNodeBoundsStruct, intersectRayTriangle } from 'three-mesh-bvh/webgpu';
import { rayBoundsDistance } from 'three-mesh-bvh/src/webgpu/shapecastFns/rayShapecastUtils.js';

const NODES = 1500, SURFACES = 10, PARTS = 4;   // PARTS: submissions per lamp (short ones keep a weak graphics card responsive)
const COUNTERS = 5;    // per texel: light rgb, light the glass took away, cover by the glass
const UNIT = 65536;    // fixed point of the counters

const STATE = wgsl(/* wgsl */`
var<private> rindrGcNodes: u32;
var<private> rindrGcScale: f32;
`);

/**
 * @param {THREE.Mesh[]} meshes  the glass
 * @param {(mesh: THREE.Mesh) => { ior: number, density: number[], color: number[] }} glassOf  density: absorption per world unit
 * @param {{ size: number, side: number }} o  texels and photons per side
 */
export async function buildGroundCaustics(meshes, glassOf, { size, side }) {
    const data = new BVHComputeData(meshes, { attributes: { position: 'vec4f', normal: 'oct16' } });
    await data.update();
    const infos = data.getAllObjectInfo(), values = new Float32Array(Math.max(infos.length, 1) * 8);
    const glass = storage(new THREE.StorageBufferAttribute(values, 4), 'vec4').toReadOnly();
    const counts = storage(new THREE.StorageBufferAttribute(new Uint32Array(size * size * COUNTERS), 1), 'uint').toAtomic();
    const map = new THREE.StorageTexture(size, size);
    map.type = THREE.HalfFloatType;
    map.minFilter = map.magFilter = THREE.LinearFilter;
    map.generateMipmaps = false;
    const u = {
        center: uniform(new THREE.Vector3()), radius: uniform(1), light: uniform(new THREE.Vector3(0, -1, 0)),   // direction the light travels
        across: uniform(new THREE.Vector3(1, 0, 0)), up: uniform(new THREE.Vector3(0, 0, 1)),
        ground: uniform(0), rect: uniform(new THREE.Vector4(0, 0, 1, 1)),   // of the map: min x, min z, width, depth
        row: uniform(0, 'uint'),
        gain: uniform(1), share: uniform(1),   // one photon per texel → light relative to this lamp's; its share of all light on the ground
    };
    const { objects } = data.storage, { sampleTrianglePoint, getTriangleIndices, getVertexPosition } = data.fns;
    // (the library's raycastFirstHit with the budget)
    const cast = data.getShapecastFn({
        name: 'rindrGcCast', shapeStruct: rayStruct, resultStruct: rayIntersectionResultStruct,
        boundsOrderFn: wgslTagFn/* wgsl */`
            fn rindrGcOrder( ray: ${ rayStruct }, splitAxis: u32, node: ${ bvhNodeStruct } ) -> bool {

                return ray.direction[ splitAxis ] >= 0.0;

            }
        `,
        intersectsBoundsFn: wgslTagFn/* wgsl */`
            ${ [STATE] }
            fn rindrGcBounds( ray: ${ rayStruct }, bounds: ${ bvhNodeBoundsStruct }, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> u32 {

                rindrGcNodes ++;
                if ( rindrGcNodes > ${ NODES }u ) {

                    return 0u;

                }
                let dist = ${ rayBoundsDistance }( ray, bounds ) * rindrGcScale;
                return select( 0u, 1u, dist >= 0.0 && ( ! result.didHit || dist < result.dist ) );

            }
        `,
        intersectRangeFn: wgslTagFn/* wgsl */`
            ${ [STATE] }
            fn rindrGcRange( ray: ${ rayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ rayIntersectionResultStruct }> ) -> bool {

                var didHit = false;
                for ( var ti = offset; ti < offset + count; ti ++ ) {

                    let indices = ${ getTriangleIndices }( ti, indexOffset );
                    var tri = ${ intersectRayTriangle }( ray, ${ getVertexPosition }( indices.x, attributesOffset ), ${ getVertexPosition }( indices.y, attributesOffset ), ${ getVertexPosition }( indices.z, attributesOffset ), 0.0 );
                    tri.dist *= rindrGcScale;
                    if ( tri.didHit && ( ! result.didHit || tri.dist < result.dist ) ) {

                        result.didHit = true;
                        result.dist = tri.dist;
                        result.side = tri.side;
                        result.barycoord = tri.barycoord;
                        result.indices = vec4u( indices, ti );
                        didHit = true;

                    }

                }
                return didHit;

            }
        `,
        transformShapeFn: wgslTagFn/* wgsl */`
            ${ [STATE] }
            fn rindrGcLocal( ray: ptr<function, ${ rayStruct }>, objectIndex: u32 ) -> bool {

                let toLocal = ${ objects }[ objectIndex ].inverseMatrixWorld;
                ray.origin = ( toLocal * vec4f( ray.origin, 1.0 ) ).xyz;
                ray.direction = ( toLocal * vec4f( ray.direction, 0.0 ) ).xyz;
                let len = length( ray.direction );
                ray.direction /= len;
                rindrGcScale = 1.0 / len;
                return true;

            }
        `,
        transformResultFn: wgslTagFn/* wgsl */`
            fn rindrGcObject( hit: ptr<function, ${ rayIntersectionResultStruct }>, objectIndex: u32 ) -> void {

                hit.objectIndex = objectIndex;

            }
        `,
        resetShapeFn: wgslTagFn/* wgsl */`
            ${ [STATE] }
            fn rindrGcWorld( objectIndex: u32 ) -> void {

                rindrGcScale = 1.0;

            }
        `,
    });
    const slotOf = wgslTagFn/* wgsl */`
        fn rindrGcSlot( p: vec3f ) -> i32 {

            let cell = ( p.xz - ${ u.rect }.xy ) / ${ u.rect }.zw * ${ size }.0;
            if ( any( cell < vec2f( 0.0 ) ) || any( cell >= vec2f( ${ size }.0 ) ) ) {

                return -1;

            }
            return ( i32( cell.y ) * ${ size } + i32( cell.x ) ) * ${ COUNTERS };

        }
    `;
    const photons = wgslTagFn/* wgsl */`
        ${ [STATE] }
        fn rindrGcPhotons( global: vec3u ) -> void {

            let id = global + vec3u( 0u, ${ u.row }, 0u );
            if ( id.x >= ${ side }u || id.y >= ${ side }u ) {

                return;

            }
            // an even grid across the light, each photon somewhere in its cell
            let index = f32( id.y * ${ side }u + id.x );
            let within = fract( vec2f( index * 0.7548777, index * 0.5698403 ) );
            let at = ( ( vec2f( id.xy ) + within ) / ${ side }.0 * 2.0 - 1.0 ) * ${ u.radius };
            let far = ${ u.radius } * 2.0;
            var ray: ${ rayStruct };
            ray.origin = ${ u.center } - ${ u.light } * far + ${ u.across } * at.x + ${ u.up } * at.y;
            ray.direction = ${ u.light };
            ray.maxDist = 0.0;
            rindrGcNodes = 0u;
            rindrGcScale = 1.0;
            let straight = ray.origin + ray.direction * ( ( ${ u.ground } - ray.origin.y ) / ray.direction.y );
            let step = ${ u.radius } * 2e-5;
            let slack = ${ u.radius } * 1e-3;   // (glass stands on the ground: its underside is not below it)
            var light = vec3f( 1.0 );
            var inside = -1;   // the object the photon is in
            var touched = false;
            var seed = ( id.y * ${ side }u + id.x ) * 1664525u + 1013904223u;
            for ( var i = 0u; i < ${ SURFACES }u; i ++ ) {

                let bits = bitcast<vec3u>( ray.direction ) & vec3u( 0x7f800000u );
                if ( any( bits == vec3u( 0x7f800000u ) ) ) {

                    return;

                }
                var hit: ${ rayIntersectionResultStruct };
                hit.didHit = false;   // (inside a loop the declaration does not clear it: the last distance hid everything beyond)
                let found = ${ cast }( ray, &hit );
                if ( rindrGcNodes > ${ NODES }u ) {

                    return;

                }
                if ( ! found ) {

                    break;

                }
                // (what lies below the ground plane is not on the way)
                if ( inside < 0 && ray.origin.y + ray.direction.y * hit.dist < ${ u.ground } - slack ) {

                    break;

                }
                if ( ! touched ) {

                    // the light missing where the photon would have gone
                    let slot = ${ slotOf }( straight );
                    if ( slot >= 0 ) {

                        atomicAdd( &${ counts }[ slot + 3 ], u32( ${ u.gain } * ${ u.share } * ${ UNIT }.0 + 0.5 ) );
                        atomicAdd( &${ counts }[ slot + 4 ], u32( ${ u.gain } * ${ UNIT }.0 + 0.5 ) );

                    }

                }
                touched = true;
                let object = ${ objects }[ hit.objectIndex ];
                let point = ${ sampleTrianglePoint }( hit.barycoord, hit.indices.xyz, object.attributesOffset );
                let normal = normalize( ( transpose( object.inverseMatrixWorld ) * vec4f( point.normal.xyz, 0.0 ) ).xyz );
                let absorb = ${ glass }[ hit.objectIndex * 2u ];
                let tint = ${ glass }[ hit.objectIndex * 2u + 1u ].rgb;
                let front = hit.side > 0.0;
                if ( ! front && inside == i32( hit.objectIndex ) ) {

                    light *= exp( absorb.yzw * hit.dist );

                }
                let n = select( - normal, normal, front );
                let eta = select( absorb.x, 1.0 / absorb.x, front );
                let cosIn = clamp( - dot( ray.direction, n ), 0.0, 1.0 );
                let sin2 = eta * eta * ( 1.0 - cosIn * cosIn );
                ray.origin += ray.direction * hit.dist;
                let cosOut = sqrt( max( 1.0 - sin2, 0.0 ) );
                let rs = ( eta * cosIn - cosOut ) / ( eta * cosIn + cosOut );
                let rp = ( cosIn - eta * cosOut ) / ( cosIn + eta * cosOut );
                // mirrored or let through, by chance (the light mirrored by a hollow glass' walls draws the bright lines)
                seed = seed * 747796405u + 2891336453u;
                let word = ( ( seed >> ( ( seed >> 28u ) + 4u ) ) ^ seed ) * 277803737u;
                let chance = f32( ( ( word >> 22u ) ^ word ) >> 8u ) / 16777216.0;
                if ( sin2 >= 1.0 || chance < 0.5 * ( rs * rs + rp * rp ) ) {

                    ray.direction = normalize( reflect( ray.direction, n ) );

                } else {

                    if ( front ) {

                        light *= tint;
                        inside = i32( hit.objectIndex );

                    } else {

                        inside = -1;

                    }
                    ray.direction = normalize( eta * ray.direction + ( eta * cosIn - cosOut ) * n );

                }
                ray.origin += ray.direction * step;

            }
            if ( ! touched || inside >= 0 || ray.direction.y > -1e-3 || ray.origin.y < ${ u.ground } - slack ) {

                return;

            }
            let p = ray.origin + ray.direction * max( ( ${ u.ground } - ray.origin.y ) / ray.direction.y, 0.0 );
            let slot = ${ slotOf }( p );
            if ( slot < 0 ) {

                return;

            }
            let amount = vec3u( light * ${ u.gain } * ${ u.share } * ${ UNIT }.0 + 0.5 );
            atomicAdd( &${ counts }[ slot ], amount.x );
            atomicAdd( &${ counts }[ slot + 1 ], amount.y );
            atomicAdd( &${ counts }[ slot + 2 ], amount.z );

        }
    `;
    // the counters → the map, softened (5 × 5) and faded towards its rim
    const develop = wgslTagFn/* wgsl */`
        fn rindrGcDevelop( id: vec3u ) -> void {

            if ( id.x >= ${ size }u || id.y >= ${ size }u ) {

                return;

            }
            var weights = array<f32, 5>( 1.0, 4.0, 6.0, 4.0, 1.0 );
            var sum = vec3f( 0.0 );
            var taken = vec2f( 0.0 );
            for ( var y = 0i; y < 5i; y ++ ) {

                for ( var x = 0i; x < 5i; x ++ ) {

                    let c = vec2i( id.xy ) + vec2i( x, y ) - 2i;
                    if ( any( c < vec2i( 0i ) ) || any( c >= vec2i( ${ size }i ) ) ) {

                        continue;

                    }
                    let slot = u32( c.y * ${ size }i + c.x ) * ${ COUNTERS }u;
                    taken += vec2f( f32( atomicLoad( &${ counts }[ slot + 3u ] ) ), f32( atomicLoad( &${ counts }[ slot + 4u ] ) ) ) * weights[ x ] * weights[ y ];
                    sum += vec3f( f32( atomicLoad( &${ counts }[ slot ] ) ), f32( atomicLoad( &${ counts }[ slot + 1u ] ) ), f32( atomicLoad( &${ counts }[ slot + 2u ] ) ) ) * weights[ x ] * weights[ y ];

                }

            }
            let uv = ( vec2f( id.xy ) + 0.5 ) / ${ size }.0;
            let edge = min( min( uv.x, uv.y ), min( 1.0 - uv.x, 1.0 - uv.y ) );
            let scale = smoothstep( 0.0, 0.1, edge ) / ( 256.0 * ${ UNIT }.0 );
            // rgb: light on the ground (1 = nothing in the way); a: 1 where glass is in the way, with two texels around it
            textureStore( ${ textureStore(map).toWriteOnly() }, id.xy, vec4f( 1.0 + ( sum - taken.x ) * scale, select( 0.0, 1.0, taken.y * scale > 0.002 ) ) );

        }
    `;
    const clear = wgslTagFn/* wgsl */`
        fn rindrGcClear( id: vec3u ) -> void {

            if ( id.x < ${ size * size * COUNTERS }u ) {

                atomicStore( &${ counts }[ id.x ], 0u );

            }

        }
    `;
    const kernels = [clear(globalId).computeKernel([64, 1, 1]), photons(globalId).computeKernel([8, 8, 1]), develop(globalId).computeKernel([8, 8, 1])];
    return {
        map, uniforms: u,
        /** materials and transforms as they are now */
        refresh() {
            data.updateTransforms();
            infos.forEach(({ object, objectIndex }) => { const g = glassOf(object); values.set([g.ior, ...g.density, ...g.color, 0], objectIndex * 8); });
            glass.value.needsUpdate = true;
        },
        /** @param {object[]} lamps  their uniforms (light, across, up, gain, share), one pass each */
        run(renderer, lamps) {
            renderer.compute(kernels[0], [Math.ceil(size * size * COUNTERS / 64), 1, 1]);
            for (const lamp of lamps) {
                for (const [key, value] of Object.entries(lamp)) { if (value.isVector3) u[key].value.copy(value); else u[key].value = value; }
                const rows = Math.ceil(side / 8 / PARTS);
                for (let part = 0; part < PARTS; part++) {
                    u.row.value = part * rows * 8;
                    renderer.compute(kernels[1], [Math.ceil(side / 8), rows, 1]);
                }
            }
            renderer.compute(kernels[2], [Math.ceil(size / 8), Math.ceil(size / 8), 1]);
        },
        dispose() {
            data.dispose();
            map.dispose();
            for (const k of kernels) k.dispose();
            glass.value.dispose?.();
            counts.value.dispose?.();
        },
    };
}
