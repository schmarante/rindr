// Tags for the kernel's WGSL templates that keep the code of the features that are on (kernel-features.js).
// rindrFeature: the library's way (three-gpu-pathtracer 0.0.29+ ifFeature) – RINDR's shading model (pt-shading.js)
// reports our features to the library as RINDR_<NAME>, a patch's code is in or out per kernel build, and the library
// rebuilds its kernels when the set changes. featureTag: the template-wide way of 0.0.28 times (until every patch uses
// rindrFeature).
import { wgslTagFn, wgslTagCode } from 'three-mesh-bvh/webgpu';
import { kernelFeatures } from './kernel-features.js';

const MARKER = /\/\*@(?:if:([\w,]+)|(else)|endif)\*\//g;

/**
 * A tag for WGSL templates (in place of wgslTagFn) that keeps the code of the features that are on: marked regions
 * of the template's text are dropped, with the values (${ … }) inside them. Regions nest.
 */
export function featureTag(features = kernelFeatures.current) {
    return (tokens, ...args) => {
        const outTokens = [''], outArgs = [];
        const stack = [];   // per open region: is its current branch kept
        const kept = () => stack.every(Boolean);
        for (let i = 0; i < tokens.length; i++) {
            const token = tokens[i];
            let last = 0;
            MARKER.lastIndex = 0;
            for (let m; (m = MARKER.exec(token));) {
                if (kept()) outTokens[outTokens.length - 1] += token.slice(last, m.index);
                if (m[1]) stack.push(m[1].split(',').some(f => features.has(f)));
                else if (m[2]) stack[stack.length - 1] = !stack[stack.length - 1];
                else stack.pop();
                last = MARKER.lastIndex;
            }
            if (kept()) outTokens[outTokens.length - 1] += token.slice(last);
            if (i < args.length && kept()) {
                outArgs.push(args[i]);
                outTokens.push('');
            }
        }
        if (stack.length) throw new Error(`kernel features: ${stack.length} region(s) not closed`);
        return wgslTagFn(outTokens, ...outArgs);
    };
}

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
