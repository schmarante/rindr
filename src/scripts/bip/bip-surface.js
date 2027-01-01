// NURBS surfaces of a .bip: the constant of every binary list found by what the lists of one surface have to agree on,
// then the surface with its trims through the STEP kernel (step/tessellate.js): bounds exact, triangles only where the
// surface bends (notes/bip.md "NURBS geometry").
import { Box3, BufferAttribute, BufferGeometry, DoubleSide, Ray, Vector3 } from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { ENCODE_KEY, xorDecode } from './bip-xor.js';
import { BSplineCurve, BSplineSurface } from '../step/geometry.js';
import { TESS_PRESETS } from '../step-shared.js';
import { Tessellator, mkRing, rectRing, sampleParams } from '../step/tessellate.js';

const SAMPLE = 2048;
const TYPES = { T: Float64Array, J: Uint32Array };

// the list decoded with each of the 256 constants (its first SAMPLE bytes); score(values) → number, -Infinity = impossible;
// returns the whole list with the best one, null = none possible. Lists written as text come as they are.
function decodeBest(field, score) {
    if (Array.isArray(field)) return field;
    const Type = TYPES[field?.type];
    if (!Type || !field.bytes.length) return null;
    const size = Type.BYTES_PER_ELEMENT, n = Math.min(field.bytes.length, SAMPLE), words = (n / size | 0) * size;
    const plain = new Uint8Array(words), bytes = new Uint8Array(words), values = new Type(bytes.buffer);
    for (let i = 0; i < words; i++) plain[i] = field.bytes[i] ^ ENCODE_KEY[i & 255];
    let best = -1, top = -Infinity;
    for (let c = 0; c < 256; c++) {
        for (let i = 0; i < words; i++) bytes[i] = plain[i] ^ c;
        const s = score(values);
        if (s > top) { top = s; best = c; }
    }
    if (best < 0) return null;
    return new Type(xorDecode(field.bytes, best).slice().buffer);
}

const NO = -Infinity;
// several constants can fit (equal numbers stay equal with each of them, only tiny or huge): the one whose numbers are of
// the usual size, < 1 – for lists scored in whole steps
const unusual = values => {
    let s = 0;
    for (const x of values) if (x) s += Math.min(Math.abs(Math.log(Math.abs(x))), 999);
    return s / values.length / 1000;
};
const sum = a => { let s = 0; for (const x of a) s += x; return s; };
// weights: all positive and not far from 1
const weightScore = (values, stride) => {
    let s = 0;
    for (let i = stride - 1; i < values.length; i += stride) {
        const w = values[i];
        if (!(w > 1e-5 && w < 1e5)) return NO;
        s -= Math.abs(Math.log(w));
    }
    return s;
};

// knots: rising; the parameter range of the surface lies within them, as closely as possible
function decodeKnots(field, order, lo, hi) {
    const count = field?.count ?? field?.length ?? 0;
    return decodeBest(field, k => {
        for (let i = 0; i < k.length; i++) if (!Number.isFinite(k[i]) || Math.abs(k[i]) > 1e9 || (i && k[i] < k[i - 1])) return NO;
        const range = hi - lo, slack = 1e-3 * range, whole = k.length === count;
        const a = k[order - 1], b = whole ? k[count - order] : Infinity;
        if (a > lo + slack || b < hi - slack) return NO;
        return -(lo - a) / range - (whole ? (b - hi) / range : 0);
    });
}

function decodeTrims(f, lo, hi) {
    const E = f.edge_order?.count ?? f.edge_order?.length ?? 0;
    const knots = f.edge_knot?.count ?? f.edge_knot?.length ?? 0, points = (f.edge_uvw?.count ?? f.edge_uvw?.length ?? 0) / 3;
    if (!E || !knots || !points) return null;
    // the counts add up to the lengths of the other lists (long lists: only their start is looked at – then just plausible)
    const exact = (total, values, count) => (values.length === count ? sum(values) === total : true);
    const loops = f.trim_nedges?.count ?? f.trim_nedges?.length ?? 0;
    const nedges = decodeBest(f.trim_nedges, v => (v.every(x => x > 0 && x <= E) && exact(E, v, loops) ? 0 : NO));
    const order = decodeBest(f.edge_order, v => (v.every(x => x >= 2 && x <= 64) && exact(knots - points, v, E) ? 0 : NO));
    const nknots = decodeBest(f.edge_nknots, v => (v.every(x => x >= 4 && x <= knots) && exact(knots, v, E) ? 0 : NO));
    if (!nedges || !order || !nknots || sum(nedges) !== E || sum(nknots) !== knots || knots - sum(order) !== points) return null;
    const starts = []; for (let i = 0, at = 0; i < E; at += nknots[i++]) starts.push(at);
    const knot = decodeBest(f.edge_knot, k => {
        for (let e = 0; e < E && starts[e] < k.length; e++) for (let i = starts[e]; i < Math.min(k.length, starts[e] + nknots[e]); i++) {
            if (!Number.isFinite(k[i]) || Math.abs(k[i]) > 1e9 || (i > starts[e] && k[i] < k[i - 1])) return NO;
        }
        let s = 0;   // (equal knots at both ends of an edge, as clamped curves have them)
        for (let e = 0; e < E && starts[e] + nknots[e] <= k.length; e++) s += (k[starts[e]] === k[starts[e] + order[e] - 1] ? 1 : 0) + (k[starts[e]] < k[starts[e] + nknots[e] - 1] ? 1 : 0);
        return s - unusual(k);
    });
    if (!knot) return null;
    const from = e => knot[starts[e] + order[e] - 1], to = e => knot[starts[e] + nknots[e] - order[e]];
    // start and end of every edge: within its knots, as close to their ends as possible
    const near = end => v => {
        let s = 0;
        for (let e = 0; e < v.length; e++) {
            const a = from(e), b = to(e), r = b - a || 1;
            if (!(v[e] >= a - 1e-3 * r && v[e] <= b + 1e-3 * r)) return NO;
            s -= Math.abs(v[e] - (end ? b : a)) / r;
        }
        return s;
    };
    const min = decodeBest(f.edge_min, near(false)), max = decodeBest(f.edge_max, near(true));
    const du = (hi[0] - lo[0]) * 0.05, dv = (hi[1] - lo[1]) * 0.05;
    const uvw = decodeBest(f.edge_uvw, v => {
        const weights = weightScore(v, 3);
        if (weights === NO) return NO;
        let out = 0, n = 0;
        for (let i = 0; i + 2 < v.length; i += 3, n++) {
            const u = v[i] / v[i + 2], w = v[i + 1] / v[i + 2];
            if (!(u >= lo[0] - du && u <= hi[0] + du && w >= lo[1] - dv && w <= hi[1] + dv)) out++;
        }
        return out > n * 0.2 ? NO : weights - 10 * out;   // (control points may lie outside, the curve does not)
    });
    if (!min || !max || !uvw) return null;
    const inside = [].concat(f.trim_inside ?? 1);
    const result = [];
    let e = 0, cp = 0;
    for (let l = 0; l < nedges.length; l++) {
        const edges = [];
        for (let k = 0; k < nedges[l]; k++, e++) {
            const count = nknots[e] - order[e];
            edges.push({ p: order[e] - 1, knots: knot.slice(starts[e], starts[e] + nknots[e]), uvw: uvw.slice(cp * 3, (cp + count) * 3), from: min[e], to: max[e] });
            cp += count;
        }
        result.push({ outer: !!(inside[l] ?? 1), edges });
    }
    return result;
}

/** The fields of one `geometry "nurbs"` block → { surf, loops } for tessellate(); null = not decodable */
export function decodeSurface(f) {
    const { uorder: pu, vorder: pv, umin, umax, vmin, vmax } = f;
    if (!(pu >= 2 && pv >= 2 && umax > umin && vmax > vmin)) return null;
    const uKnots = decodeKnots(f.uknot, pu, umin, umax), vKnots = decodeKnots(f.vknot, pv, vmin, vmax);
    if (!uKnots || !vKnots) return null;
    const nu = uKnots.length - pu, nv = vKnots.length - pv;
    const Pw = decodeBest(f.Pw, v => {
        for (let i = 0; i < v.length; i++) if (!Number.isFinite(v[i]) || Math.abs(v[i]) > 1e8) return NO;
        return weightScore(v, 4);
    });
    if (!Pw || nu < 1 || nv < 1 || Pw.length < nu * nv * 4) return null;
    // v rows of u columns, weighted → the kernel's [u][v] points and weights
    const points = [], weights = [];
    for (let i = 0; i < nu; i++) {
        const row = [], w = [];
        for (let j = 0; j < nv; j++) { const k = (j * nu + i) * 4; w.push(Pw[k + 3]); row.push([Pw[k] / Pw[k + 3], Pw[k + 1] / Pw[k + 3], Pw[k + 2] / Pw[k + 3]]); }
        points.push(row); weights.push(w);
    }
    const surf = new BSplineSurface(pu - 1, pv - 1, points, weights, uKnots, vKnots, false, false);
    surf.range = [umin, umax, vmin, vmax];
    return { surf, loops: f.trim_nedges ? decodeTrims(f, [umin, vmin], [umax, vmax]) : [], trimmed: !!f.trim_nedges };
}

// an edge on the surface: kernel curve (sampleParams) with its (u, v) beside
class TrimCurve {
    constructor(surf, { p, knots, uvw }) {
        const points = [], weights = [];
        for (let i = 0; i < uvw.length; i += 3) { const w = uvw[i + 2]; points.push([uvw[i] / w, uvw[i + 1] / w, 0]); weights.push(w); }
        this.c = new BSplineCurve(p, points, weights, knots);
        this.surf = surf; this.kind = 'curve'; this.p = p; this.U = knots;
    }
    uv(t) { const q = this.c.eval(t); return [q[0], q[1]]; }
    eval(t) { const q = this.c.eval(t); return this.surf.eval(q[0], q[1]); }
}

const area = uv => { let a = 0; for (let i = 0, j = uv.length - 1; i < uv.length; j = i++) a += uv[j][0] * uv[i][1] - uv[i][0] * uv[j][1]; return a / 2; };
const within = (uv, [u, v]) => { let inside = false; for (let i = 0, j = uv.length - 1; i < uv.length; j = i++) if ((uv[i][1] > v) !== (uv[j][1] > v) && u < (uv[j][0] - uv[i][0]) * (v - uv[i][1]) / (uv[j][1] - uv[i][1]) + uv[i][0]) inside = !inside; return inside; };

// box of the control points: the surface lies within it
function boxOf(surfaces) {
    const box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (const { surf: { cw } } of surfaces) for (let i = 0; i < cw.length; i += 4) for (let k = 0; k < 3; k++) {
        const x = cw[i + k] / cw[i + 3];
        if (x < box[k]) box[k] = x;
        if (x > box[k + 3]) box[k + 3] = x;
    }
    return box;
}

let kernel = null;
/** defl: chord error in file units, ang: angle between neighbouring normals (rad) → { positions, normals, uvs, index } | null */
export function tessellate({ surf, loops }, { defl, ang }) {
    kernel ??= new Tessellator({ get: () => null });
    const range = surf.range, eu = (range[1] - range[0]) * 1e-7, ev = (range[3] - range[2]) * 1e-7;
    const rings = [];
    for (const { outer, edges } of loops ?? []) {
        const uv = [], p3 = [];
        for (const edge of edges) {
            const curve = new TrimCurve(surf, edge);
            for (const t of sampleParams(curve, edge.from, edge.to, defl, ang)) {
                const q = curve.uv(t), last = uv.at(-1);
                if (last && Math.abs(last[0] - q[0]) < eu && Math.abs(last[1] - q[1]) < ev) continue;
                uv.push(q); p3.push(surf.eval(q[0], q[1]));
            }
        }
        while (uv.length > 1 && Math.abs(uv[0][0] - uv.at(-1)[0]) < eu && Math.abs(uv[0][1] - uv.at(-1)[1]) < ev) { uv.pop(); p3.pop(); }
        if (uv.length < 3) continue;
        const a = area(uv);
        if (!a) continue;
        if (a > 0 !== outer) { uv.reverse(); p3.reverse(); }   // outer bounds counter-clockwise, holes clockwise
        rings.push({ outer, ring: mkRing(uv, p3, 2) });
    }
    const outers = rings.filter(r => r.outer).map(r => [r.ring]);
    if (!outers.length) outers.push([rectRing(surf, range, defl, ang)]);
    for (const { outer, ring } of rings) if (!outer) (outers.find(([o]) => within(o.uv, ring.uv[0])) ?? outers[0]).push(ring);
    const r = kernel.fillRings(surf, outers.length > 1 ? { multi: outers } : outers[0], { defl, ang });
    return r?.indices.length ? { positions: r.positions, normals: r.normals, uvs: null, index: r.indices } : null;
}

/** Chord error (share of the body's size) and angle between neighbouring normals (rad): as STEP opens */
export const QUALITY = TESS_PRESETS.medium;

/** All surfaces of one body → one part, the surfaces facing outwards. null = nothing to show */
export function tessellateBody(surfaces, { rel, ang } = QUALITY) {
    const b = boxOf(surfaces), size = Math.hypot(b[3] - b[0], b[4] - b[1], b[5] - b[2]);
    const faces = surfaces.map(s => tessellate(s, { defl: rel * size, ang })).filter(Boolean);
    if (!faces.length) return null;
    const count = key => faces.reduce((n, f) => n + f[key].length, 0);
    const positions = new Float32Array(count('positions')), normals = new Float32Array(positions.length), index = new Uint32Array(count('index'));
    const patch = new Int32Array(index.length / 3);
    let v = 0, i = 0;
    faces.forEach((f, k) => {
        positions.set(f.positions, v * 3); normals.set(f.normals, v * 3);
        patch.fill(k, i / 3, (i + f.index.length) / 3);
        for (const x of f.index) index[i++] = x + v;
        v += f.positions.length / 3;
    });
    return faceOutwards({ positions, normals, uvs: null, index }, patch, faces.length);
}

const hash = (x, y, z) => { let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b) ^ Math.imul(z, 0xc2b2ae35); h = Math.imul(h ^ h >>> 15, 0x2c1b3c6d); return (h ^ h >>> 13) >>> 0; };
const tableFor = n => new Int32Array(2 ** Math.ceil(Math.log2(Math.max(n, 2) * 1.5))).fill(-1);

/** Pieces of a triangle mesh within which the direction is the same: { patch per triangle, count }. Connected by common
 *  vertices, and across edges (by position) where both triangles agree on the direction – a faceted mesh has no common ones */
export function patchesOf({ positions, index }) {
    const triangles = index.length / 3, root = new Int32Array(triangles).map((_, i) => i);
    const find = x => { while (root[x] !== x) x = root[x] = root[root[x]]; return x; };
    const first = new Int32Array(positions.length / 3).fill(-1);   // a triangle of every vertex
    for (let i = 0; i < index.length; i++) { const t = i / 3 | 0, v = index[i]; if (first[v] < 0) first[v] = t; else root[find(t)] = find(first[v]); }
    // vertices at the same point
    const bits = new Int32Array(positions.buffer, positions.byteOffset, positions.length), same = new Uint32Array(first.length);
    const points = tableFor(first.length), last = points.length - 1;
    for (let v = 0; v < same.length; v++) {
        const i = v * 3;
        let h = hash(bits[i], bits[i + 1], bits[i + 2]) & last, u;
        while ((u = points[h]) >= 0 && !(bits[u * 3] === bits[i] && bits[u * 3 + 1] === bits[i + 1] && bits[u * 3 + 2] === bits[i + 2])) h = h + 1 & last;
        if (u < 0) points[h] = u = v;
        same[v] = u;
    }
    // an edge running one way in one triangle and the other way in its neighbour: same direction
    const edges = tableFor(index.length), end = edges.length - 1;
    const from = i => same[index[i]], to = i => same[index[i % 3 === 2 ? i - 2 : i + 1]];
    for (let i = 0; i < index.length; i++) {
        let h = hash(from(i), to(i), 7) & end;
        while (edges[h] >= 0) h = h + 1 & end;
        edges[h] = i;
    }
    for (let i = 0; i < index.length; i++) {
        const a = from(i), b = to(i);
        if (a >= b) continue;
        for (let h = hash(b, a, 7) & end; edges[h] >= 0; h = h + 1 & end) {
            const j = edges[h];
            if (from(j) === b && to(j) === a) { root[find(i / 3 | 0)] = find(j / 3 | 0); break; }
        }
    }
    const number = new Int32Array(triangles).fill(-1), patch = new Int32Array(triangles);
    let count = 0;
    for (let t = 0; t < triangles; t++) { const r = find(t); if (number[r] < 0) number[r] = count++; patch[t] = number[r]; }
    return { patch, count };
}

// A surface's own direction says nothing about inside and outside (the triangle meshes of these files were made from such
// surfaces: inner walls face the material in them too). From points of a patch to both sides: the number of surfaces a ray
// passes is odd on the inside of a closed body, even outside. Votes of the largest triangles; no vote where both sides
// give the same (open body, ray through a gap between two surfaces) – such a patch stays as it is. Changes part in place.
const VOTES = 5;
export function faceOutwards(part, patch, count) {
    const { positions, normals, index } = part;
    const p = [new Vector3(), new Vector3(), new Vector3()], n = new Vector3(), e = new Vector3(), centre = new Vector3();
    const corners = t => { for (let k = 0; k < 3; k++) p[k].fromArray(positions, index[t * 3 + k] * 3); return n.subVectors(p[1], p[0]).cross(e.subVectors(p[2], p[0])); };
    const area = new Float64Array(count * VOTES), best = new Int32Array(count * VOTES).fill(-1);   // the largest per patch, descending
    for (let t = 0; t < patch.length; t++) {
        const a = corners(t).lengthSq(), first = patch[t] * VOTES;
        let k = first + VOTES - 1;
        if (!(a > area[k])) continue;
        for (; k > first && area[k - 1] < a; k--) { area[k] = area[k - 1]; best[k] = best[k - 1]; }
        area[k] = a; best[k] = t;
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(positions, 3));
    geometry.setIndex(new BufferAttribute(index.slice(), 1));
    const bvh = new MeshBVH(geometry), ray = new Ray(), size = bvh.getBoundingBox(new Box3()).getSize(e).length();
    // (not exactly along the normal: on regular parts that hits the edge of the surface opposite)
    const odd = sign => {
        ray.direction.set(n.x + 0.0137, n.y - 0.0219, n.z + 0.0171).multiplyScalar(sign).normalize();
        ray.origin.copy(centre).addScaledVector(ray.direction, size * 1e-5);
        const d = bvh.raycast(ray, DoubleSide).map(h => h.distance).sort((a, b) => a - b);
        let hits = 0;
        for (let i = 0; i < d.length; i++) if (!i || d[i] - d[i - 1] > size * 1e-6) hits++;   // (an edge hit counts once)
        return hits % 2 === 1;
    };
    const turned = new Uint8Array(count);
    for (let f = 0; f < count; f++) {
        let out = 0;
        for (let k = f * VOTES; k < (f + 1) * VOTES && best[k] >= 0; k++) {
            corners(best[k]).normalize();
            centre.copy(p[0]).add(p[1]).add(p[2]).divideScalar(3);
            const front = odd(1);
            if (front !== odd(-1)) out += front ? -1 : 1;
        }
        turned[f] = out < 0 ? 1 : 0;
    }
    if (!turned.includes(1)) return part;
    const done = normals && new Uint8Array(normals.length / 3);
    for (let t = 0; t < patch.length; t++) {
        if (!turned[patch[t]]) continue;
        if (done) for (let k = 0; k < 3; k++) { const v = index[t * 3 + k]; if (!done[v]) { done[v] = 1; for (let j = v * 3; j < v * 3 + 3; j++) normals[j] = -normals[j]; } }
        const x = index[t * 3 + 1]; index[t * 3 + 1] = index[t * 3 + 2]; index[t * 3 + 2] = x;
    }
    return part;
}
