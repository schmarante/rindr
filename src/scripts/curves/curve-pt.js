// Path tracer side of hair (curves/, Vite patch rindr-curves): which piece a ray leaves. Set by RINDR's surface record
// at every surface hit (pt-shading.js – object index + 1 and the piece's two points; zero for other surfaces and, as the
// private variable starts, for camera rays), read by the ray
// test: that piece and its neighbours on the same hair (sharing a point) are passed – no self-hit – while every other
// fibre is hit, from inside too (overlapping or touching hairs; files that write each hair as overlapping segments get
// them back as the separate fibres a renderer sees there). Before, every cylinder containing the ray's origin was
// passed: light went through all overlapping copies at once – blond hair came out pale.
import { uvec4 } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';

export const CURVE_SKIP = uvec4(0, 0, 0, 0).toVar('rindr_curveSkip');

/**
 * The radius of a piece of hair (the mean of uv.x at its two points) – read straight from the ray test's packed vertex
 * data (only that word, not the whole vertex: every piece the traversal reaches asks). `bvhData`: the path tracer's
 * PathtracerBVHComputeData after its update (attribute layout known); no uv in the scene: 0 (no hair either).
 */
export function curveRadiusFn(bvhData) {
    const layout = bvhData.attributeLayout;
    const uv = layout?.members.find(m => m.name === 'uv');
    if (!uv) return wgslTagFn/* wgsl */`
        fn rindrCurveRadius( i0: u32, i1: u32, attributesOffset: u32 ) -> f32 {

            return 0.0;

        }
    `;
    return wgslTagFn/* wgsl */`
        fn rindrCurveRadius( i0: u32, i1: u32, attributesOffset: u32 ) -> f32 {

            let r0 = bitcast<f32>( ${ bvhData.storage.geometry }[ attributesOffset + i0 * ${ layout.stride }u + ${ uv.offset }u ] );
            let r1 = bitcast<f32>( ${ bvhData.storage.geometry }[ attributesOffset + i1 * ${ layout.stride }u + ${ uv.offset }u ] );
            return 0.5 * ( r0 + r1 );

        }
    `;
}
