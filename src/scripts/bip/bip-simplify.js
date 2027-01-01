// Fewer triangles for files beyond the device's budget (bip-stream.js): like STEP, which then opens at a coarser level –
// the meshes of a .bip are finished, so they are simplified while they are read.
import { creaseCornerNormals } from '../crease-normals.js';
import { MeshoptSimplifier as Simplifier } from 'three/examples/jsm/libs/meshopt_simplifier.module.js';

const SMALL = 2000;           // triangles: not worth it
const MAX_ERROR = 0.004;      // share of the part's size – the coarsest level of STEP
const NORMAL_WEIGHT = 0.15;   // as for the cluster LOD (lod/cluster-lod.js): shading counts, lettering stays
const UV_WEIGHT = 0.05;

export const simplifierReady = () => Simplifier.ready;

/** part { positions, normals?, uvs?, index } with about `share` of its triangles (only the vertices still used) */
export function simplifyPart(part, share) {
    const { positions, index } = part, triangles = index.length / 3;
    if (!(share < 1) || triangles <= SMALL) return part;
    return positions.length > index.length * 0.9 * 3 ? simplifySoup(part, share) : reduced(part, share);
}

function reduced({ positions, normals, uvs, index }, share) {
    const triangles = index.length / 3, target = Math.max(SMALL, Math.ceil(triangles * share)) * 3, count = positions.length / 3;
    const weights = [...(normals ? Array(3).fill(NORMAL_WEIGHT) : []), ...(uvs ? Array(2).fill(UV_WEIGHT * uvScale(uvs)) : [])], stride = weights.length;
    const attributes = new Float32Array(count * stride);
    for (let v = 0; v < count; v++) {
        let k = v * stride;
        if (normals) for (let j = 0; j < 3; j++) attributes[k++] = normals[v * 3 + j];
        if (uvs) for (let j = 0; j < 2; j++) attributes[k++] = uvs[v * 2 + j];
    }
    const [kept] = stride ? Simplifier.simplifyWithAttributes(index, positions, 3, attributes, stride, weights, null, target, MAX_ERROR)
        : Simplifier.simplify(index, positions, 3, target, MAX_ERROR);
    return compact({ positions, normals, uvs, index: new Uint32Array(kept) });
}

// only the vertices the index still uses
function compact({ positions, normals, uvs, index }) {
    const count = positions.length / 3, [remap, used] = Simplifier.compactMesh(index);   // (index: renumbered in place)
    const pick = (a, n) => {
        const to = new Float32Array(used * n);
        for (let v = 0; v < count; v++) if (remap[v] !== 0xffffffff) for (let j = 0; j < n; j++) to[remap[v] * n + j] = a[v * n + j];
        return to;
    };
    return { positions: pick(positions, 3), normals: normals && pick(normals, 3), uvs: uvs && pick(uvs, 2), index };
}

// Every triangle with vertices of its own (faceted export): nothing to collapse – welded by position, normals with hard
// edges (the facets were the tessellation, not the part), then simplified like any other. Normals before simplifying:
// afterwards the needles it leaves would turn them. UVs: box projection
function simplifySoup({ positions, index }, share) {
    const remap = Simplifier.generatePositionRemap(positions, 3);
    // (compact first: the simplifier keeps points that several vertices share)
    const { positions: p, index: I } = compact({ positions, normals: null, uvs: null, index: index.map(v => remap[v]) });
    const corner = creaseCornerNormals(p, I), bits = new Uint32Array(corner.buffer, corner.byteOffset, corner.length);
    // one vertex per point and normal (chains per point)
    const head = new Int32Array(p.length / 3).fill(-1), next = new Int32Array(I.length), from = new Uint32Array(I.length), out = new Uint32Array(I.length);
    let count = 0;
    for (let i = 0; i < I.length; i++) {
        let v = head[I[i]];
        while (v >= 0 && !(bits[from[v] * 3] === bits[i * 3] && bits[from[v] * 3 + 1] === bits[i * 3 + 1] && bits[from[v] * 3 + 2] === bits[i * 3 + 2])) v = next[v];
        if (v < 0) { v = count++; from[v] = i; next[v] = head[I[i]]; head[I[i]] = v; }
        out[i] = v;
    }
    const to = { positions: new Float32Array(count * 3), normals: new Float32Array(count * 3), uvs: null, index: out };
    for (let v = 0; v < count; v++) for (let k = 0; k < 3; k++) { to.positions[v * 3 + k] = p[I[from[v]] * 3 + k]; to.normals[v * 3 + k] = corner[from[v] * 3 + k]; }
    return reduced(to, share);
}

// UVs have any scale (0 … 1 or mm): weight for a range of about 1
function uvScale(uvs) {
    let lo = Infinity, hi = -Infinity;
    for (const x of uvs) { if (x < lo) lo = x; if (x > hi) hi = x; }
    return hi > lo ? 1 / (hi - lo) : 1;
}
