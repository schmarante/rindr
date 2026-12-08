// Code regions of the kernel's WGSL templates by RINDR's kernel features (kernel-features.js), the library's way
// (three-gpu-pathtracer 0.0.29+ ifFeature): RINDR's shading model (pt-shading.js) reports our features to the library
// as RINDR_<NAME>, a patch's code is in or out per kernel build, and the library rebuilds its kernels when the set
// changes.
import { wgslTagCode } from 'three-mesh-bvh/webgpu';

/** the name a RINDR kernel feature has among the library's features */
export const rindrFeatureName = name => `RINDR_${name.toUpperCase()}`;

/**
 * A code region of a kernel template kept when one of the features (comma separated) is used – as the library's
 * ifFeature, for RINDR's features (negate: kept when none is). Without a shading model in the build context (a kernel
 * of our own): kept.
 */
export const rindrFeature = (names, negate = false) => (tokens, ...args) => {
    const code = wgslTagCode(tokens, ...args);
    const list = names.split(',');
    return builder => {
        const features = builder.getContext().shadingModel?.features;
        const on = !features || list.some(name => features.isUsed(rindrFeatureName(name)));
        return on !== negate ? code : '';
    };
};

/**
 * WGSL text by one of the library's own features (e.g. 'TRANSMISSION' – variables it declares only then): `yes` when
 * the shading model uses it, else `no`. Without a shading model in the build context: `yes`.
 */
export const libFeature = (feature, yes, no = '') => builder => {
    const features = builder.getContext().shadingModel?.features;
    return !features || features.isUsed(feature) ? yes : no;
};
