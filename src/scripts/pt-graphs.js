// Node graphs in the path tracer. three-gpu-pathtracer can trace a node material's TSL graphs itself – per hit, in its
// kernels (the shading model's materialGraphOutputs: colorNode, roughnessNode … → fields of the surface record). RINDR's
// graphs (material-graph.js) are baked into maps, which the raster view and the path tracer both read. This module hands
// the inputs the library can take over as TSL instead (graph-apply.js → material.userData.ptGraph), evaluated over the
// hit's UVs exactly where the baked map would be read (evaluateGraph `traced`); RINDR's shading model (pt-shading.js)
// shows the library only these nodes (graphSource – the raster nodes of RINDR's special materials stay out) and hides
// the baked maps of these inputs in the stand-in (pt-stand-in.js).
//
// OFF by default (URL ?ptgraphs=1 switches it on): measured against the baked maps (notes/pathtracer.md "Node graphs in the path tracer")
// the pictures are the same, values stay live, but every sample evaluates the graph again at every hit and every output
// separately – 25–75 % fewer samples per second (marble a quarter), the megakernel grows with every graph (the sample
// scene 169 → 288 KB WGSL, first sample ~2× later), and every change of structure – a link, a picture loaded – compiles
// the kernels anew (seconds) where a bake takes ~0.1 s.
//
// Never traced (the library has no way for them): relief / normal (a height becomes a normal map – needs neighbouring
// values), alpha (cut-out: the ray tests read the map, the graph only reaches the surface record), anisotropy, coat
// colour / IOR / darkening, transmission colour / depth (RINDR's own fields), sheen (fuzz weight from the map), grass
// masks, displacement (CPU), and every input whose nodes need screen derivatives for their result (height → normal).
//
// Values stay live: a changed value gives a new TSL tree of the same shape – its uniform values are copied into the
// tree the kernel was built with (adoptValues) and that tree stays, so the library sees the same nodes and does not
// rebuild its kernels (the graph uniforms are read per dispatch); only a changed structure compiles anew.
import { float, vec4 } from 'three/tsl';
import { uniformConstants } from './material-graph.js';

// graph inputs → the node material property the library traces (its GLTFShadingModel.materialGraphOutputs)
export const TRACED_INPUTS = {
    color: 'colorNode',
    metalness: 'metalnessNode',
    roughness: 'roughnessNode',
    diffuseRoughness: 'diffuseRoughnessNode',
    specularIntensity: 'specularIntensityNode',
    specularColor: 'specularColorNode',
    clearcoat: 'clearcoatNode',
    clearcoatRoughness: 'clearcoatRoughnessNode',
    transmission: 'transmissionNode',
    iridescence: 'iridescenceNode',
    emissive: 'emissiveNode',
};

// nodes whose result needs screen derivatives (the compute kernels have none)
const DERIVATIVE_NODES = /\bheightToNormal:/;

/** switch (off: every input baked – see above; URL ?ptgraphs=1, with ?debug also __viewer.graphApplier.tracing) */
export const GRAPH_TRACING = { on: /[?&]ptgraphs=1\b/.test(globalThis.location?.search ?? '') };

/**
 * The traced inputs of a graph for the path tracer: { nodes: { colorNode … }, maps: [baked map keys to hide] } or null.
 * `traced`: evaluateGraph's result with `traced` (the hit's UVs); `old`: the material's previous one – kept (same
 * object, same nodes) when only values changed, so the library's kernels stay.
 * @param {(key: string) => string} mapOf  graph input → the material's map property (graph-apply.js SLOTS)
 */
export function tracedGraph(traced, material, old, mapOf) {
    if (!GRAPH_TRACING.on || !traced) return null;
    const nodes = {}, maps = [];
    let same = !!old;
    for (const [key, prop] of Object.entries(TRACED_INPUTS)) {
        const r = traced[key];
        if (r?.kind !== 'tsl' || DERIVATIVE_NODES.test(r.sig)) continue;
        let node = r.type === 'color' ? r.node : float(r.node);
        // the library writes colour × alpha → opacity; the emission as it is (the material's intensity is a factor)
        if (key === 'color') node = vec4(node, 1);
        if (key === 'emissive') node = node.mul(float(material.emissiveIntensity ?? 1));
        node = uniformConstants(node);
        const prev = old?.nodes[prop];
        if (prev && adoptValues(prev, node)) node = prev;
        else same = false;
        nodes[prop] = node;
        maps.push(mapOf(key));
    }
    if (!maps.length) return null;
    if (same && Object.keys(old.nodes).length === maps.length) return old;
    return { nodes, maps };
}

// Compares two TSL trees built from graphs of the same shape; if equal (types, operations, constants, textures – only
// uniform values differ), copies the uniform values of `next` into `prev` and returns true. Anything not compared
// counts as different (the kernel builds anew – slower, never wrong).
const SKIP = new Set(['id', 'uuid', 'version', 'value', 'name', 'stack']);
export function adoptValues(prev, next) {
    const pairs = new Map(), uniforms = [];
    const equalValue = (a, b) => (a === b) || (a?.equals && b?.equals && a.constructor === b.constructor && a.equals(b));
    const walk = (a, b) => {
        if (pairs.has(a)) return pairs.get(a) === b;
        pairs.set(a, b);
        if (a === b) return true;
        if (!a?.isNode || !b?.isNode || a.constructor !== b.constructor) return false;
        if (a.isUniformNode) {
            if (a.nodeType !== b.nodeType || typeof a.value !== typeof b.value) return false;
            uniforms.push([a, b]);
        } else if (a.isConstNode) {
            if (a.nodeType !== b.nodeType || !equalValue(a.value, b.value)) return false;
        } else if (a.isTextureNode && a.value !== b.value) return false;
        // other own properties: primitives equal, objects the same (functions skipped)
        const keys = Object.getOwnPropertyNames(a);
        if (keys.length !== Object.getOwnPropertyNames(b).length) return false;
        for (const key of keys) {
            if (SKIP.has(key) || key.startsWith('_')) continue;
            const va = a[key], vb = b[key];
            if (typeof va === 'function' || va?.isNode) continue;
            if (Array.isArray(va)) {
                if (!Array.isArray(vb) || va.length !== vb.length || va.some((x, i) => !x?.isNode && !equalValue(x, vb[i]))) return false;
            } else if (va && typeof va === 'object' && Object.getPrototypeOf(va) === Object.prototype) {
                continue;   // plain objects of nodes – compared as children
            } else if (!equalValue(va, vb)) return false;
        }
        const ca = a._getChildren(), cb = b._getChildren();
        if (ca.length !== cb.length) return false;
        for (let i = 0; i < ca.length; i++) {
            if (ca[i].property !== cb[i].property || ca[i].index !== cb[i].index || !walk(ca[i].childNode, cb[i].childNode)) return false;
        }
        return true;
    };
    if (!walk(prev, next)) return false;
    for (const [a, b] of uniforms) {
        if (a.value?.copy) a.value.copy(b.value);
        else a.value = b.value;
    }
    return true;
}
