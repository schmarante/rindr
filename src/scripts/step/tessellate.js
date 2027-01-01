// Tessellation of B-rep faces (ADVANCED_FACE) into triangles.
//
// Steps per face:
//  1. Edges are sampled once (deterministically) in 3D and cached, so neighbouring
//     faces share exactly the same boundary points -> watertight.
//  2. Boundary points are projected into the parameter space (u, v) of the surface, periodic
//     parameters unwrapped, poles/singularities resolved, seams cut open.
//  3. Triangulation of the (u, v) polygon with earcut, followed by Delaunay flips.
//  4. Curved surfaces: adaptive refinement (edge/triangle split) until chord error
//     and normal angle are below the tolerance, with local Delaunay legalization.

import earcut from 'earcut';
import polygonClipping from 'polygon-clipping';
import cdt2d from 'cdt2d';
import { GeometryBuilder, sub, dot, cross, len, dist, dist2, wrapNear } from './geometry.js';
import { Ref } from './parser.js';

const MAX_FACE_VERTS = 60000;
// Edges next to a narrow feature (plan.edgeLimits): chord error at most RING_FEATURE × the width of a ring face, at most
// FILLET_FEATURE × minor radius × angle step of a fillet (its rows of triangles lie about r × ang/2 apart) – but not
// finer than 1/256 of the face tolerance (sample count)
const RING_FEATURE = 0.25, FILLET_FEATURE = 0.5, EDGE_FEATURE_FLOOR = 1 / 256;

// --- Edge sampling ---

export function sampleParams(curve, ta, tb, defl, ang) {
    const span = tb - ta;
    if (curve.kind === 'composite') return compositeParams(curve, ta, tb, defl, ang);
    if (curve.kind === 'line') return [ta, tb];
    if (curve.kind === 'conic') {
        let step = ang;
        const R = curve.radius;
        if (defl < R) step = Math.min(step, 2 * Math.acos(1 - defl / R));
        const n = Math.min(Math.max(Math.ceil(Math.abs(span) / step), 1), 4096);
        const ts = new Array(n + 1);
        for (let i = 0; i <= n; i++) ts[i] = ta + span * i / n;
        return ts;
    }
    if (curve.kind === 'poly') {
        const ts = [ta];
        const dir = span >= 0 ? 1 : -1;
        for (let k = dir > 0 ? Math.floor(ta) + 1 : Math.ceil(ta) - 1; dir > 0 ? k < tb : k > tb; k += dir) ts.push(k);
        ts.push(tb);
        return ts;
    }
    // B-spline: initial subdivision per knot interval, then adaptive bisection
    const base = [ta];
    const lo = Math.min(ta, tb), hi = Math.max(ta, tb);
    const sub0 = Math.max(curve.p || 2, 2);
    const knots = [];
    if (curve.U) {
        for (let i = 0; i < curve.U.length; i++) {
            const k = curve.U[i];
            if (k > lo && k < hi && (knots.length === 0 || knots[knots.length - 1] !== k)) knots.push(k);
        }
    }
    if (tb < ta) knots.reverse();
    const brk = [ta, ...knots, tb];
    for (let i = 0; i < brk.length - 1; i++) {
        for (let j = 1; j <= sub0; j++) base.push(brk[i] + (brk[i + 1] - brk[i]) * j / sub0);
    }
    const out = [ta];
    const pts = base.map(t => curve.eval(t));
    // the two half chords of an arc of angle θ enclose θ/2: against ang/2, so that a spline arc gets the same
    // angular steps as a circle (≤ ang) – with ang, spline edges ran up to 2 · ang per segment, the refinement
    // of the face next to them then split towards the boundary chord (slivers standing on the edge)
    const cosA = Math.cos(ang / 2);
    const rec = (t0, p0, t1, p1, depth) => {
        const tm = (t0 + t1) / 2, pm = curve.eval(tm);
        const mx = (p0[0] + p1[0]) / 2 - pm[0], my = (p0[1] + p1[1]) / 2 - pm[1], mz = (p0[2] + p1[2]) / 2 - pm[2];
        const dev2 = mx * mx + my * my + mz * mz;
        let split = dev2 > defl * defl;
        if (!split) {
            const a = sub(pm, p0), b = sub(p1, pm);
            const la = len(a), lb = len(b);
            if (la > 0 && lb > 0 && dot(a, b) < cosA * la * lb) split = true;
        }
        if (split && depth < 12 && dist2(p0, p1) > defl * defl * 1e-4) {
            rec(t0, p0, tm, pm, depth + 1);
            rec(tm, pm, t1, p1, depth + 1);
        } else {
            out.push(t1);
        }
    };
    for (let i = 0; i < base.length - 1; i++) rec(base[i], pts[i], base[i + 1], pts[i + 1], 0);
    return out;
}

// A closed B-spline (end = start, not periodic) run once around from a point inside its range: evaluated with the
// parameter wrapped into the range, knots repeated a period before and after (for sampleParams)
function wrappedCurve(c) {
    const per = c.t1 - c.t0, w = t => c.t0 + ((((t - c.t0) % per) + per) % per);
    const U = c.U ? [...Array.from(c.U, k => k - per), ...c.U, ...Array.from(c.U, k => k + per)] : null;
    return { kind: c.kind, p: c.p, U, eval: t => c.eval(w(t)), d1: t => c.d1(w(t)) };
}

// Composite curve: every segment sampled by its own curve (a circle as a circle, a line by its end points), the
// pieces between the segment joins (global parameters k = 0, 1, …; past the end of a closed one again from the start)
function compositeParams(curve, ta, tb, defl, ang) {
    const n = curve.segs.length, dir = tb >= ta ? 1 : -1;
    const brk = [ta];
    for (let k = dir > 0 ? Math.floor(ta) + 1 : Math.ceil(ta) - 1; dir > 0 ? k < tb : k > tb; k += dir) brk.push(k);
    brk.push(tb);
    const out = [ta];
    for (let i = 0; i < brk.length - 1; i++) {
        const g0 = brk[i], g1 = brk[i + 1];
        if (g0 === g1) continue;
        const k = Math.floor((g0 + g1) / 2), seg = curve.segs[((k % n) + n) % n];
        const s0 = seg.a + (seg.b - seg.a) * (g0 - k), s1 = seg.a + (seg.b - seg.a) * (g1 - k);
        if (s0 !== s1) {
            const ts = sampleParams(seg.c, s0, s1, defl, ang);
            for (let j = 1; j < ts.length - 1; j++) out.push(g0 + (g1 - g0) * (ts[j] - s0) / (s1 - s0));
        }
        out.push(g1);
    }
    return out;
}

// --- Half-edge triangle mesh with Delaunay operations ---

class TriMesh {
    constructor(sx, sy) {
        this.X = sx; this.Y = sy;   // scaled uv coordinates (for geometric tests)
        this.V = []; this.N = []; this.C = []; // corners, neighbours, constraint per half-edge (0 free, 1 seam, 2 boundary)
    }
    get count() { return this.V.length / 3; }
    orient(a, b, c) {
        const X = this.X, Y = this.Y;
        return (X[b] - X[a]) * (Y[c] - Y[a]) - (Y[b] - Y[a]) * (X[c] - X[a]);
    }
    // Strictly counter-clockwise – with relative tolerance: for (nearly) collinear points
    // (e.g. boundary points on a uv line) orient() returns rounding noise > 0, a flip
    // would then create a triangle without area.
    ccw(a, b, c) {
        const X = this.X, Y = this.Y;
        const o = this.orient(a, b, c);
        const l = (X[b] - X[a]) ** 2 + (Y[b] - Y[a]) ** 2 + (X[c] - X[b]) ** 2 + (Y[c] - Y[b]) ** 2 + (X[a] - X[c]) ** 2 + (Y[a] - Y[c]) ** 2;
        return o > 1e-9 * l;
    }
    incircle(a, b, c, d) {
        const X = this.X, Y = this.Y;
        const adx = X[a] - X[d], ady = Y[a] - Y[d], bdx = X[b] - X[d], bdy = Y[b] - Y[d], cdx = X[c] - X[d], cdy = Y[c] - Y[d];
        const ad = adx * adx + ady * ady, bd = bdx * bdx + bdy * bdy, cd = cdx * cdx + cdy * cdy;
        return adx * (bdy * cd - bd * cdy) - ady * (bdx * cd - bd * cdx) + ad * (bdx * cdy - bdy * cdx);
    }
    // Index of half-edge x->y in triangle t
    edgeIndex(t, x, y) {
        const V = this.V, b = 3 * t;
        for (let k = 0; k < 3; k++) if (V[b + k] === x && V[b + (k + 1) % 3] === y) return k;
        return -1;
    }
    replaceNb(n, x, y, nw) {
        if (n < 0) return;
        const k = this.edgeIndex(n, y, x);
        if (k >= 0) this.N[3 * n + k] = nw;
    }
    set(t, a, b, c, na, nb, nc, ca, cb, cc) {
        const i = 3 * t, V = this.V, N = this.N, C = this.C;
        V[i] = a; V[i + 1] = b; V[i + 2] = c;
        N[i] = na; N[i + 1] = nb; N[i + 2] = nc;
        C[i] = ca; C[i + 1] = cb; C[i + 2] = cc;
    }
    // Build adjacency from the triangle list; ringEdges: Map key(a,b) -> constraint
    build(tris, ringEdges, K) {
        const V = this.V, N = this.N, C = this.C;
        // earcut returns consistently oriented triangles; the orientation is determined
        // globally (not per triangle) so nearly degenerate slivers do not disturb the topology
        let sum = 0;
        for (let i = 0; i < tris.length; i += 3) sum += this.orient(tris[i], tris[i + 1], tris[i + 2]);
        const rev = sum < 0;
        for (let i = 0; i < tris.length; i += 3) {
            if (rev) V.push(tris[i], tris[i + 2], tris[i + 1]);
            else V.push(tris[i], tris[i + 1], tris[i + 2]);
            N.push(-1, -1, -1); C.push(0, 0, 0);
        }
        const open = new Map();
        for (let h = 0; h < V.length; h++) {
            const a = V[h], b = V[h - h % 3 + (h % 3 + 1) % 3];
            const key = a < b ? a * K + b : b * K + a;
            const rc = ringEdges.get(key);
            if (rc !== undefined) C[h] = rc;
            const o = open.get(key);
            if (o !== undefined) { N[h] = (o / 3) | 0; N[o] = (h / 3) | 0; open.delete(key); }
            else open.set(key, h);
        }
        // Fix boundary edges without neighbours that do not lie on a ring (degenerate cases)
        for (let h = 0; h < V.length; h++) if (N[h] < 0 && C[h] === 0) C[h] = 2;
    }
    // Validity: every boundary edge (consecutive ring points) is a triangle edge and no
    // triangle is flipped
    isValid(ringStarts, n) {
        const V = this.V, X = this.X, Y = this.Y;
        const edges = new Set();
        const K = 1 << 22;
        for (let t = 0; t < V.length; t += 3) {
            const a = V[t], b = V[t + 1], c = V[t + 2];
            // flipped triangles are invalid; thin (nearly collinear) ones are allowed
            const o = this.orient(a, b, c);
            const l = (X[b] - X[a]) ** 2 + (Y[b] - Y[a]) ** 2 + (X[c] - X[b]) ** 2 + (Y[c] - Y[b]) ** 2 + (X[a] - X[c]) ** 2 + (Y[a] - Y[c]) ** 2;
            if (o < -1e-9 * l) return false;
            for (const [p, q] of [[a, b], [b, c], [c, a]]) edges.add(p < q ? p * K + q : q * K + p);
        }
        const starts = [...ringStarts, n];
        for (let r = 0; r < ringStarts.length; r++) {
            const s = starts[r], m = starts[r + 1] - s;
            for (let i = 0; i < m; i++) {
                const p = s + i, q = s + (i + 1) % m;
                if (X[p] === X[q] && Y[p] === Y[q]) continue;
                if (!edges.has(p < q ? p * K + q : q * K + p)) return false;
            }
        }
        return true;
    }
    // earcut drops exactly collinear points. These boundary points are inserted back into
    // the respective boundary edge here, otherwise cracks to the neighbouring face appear.
    reinsertDropped(ringStarts, nTotal) {
        const V = this.V, N = this.N;
        const used = new Uint8Array(nTotal);
        for (let h = 0; h < V.length; h++) used[V[h]] = 1;
        const bnd = new Map(); // boundary half-edge a->b -> h
        const K = 1 << 22;
        for (let h = 0; h < V.length; h++) if (N[h] < 0) bnd.set(V[h] * K + V[h - h % 3 + (h % 3 + 1) % 3], h);
        for (let r = 0; r < ringStarts.length - 1; r++) {
            const s = ringStarts[r], n = ringStarts[r + 1] - s;
            let first = -1;
            for (let i = 0; i < n; i++) if (used[s + i]) { first = i; break; }
            if (first < 0) continue;
            for (let k = 0; k < n; k++) {
                const i = (first + k) % n;
                if (!used[s + i]) continue;
                // run of missing points after i
                const miss = [];
                let j = (i + 1) % n;
                while (!used[s + j] && miss.length < n) { miss.push(s + j); j = (j + 1) % n; }
                if (!miss.length) continue;
                const p = s + i, q = s + j;
                let h = bnd.get(p * K + q), list = miss;
                if (h === undefined) { h = bnd.get(q * K + p); list = miss.slice().reverse(); }
                if (h === undefined) continue;
                let t = (h / 3) | 0, e = h % 3;
                for (const m of list) {
                    this.splitEdge(t, e, m);
                    used[m] = 1;
                    // remaining edge (m -> end) is at index 0 in the new triangle
                    t = this.count - 1; e = 0;
                }
            }
        }
    }
    flip(t, i) {
        const V = this.V, N = this.N, C = this.C, b = 3 * t;
        const a = V[b + i], bb = V[b + (i + 1) % 3], c = V[b + (i + 2) % 3];
        const u = N[b + i];
        const nBC = N[b + (i + 1) % 3], nCA = N[b + (i + 2) % 3], cBC = C[b + (i + 1) % 3], cCA = C[b + (i + 2) % 3];
        const j = this.edgeIndex(u, bb, a);
        const ub = 3 * u, d = V[ub + (j + 2) % 3];
        const nAD = N[ub + (j + 1) % 3], nDB = N[ub + (j + 2) % 3], cAD = C[ub + (j + 1) % 3], cDB = C[ub + (j + 2) % 3];
        this.set(t, a, d, c, nAD, u, nCA, cAD, 0, cCA);
        this.set(u, d, bb, c, nDB, nBC, t, cDB, cBC, 0);
        this.replaceNb(nAD, a, d, t);
        this.replaceNb(nBC, bb, c, u);
    }
    // Checks edge i of t (opposite corner V[t, i+2]) and flips recursively
    legalize(stack) {
        const V = this.V, N = this.N, C = this.C;
        let guard = 0;
        while (stack.length && guard++ < 100000) {
            const i = stack.pop(), t = stack.pop();
            const h = 3 * t + i;
            if (C[h] !== 0) continue;
            const u = N[h];
            if (u < 0) continue;
            const a = V[h], b = V[3 * t + (i + 1) % 3], c = V[3 * t + (i + 2) % 3];
            const j = this.edgeIndex(u, b, a);
            if (j < 0) continue;
            const d = V[3 * u + (j + 2) % 3];
            if (this.incircle(a, b, c, d) <= 0) continue;
            if (!this.ccw(a, d, c) || !this.ccw(d, b, c)) continue;
            this.flip(t, i);
            // new triangles: t = (a,d,c), u = (d,b,c); check outer edges opposite c
            stack.push(t, 0, u, 0);
        }
    }
    delaunay() {
        const stack = [];
        const n = this.count;
        for (let t = 0; t < n; t++) for (let i = 0; i < 3; i++) if (this.C[3 * t + i] === 0 && this.N[3 * t + i] > t) stack.push(t, i);
        // Lawson: legalize checks every edge against the opposite corner
        const V = this.V, N = this.N, C = this.C;
        let guard = 0;
        while (stack.length && guard++ < 200000) {
            const i = stack.pop(), t = stack.pop();
            const h = 3 * t + i;
            if (C[h] !== 0) continue;
            const u = N[h];
            if (u < 0) continue;
            const a = V[h], b = V[3 * t + (i + 1) % 3], c = V[3 * t + (i + 2) % 3];
            const j = this.edgeIndex(u, b, a);
            if (j < 0) continue;
            const d = V[3 * u + (j + 2) % 3];
            if (this.incircle(a, b, c, d) <= 0) continue;
            if (!this.ccw(a, d, c) || !this.ccw(d, b, c)) continue;
            this.flip(t, i);
            stack.push(t, 0, t, 2, u, 0, u, 1);
        }
    }
    // Split edge i of t at new corner m. Returns the affected triangles.
    splitEdge(t, i, m) {
        const V = this.V, N = this.N, C = this.C, b = 3 * t;
        const a = V[b + i], bb = V[b + (i + 1) % 3], c = V[b + (i + 2) % 3];
        const u = N[b + i], cAB = C[b + i];
        const nBC = N[b + (i + 1) % 3], nCA = N[b + (i + 2) % 3], cBC = C[b + (i + 1) % 3], cCA = C[b + (i + 2) % 3];
        const t2 = this.count;
        V.push(0, 0, 0); N.push(0, 0, 0); C.push(0, 0, 0);
        if (u >= 0) {
            const j = this.edgeIndex(u, bb, a), ub = 3 * u, d = V[ub + (j + 2) % 3];
            const nAD = N[ub + (j + 1) % 3], nDB = N[ub + (j + 2) % 3], cAD = C[ub + (j + 1) % 3], cDB = C[ub + (j + 2) % 3];
            const u2 = this.count;
            V.push(0, 0, 0); N.push(0, 0, 0); C.push(0, 0, 0);
            this.set(t, a, m, c, u2, t2, nCA, cAB, 0, cCA);
            this.set(t2, m, bb, c, u, nBC, t, cAB, cBC, 0);
            this.set(u, bb, m, d, t2, u2, nDB, cAB, 0, cDB);
            this.set(u2, m, a, d, t, nAD, u, cAB, cAD, 0);
            this.replaceNb(nBC, bb, c, t2);
            this.replaceNb(nAD, a, d, u2);
            return [t, 2, t2, 1, u, 2, u2, 1];
        }
        this.set(t, a, m, c, -1, t2, nCA, cAB, 0, cCA);
        this.set(t2, m, bb, c, -1, nBC, t, cAB, cBC, 0);
        this.replaceNb(nBC, bb, c, t2);
        return [t, 2, t2, 1];
    }
    splitTri(t, m) {
        const V = this.V, N = this.N, C = this.C, b = 3 * t;
        const a = V[b], bb = V[b + 1], c = V[b + 2];
        const nAB = N[b], nBC = N[b + 1], nCA = N[b + 2], cAB = C[b], cBC = C[b + 1], cCA = C[b + 2];
        const t2 = this.count, t3 = t2 + 1;
        V.push(0, 0, 0, 0, 0, 0); N.push(0, 0, 0, 0, 0, 0); C.push(0, 0, 0, 0, 0, 0);
        this.set(t, a, bb, m, nAB, t2, t3, cAB, 0, 0);
        this.set(t2, bb, c, m, nBC, t3, t, cBC, 0, 0);
        this.set(t3, c, a, m, nCA, t, t2, cCA, 0, 0);
        this.replaceNb(nBC, bb, c, t2);
        this.replaceNb(nCA, c, a, t3);
        return [t, 0, t2, 0, t3, 0];
    }
}

// --- Face tessellator ---

export class Tessellator {
    constructor(step, angleUnit = 1, edgeLimits = null) {
        this.step = step;
        this.geo = new GeometryBuilder(step, angleUnit);
        this.edgeCache = new Map();
        this.setEdgeLimits(edgeLimits);
    }

    // EDGE_CURVE id → index into plan.edgeLimits (narrow ring / small fillet next to it); edges sampled before differ
    setEdgeLimits(edgeLimits) {
        this.limits = edgeLimits;
        this.edgeLimit = new Map();
        if (edgeLimits) for (let i = 0; i < edgeLimits.ids.length; i++) this.edgeLimit.set(edgeLimits.ids[i], i);
        this.edgeCache.clear();
    }

    // 3D points of an EDGE_CURVE in edge direction (start vertex -> end vertex)
    edgePoints(e, defl, ang) {
        // same result for both faces of the edge: depends only on the edge and the solid's tolerance
        const li = this.edgeLimit.get(e.id);
        if (li !== undefined) {
            const cap = Math.min(RING_FEATURE * this.limits.widths[li], FILLET_FEATURE * this.limits.radii[li] * ang);
            defl = Math.min(defl, Math.max(cap, defl * EDGE_FEATURE_FLOOR));
        }
        const key = e.id * 64 + Math.round(Math.log2(defl) * 2) + 32;
        let pts = this.edgeCache.get(key);
        if (pts) return pts;
        const geo = this.geo;
        const [, v1, v2, geomRef, sameSense] = e.args;
        const P1 = geo.point(v1), P2 = geo.point(v2);
        const curve = geo.curve(geomRef);
        if (curve.kind === 'line') {
            pts = [P1, P2];
            pts.ts = [0, 1];
            pts.f = t => [P1[0] + (P2[0] - P1[0]) * t, P1[1] + (P2[1] - P1[1]) * t, P1[2] + (P2[2] - P1[2]) * t];
        } else {
            const closedLoop = v1.id === v2.id || dist(P1, P2) < 1e-9 * (1 + len(P1));
            let ta, tb, c = curve;
            const per = curve.period || (curve.closed ? curve.t1 - curve.t0 : 0);
            let tv;
            if (closedLoop && curve.closed && !curve.period && curve.t1 > curve.t0 && (tv = curve.closest(P1)) > curve.t0 + 1e-6 * per
                && tv < curve.t1 - 1e-6 * per && dist(curve.eval(tv), P1) < defl) {
                // a closed edge on a closed B-spline whose vertex is not its start (seen: an intersection curve of a
                // drawing's solid): once around from the vertex – from the curve's start, the vertex replaced the
                // first and last sample and the edge jumped across to it
                c = wrappedCurve(curve);
                ta = tv;
                tb = sameSense !== false ? tv + per : tv - per;
            } else if (curve.period) {
                ta = curve.closest(P1);
                tb = curve.closest(P2);
                const P = curve.period;
                if (sameSense !== false) {
                    tb = ta + (((tb - ta) % P) + P) % P;
                    if (closedLoop && tb - ta < P * 0.5) tb = ta + P;
                } else {
                    tb = ta - (((ta - tb) % P) + P) % P;
                    if (closedLoop && ta - tb < P * 0.5) tb = ta - P;
                }
            } else if (closedLoop && (per || curve.t1 > curve.t0)) {
                // Edge with identical start/end vertex: traverse the whole curve – even
                // if the curve (e.g. B-spline) is not marked as closed
                ta = sameSense !== false ? curve.t0 : curve.t1;
                tb = sameSense !== false ? curve.t1 : curve.t0;
            } else {
                ta = curve.closest(P1);
                tb = curve.closest(P2);
                // a part of a closed, not periodic curve (a closed B-spline) from or to its seam: a vertex there stands
                // for either end – take the one that runs the edge's way (else it ran back along the other part)
                if (curve.closed && curve.t1 > curve.t0 && (sameSense !== false ? tb < ta : ta < tb)) {
                    const span = curve.t1 - curve.t0, atEnd = t => Math.min(t - curve.t0, curve.t1 - t) < 1e-6 * span;
                    const flip = t => (t - curve.t0 < curve.t1 - t ? curve.t1 : curve.t0);
                    if (atEnd(tb)) tb = flip(tb);
                    else if (atEnd(ta)) ta = flip(ta);
                }
            }
            let ts = sampleParams(c, ta, tb, defl, ang);
            pts = ts.map(t => c.eval(t));
            // The vertices make neighbouring edges meet exactly – unless the single vertex of a closed curve lies far
            // off it (broken data, seen: the vertices of two circles of a 0.4 mm lead 10 and 23 mm away – a spike
            // reached out to them): then the curve's own start, for both ends
            if (closedLoop && dist(P1, pts[0]) > 10 * Math.max(defl, extent3(pts))) pts[pts.length - 1] = pts[0];
            else { pts[0] = P1; pts[pts.length - 1] = P2; }
            // Samples closer together than the faces' duplicate tolerance (dedupe3) are removed here, once per edge:
            // per face, dedupe3 dropped the second point of such a pair in the face's running direction – the two faces
            // of an edge run it in opposite directions, so each kept a different point (gap between them)
            const eps2 = (defl * 1e-3) ** 2, last = pts[pts.length - 1];
            if (pts.length > 2) {
                const keep = [0];
                for (let i = 1; i < pts.length - 1; i++) {
                    if (dist2(pts[i], pts[keep[keep.length - 1]]) > eps2 && dist2(pts[i], last) > eps2) keep.push(i);
                }
                keep.push(pts.length - 1);
                if (keep.length < pts.length) { pts = keep.map(i => pts[i]); ts = keep.map(i => ts[i]); }
            }
            pts.ts = ts;
            pts.f = t => c.eval(t);
        }
        this.edgeCache.set(key, pts);
        return pts;
    }

    loopPoints(loopRef, defl, ang) {
        const l = this.step.get(loopRef);
        if (l.type === 'POLY_LOOP') return l.args[1].map(r => this.geo.point(r));
        if (l.type !== 'EDGE_LOOP') return null;
        const out = [], segs = [];
        for (const oeRef of l.args[1]) {
            let oe = this.step.get(oeRef), forward = true;
            while (oe.type === 'ORIENTED_EDGE') {
                if (oe.args[4] === false) forward = !forward;
                oe = this.step.get(oe.args[3]);
            }
            if (oe.type !== 'EDGE_CURVE') throw new Error('Edge type not supported: ' + oe.type);
            const pts = this.edgePoints(oe, defl, ang);
            const ts = pts.ts;
            if (forward) {
                for (let i = 0; i < pts.length - 1; i++) { out.push(pts[i]); segs.push(ts && { f: pts.f, t0: ts[i], t1: ts[i + 1] }); }
            } else {
                for (let i = pts.length - 1; i > 0; i--) { out.push(pts[i]); segs.push(ts && { f: pts.f, t0: ts[i], t1: ts[i - 1] }); }
            }
        }
        out.segs = segs;   // per point i: curve piece to the next point (for densification)
        return out;
    }

    // 3D points of a boundary curve of a CURVE_BOUNDED_SURFACE (composite curve) in its running direction, with the
    // curve pieces between them (segs, as loopPoints). Every segment is sampled by its parent curve over the parent's
    // trimmed range and cached like an edge – neighbouring surfaces built on the same curves get the same points.
    boundaryPoints(ref, defl, ang) {
        const c = this.step.get(ref);
        if (!c || !c.args || !Array.isArray(c.args[1])) return null;
        const out = [], segs = [];
        for (const segRef of c.args[1]) {
            const se = this.step.get(segRef);
            if (!se || !se.args) continue;
            const parent = se.args[2], pid = parent instanceof Ref ? parent.id : 0;
            // negative keys: a separate range from the edges in the same cache (cleared together)
            const key = -(pid * 64 + Math.round(Math.log2(defl) * 2) + 32) - 1;
            let pts = this.edgeCache.get(key);
            if (!pts) {
                const { c: curve, a, b } = this.geo.bounded(parent);
                const ts = sampleParams(curve, a, b, defl, ang);
                pts = ts.map(t => curve.eval(t));
                pts.ts = ts;
                pts.f = t => curve.eval(t);
                this.edgeCache.set(key, pts);
            }
            const ts = pts.ts;
            if (se.args[1] !== false) {
                for (let i = 0; i < pts.length - 1; i++) { out.push(pts[i]); segs.push({ f: pts.f, t0: ts[i], t1: ts[i + 1] }); }
            } else {
                for (let i = pts.length - 1; i > 0; i--) { out.push(pts[i]); segs.push({ f: pts.f, t0: ts[i], t1: ts[i - 1] }); }
            }
        }
        out.segs = segs;
        return out;
    }

    /**
     * Tessellates a face (ADVANCED_FACE, FACE_SURFACE or CURVE_BOUNDED_SURFACE). Returns { positions, normals,
     * indices } (local indices) or null. scale: factor applied to the output positions (length unit -> mm) – the
     * face is tessellated in the file's units, defl is in those units too.
     */
    face(faceId, defl, ang, scale = 1) {
        // negative ID = use the face reversed (void shell, ORIENTED_FACE)
        const reversed = faceId < 0;
        const f = this.step.get(Math.abs(faceId));
        if (!f || (f.type !== 'ADVANCED_FACE' && f.type !== 'FACE_SURFACE' && f.type !== 'CURVE_BOUNDED_SURFACE')) return null;
        // CURVE_BOUNDED_SURFACE(name, basis_surface, boundaries, implicit_outer): the surface is its own face, bounded
        // by composite curves (at most one OUTER_BOUNDARY_CURVE; implicit_outer: the basis surface's own domain is the
        // outer bound); the curves' sense is not reliable – oriented below by their area
        const curveBounded = f.type === 'CURVE_BOUNDED_SURFACE';
        const [, bounds, surfRef, sameSense] = curveBounded ? [null, f.args[2] || [], f.args[1], true] : f.args;
        const surf = this.geo.surface(surfRef);
        // Bounds are oriented relative to the surface itself (sameSense only); the reversal by
        // the shell (void) only affects the output (triangle winding, normals)
        const loopFlip = sameSense === false;
        const flip = loopFlip !== reversed;

        // --- Bounds in 3D ---
        const loops = [];
        let discarded = false;   // a real (non-point) bound was discarded as degenerate
        // curve piece between two consecutive boundary points (both directions), for splitCrossings
        const segOf = new Map();
        const link = (a, b, f, t0, t1) => {
            if (!segOf.has(a)) segOf.set(a, new Map());
            if (!segOf.has(b)) segOf.set(b, new Map());
            segOf.get(a).set(b, { f, t0, t1 });
            segOf.get(b).set(a, { f, t0: t1, t1: t0 });
        };
        for (const bRef of bounds) {
            const b = this.step.get(bRef);
            let pts = curveBounded ? this.boundaryPoints(bRef, defl, ang) : this.loopPoints(b.args[1], defl, ang);
            if (!pts) continue;
            if (pts.segs) pts.segs.forEach((sg, i) => { if (sg) link(pts[i], pts[(i + 1) % pts.length], sg.f, sg.t0, sg.t1); });
            if (!surf.isPlane && pts.segs) pts = densifyForSurface(pts, pts.segs, surf, defl, link);
            const hint = pts.uvHint || null;
            if (!curveBounded && b.args[2] === false) pts.reverse();
            if (loopFlip) pts.reverse();
            pts = dedupe3(pts, defl * 1e-3);
            if (pts.length < 2) continue;
            // bound degenerated to a point (pole, e.g. apex of a spline cone surface): not a bound
            if (extent3(pts) < defl * 0.01) { if (extent3(pts) > 0) discarded = true; continue; }
            loops.push({ p3: pts, outer: b.type === (curveBounded ? 'OUTER_BOUNDARY_CURVE' : 'FACE_OUTER_BOUND'), hint });
        }

        // --- Projection into parameter space ---
        const uP = surf.uPeriod, vP = surf.vPeriod;
        for (const L of loops) this.projectLoop(surf, L, uP, vP);
        const valid = loops.filter(L => L.uv.length >= 2);
        if (curveBounded) orientCurveBounds(surf, valid, f.args[3] === true, defl, ang);

        let rings; // [{uv: [[u,v]], p3: [[x,y,z]|null], c: [constraint per edge i->i+1]}]
        if (valid.length === 0) {
            // Bounds present but too small for the resolution: omit the face instead of
            // generating the whole underlying surface (e.g. a complete torus)
            if (discarded) return null;
            const dom = surf.domain && surf.domain();
            if (!dom) return null;
            rings = [rectRing(surf, dom, defl, ang)];
        } else {
            rings = this.buildRings(surf, valid, uP, vP, defl, ang);
        }
        return this.fillRings(surf, rings, { segOf, defl, ang, scale, flip });
    }

    /**
     * Fills bounds given in the parameter space: rings = [outer, ...holes] of { uv, p3, c } (mkRing) or { multi: [rings, …] }.
     * For faces whose bounds are known in (u, v) already (.bip surfaces – bip/bip-surface.js); face() ends here too.
     */
    fillRings(surf, rings, { segOf = new Map(), defl, ang, scale = 1, flip = false }) {
        if (!rings || (rings.multi ?? rings).length === 0) return null;

        // --- Scaling (uv approximately isometric) ---
        let su = 1, sv = 1;
        if (!surf.isPlane) {
            let cu = 0, cv = 0, n = 0;
            for (const p of (rings.multi ? rings.multi[0] : rings)[0].uv) { cu += p[0]; cv += p[1]; n++; }
            const d = surf.evalD(cu / n, cv / n);
            su = len(d.du) || 1; sv = len(d.dv) || 1;
            if (!isFinite(su) || su < 1e-12) su = 1;
            if (!isFinite(sv) || sv < 1e-12) sv = 1;
        }

        // --- Triangulation ---
        // Coarse sampling can make a bound cross itself or other bounds
        // (edges running close together, chords deviate by up to defl) -> earcut returns
        // garbage, the parity fallback then fills e.g. a hole instead of the ring. In that case clean
        // up the polygon (polygon-clipping, nonzero rule) and only then triangulate.
        let repaired = false;
        if (!rings.multi && ringsCross(rings) && !splitCrossings(rings, segOf, surf, defl)) {
            const fixed = repairRings(rings);
            if (fixed) { rings = fixed; repaired = true; }
        }
        const triangulate = rings => {
            const U = [], Vv = [], X = [], Y = [], P3 = [];
            const ringEdges = new Map();
            const K = 1 << 22;
            const ringStarts = [], ringOuter = [];
            const tris = [];
            // one earcut triangulation per polygon (outer ring + holes); multiple polygons only
            // after cutting out periodic holes (clipBand)
            for (const poly of rings.multi || [rings]) {
                const base = U.length, flat = [], holes = [];
                for (let r = 0; r < poly.length; r++) {
                    const R = poly[r];
                    if (r > 0) holes.push(U.length - base);
                    ringStarts.push(U.length);
                    ringOuter.push(r === 0);
                    const start = U.length, n = R.uv.length;
                    for (let i = 0; i < n; i++) {
                        U.push(R.uv[i][0]); Vv.push(R.uv[i][1]);
                        X.push(R.uv[i][0] * su); Y.push(R.uv[i][1] * sv);
                        flat.push(R.uv[i][0] * su, R.uv[i][1] * sv);
                        P3.push(R.p3[i]);
                    }
                    for (let i = 0; i < n; i++) {
                        const a = start + i, b = start + (i + 1) % n;
                        const key = a < b ? a * K + b : b * K + a;
                        ringEdges.set(key, R.c[i]);
                    }
                }
                for (const t of earcut(flat, holes.length ? holes : null, 2)) tris.push(t + base);
            }
            if (tris.length === 0) return null;

            let mesh = new TriMesh(X, Y);
            mesh.build(tris, ringEdges, K);
            mesh.reinsertDropped([...ringStarts, U.length], U.length);
            // earcut drops exactly collinear boundary points (circles on cylinder/cone/sphere are
            // straight lines in uv space); together with holes this creates edges across boundary points.
            // Invalid result -> robust constrained Delaunay triangulation (exact predicates).
            const triOk = mesh.isValid(ringStarts, U.length);
            if (!triOk) {
                const cdt = constrainedTriangulation(X, Y, ringStarts, U.length, ringOuter);
                if (cdt && cdt.length) {
                    mesh = new TriMesh(X, Y);
                    mesh.build(cdt, ringEdges, K);
                }
            }
            mesh.delaunay();
            return { U, Vv, X, Y, P3, mesh, tris };
        };
        let T = triangulate(rings);
        // Safety net: triangle area must match the area of the boundary polygon
        if (!repaired && !rings.multi && (!T || !areaMatches(T, rings, su, sv))) {
            const fixed = repairRings(rings);
            if (fixed) { rings = fixed; repaired = true; T = triangulate(rings) || T; }
        }
        if (!T) return null;
        const { U, Vv, X, Y, P3 } = T;
        let { mesh } = T;

        const nBoundary = U.length;
        const normals = [];
        const nrm = (u, v) => surf.normal(u, v);

        if (!surf.isPlane) {
            const pts = P3; // index -> 3D point (boundary points set, interior ones are added)
            for (let i = 0; i < nBoundary; i++) {
                if (!pts[i]) pts[i] = surf.eval(U[i], Vv[i]);
                normals[i] = nrm(U[i], Vv[i]);
            }
            this.refine(mesh, surf, U, Vv, X, Y, pts, normals, su, sv, defl, ang);
        }

        // --- Output ---
        const nv = U.length;
        const positions = new Float32Array(nv * 3), outN = new Float32Array(nv * 3);
        const pn = surf.isPlane ? surf.normal() : null;
        const s = flip ? -1 : 1;
        for (let i = 0; i < nv; i++) {
            let p = P3[i];
            if (!p) p = P3[i] = surf.eval(U[i], Vv[i]);
            positions[i * 3] = p[0] * scale; positions[i * 3 + 1] = p[1] * scale; positions[i * 3 + 2] = p[2] * scale;
            const n = pn || normals[i] || nrm(U[i], Vv[i]);
            outN[i * 3] = n[0] * s; outN[i * 3 + 1] = n[1] * s; outN[i * 3 + 2] = n[2] * s;
        }
        const V = mesh.V, nt = V.length / 3;
        const indices = new Uint32Array(V.length);
        let k = 0;
        for (let t = 0; t < nt; t++) {
            const a = V[3 * t], b = V[3 * t + 1], c = V[3 * t + 2];
            if (a === b || b === c || a === c) continue;
            // two corners on the same point (pole, cone apex: one 3D point, many uv points): no area, but
            // it made the edges at the pole non-manifold
            if (samePos(positions, a, b) || samePos(positions, b, c) || samePos(positions, a, c)) continue;
            // three boundary points on one line (the triangulation can return such an ear on a straight edge): no
            // area, its long edge stayed open next to the neighbour's two short ones
            if (a < nBoundary && b < nBoundary && c < nBoundary && collinear(P3[a], P3[b], P3[c])) continue;
            if (flip) { indices[k++] = a; indices[k++] = c; indices[k++] = b; }
            else { indices[k++] = a; indices[k++] = b; indices[k++] = c; }
        }
        return { positions, normals: outN, indices: k === indices.length ? indices : indices.slice(0, k) };
    }

    projectLoop(surf, L, uP, vP) {
        const n = L.p3.length;
        const uv = new Array(n), freeU = new Array(n), freeV = new Array(n);
        let guess = null;
        for (let i = 0; i < n; i++) {
            const g = (L.hint && L.hint.get(L.p3[i])) || surf.project(L.p3[i], guess);
            uv[i] = [g[0], g[1]];
            guess = g;
            const d = surf.evalD(g[0], g[1]);
            const lu = len(d.du), lv = len(d.dv);
            freeU[i] = lu < 1e-7 * lv;
            freeV[i] = lv < 1e-7 * lu;
        }
        // Start at a regular point – right after a singular one if there is one (the bound then closes over it)
        let s = 0;
        while (s < n && (freeU[s] || freeV[s])) s++;
        if (s === n) { L.uv = []; return; }
        for (let i = 0; i < n; i++) if ((freeU[i] || freeV[i]) && !freeU[(i + 1) % n] && !freeV[(i + 1) % n]) { s = (i + 1) % n; break; }
        const rot = a => a.slice(s).concat(a.slice(0, s));
        let p3 = rot(L.p3), UV = rot(uv), FU = rot(freeU), FV = rot(freeV);

        let driftU = unwrapCoord(UV, FU, 0, uP);
        let driftV = unwrapCoord(UV, FV, 1, vP);
        // A bound through a pole that runs once around (a cone face from its apex with an explicit seam edge, a cap
        // through the pole of a sphere) closes over the pole, where the parameter is free: the drift is taken up by the
        // pole segment. As a wrapping bound it was opened at a cut line and closed once more at the domain limit – the
        // seam edge's points fell outside the band (folded triangles across the face, e.g. on every hexagon nut chamfer).
        if (driftU && FU[n - 1] && !FV[n - 1]) driftU = 0;
        if (driftV && FV[n - 1] && !FU[n - 1]) driftV = 0;

        // Duplicate singular points (pole, cone apex, degenerate spline edge):
        // incoming and outgoing parameter value
        const outUV = [], outP = [];
        for (let i = 0; i < n; i++) {
            if (!FU[i] && !FV[i]) { outUV.push(UV[i]); outP.push(p3[i]); continue; }
            if (FU[i] && FV[i]) continue;
            const c = FU[i] ? 0 : 1;
            const prev = outUV[outUV.length - 1];
            let j = i + 1;
            while (j < n && (FU[j] || FV[j])) j++;
            let nextVal;
            if (j < n) nextVal = UV[j][c];
            else nextVal = UV[0][c] + (c === 0 ? driftU : driftV);
            const a = [0, 0], b = [0, 0];
            a[c] = prev[c]; a[1 - c] = UV[i][1 - c];
            b[c] = nextVal; b[1 - c] = UV[i][1 - c];
            outUV.push(a); outP.push(p3[i]);
            if (Math.abs(nextVal - prev[c]) > 1e-9) { outUV.push(b); outP.push(p3[i]); }
        }
        L.uv = outUV; L.p3 = outP;
        L.kU = uP ? Math.round(driftU / uP) : 0;
        L.kV = vP ? Math.round(driftV / vP) : 0;
    }

    // Creates the earcut rings (first = outer bound) incl. seam handling
    buildRings(surf, loops, uP, vP, defl, ang) {
        const wrapU = loops.filter(L => L.kU !== 0), wrapV = loops.filter(L => L.kV !== 0);
        // bounds wrapping in both directions (torus, closed in u and v)
        if (wrapU.length && wrapV.length) return periodicRings(surf, loops, uP, vP, defl, ang);
        if (!wrapU.length && !wrapV.length) {
            let outer = loops.find(L => L.outer);
            if (!outer || loops.filter(L => L.outer).length !== 1) {
                // No (single) FACE_OUTER_BOUND: the bounds' sense says it – the outer one runs counter-clockwise in uv
                // (material on its left), holes clockwise (holds for 99.9 % of the bounds in the test files). Only if
                // that is not unique, the largest area: for a thin ring a coarse circle's polygon can be smaller
                // than the toothed profile inside it (the face became the profile, filled).
                const signed = loops.map(L => area2(L.uv));
                const ccw = loops.filter((L, i) => signed[i] > 0);
                if (ccw.length === 1) outer = ccw[0];
                else {
                    let bi = 0;
                    for (let i = 1; i < loops.length; i++) if (Math.abs(signed[i]) > Math.abs(signed[bi])) bi = i;
                    outer = loops[bi];
                }
            }
            const rings = [mkRing(outer.uv, outer.p3, 2)];
            const [umin, umax] = range(outer.uv, 0), [vmin, vmax] = range(outer.uv, 1);
            for (const L of loops) {
                if (L === outer) continue;
                if (uP) shiftInto(L.uv, 0, (umin + umax) / 2, uP);
                if (vP) shiftInto(L.uv, 1, (vmin + vmax) / 2, vP);
                rings.push(mkRing(L.uv, L.p3, 2));
            }
            return rings;
        }

        // Bounds that wrap once around the periodic direction.
        // c = wrapping coordinate, o = the other one. A bound running in +c has its material
        // on the left: for c=u above (larger v), for c=v on the side of smaller u.
        // "lower" = bound with material on the side of larger o, "upper" = the opposite.
        const mirror = wrapV.length > 0;
        const c = mirror ? 1 : 0;           // wrapping coordinate
        const P = mirror ? vP : uP;
        const W = mirror ? wrapV : wrapU;
        const kOf = L => (mirror ? -L.kV : L.kU); // >0: material on the "upper" side
        const lower = W.filter(L => kOf(L) > 0), upper = W.filter(L => kOf(L) < 0);
        const o = 1 - c;
        lower.sort((a, b) => avg(a.uv, o) - avg(b.uv, o));
        upper.sort((a, b) => avg(a.uv, o) - avg(b.uv, o));
        const L0 = lower[0], H0 = upper[0];
        // Cut line: place it in the largest gap between the inner bounds (holes) so that
        // no hole is cut by the seam; never exactly on a boundary point (circle corner points
        // typically lie on the seam and would otherwise be assigned to the wrong period).
        const ref = (L0 || H0).uv;
        let cut = ref.length > 1 ? (ref[0][c] + ref[1][c]) / 2 : ref[0][c];
        const holes = loops.filter(L => L.kU === 0 && L.kV === 0);
        if (holes.length) {
            // occupied intervals (mod P) relative to cut
            const iv = holes.map(L => {
                const [a, b] = range(L.uv, c);
                const s0 = (((a - cut) % P) + P) % P;
                return [s0, s0 + (b - a)];
            }).sort((x, y) => x[0] - y[0]);
            // intervals extending past the end of the period also cover the start
            let end = iv[0][1];
            for (const [, e] of iv) end = Math.max(end, e - P);
            let bestGap = -1, bestAt = 0;
            for (let i = 1; i <= iv.length; i++) {
                const next = i < iv.length ? iv[i][0] : iv[0][0] + P;
                if (next - end > bestGap) { bestGap = next - end; bestAt = (end + next) / 2; }
                if (i < iv.length) end = Math.max(end, iv[i][1]);
            }
            if (bestGap > 0) cut = cut + bestAt;
        }
        // A bound that swings back and forth in c (e.g. an intersection curve around a cylinder) crosses some cut lines
        // three times – openLoop keeps only the points between the first crossing and its periodic copy, the others
        // were lost (crack to the neighbouring face). Move the cut to where every wrapping bound crosses only once.
        if (W.some(L => crossings(L, c, P, cut) !== 1)) {
            const at = singleCrossingCut(W, holes, c, P);
            if (at !== null) cut = at;
        }

        const dom = surf.domain ? surf.domain() : null;
        const lim = dom ? (mirror ? [dom[0], dom[1]] : [dom[2], dom[3]]) : [-Infinity, Infinity];
        // running direction of a wrapping bound in the periodic coordinate
        const dirOf = L => Math.sign(mirror ? L.kV : L.kU) || 1;
        // If the other coordinate is periodic too (torus), shift the second bound so that
        // the band lies between the bounds (material side), not across the rest
        const Po = mirror ? uP : vP;
        if (L0 && H0 && Po) {
            const a = avg(L0.uv, o), b = avg(H0.uv, o);
            const k = Math.floor((b - a) / Po);
            const shift = -k * Po + (b - k * Po <= a ? Po : 0);
            if (shift) for (const p of H0.uv) p[o] += shift;
        }
        // The first opened bound runs from cut to cut + side·P: the band (fundamental domain) lies on that side
        const side = dirOf(L0 || H0);
        const bandLo = side > 0 ? cut : cut - P;
        const holeLoops = loops.filter(L => L.kU === 0 && L.kV === 0);
        for (const L of holeLoops) shiftInto(L.uv, c, bandLo + P / 2, P);
        // other coordinate periodic too (torus, closed swept profile): holes into the band between the bounds
        if (L0 && H0 && Po) for (const L of holeLoops) shiftInto(L.uv, o, (avg(L0.uv, o) + avg(H0.uv, o)) / 2, Po);
        const eps = P * 1e-9;
        const crossing = holeLoops.some(L => {
            const [a, b] = range(L.uv, c);
            return a < bandLo - eps || b > bandLo + P + eps;
        });
        // Open the wrapping bounds at one of their own points (snap): an interpolated cut point is a vertex
        // only this face has – a T-junction in the neighbouring face's edge (a crack at the seam of every
        // cylinder bounded by full circles). The seam then runs slightly slanted between the two chosen
        // points. Candidates: the pair of points with the least slant, the point next to the cut; a candidate
        // is taken only if the ring stays simple and clear of the holes, otherwise cut as before
        // (interpolated; also for holes across the seam).
        const open = (at, snap) => {
            if (L0 && H0) {
                const dA = dirOf(L0), dB = dirOf(H0);
                const a = openLoop(L0, c, at, P, dA, snap);
                const b = openLoop(H0, c, a.uv[0][c] + dA * P, P, dB, snap);
                // seam from the end of a to the start of b, its twin (shifted by one period) from the end of b
                // to the start of a: sampled once, both sides share the points
                const s = seamPoints(surf, a.uv[a.uv.length - 1], a.p3[a.p3.length - 1], b.uv[0], b.p3[0], defl, ang);
                const back = s.uv.map(p => { const q = p.slice(); q[c] += dB * P; return q; }).reverse();
                const uv = [...a.uv, ...s.uv, ...b.uv, ...back], p3 = [...a.p3, ...s.p3, ...b.p3, ...s.p3.slice().reverse()];
                return { ring: { uv, p3, c: uv.map(() => 2) }, ends: [a.uv[0][c], b.uv[b.uv.length - 1][c]] };
            }
            // material on one side up to the domain limit (pole)
            const L = L0 || H0, limit = L0 ? lim[1] : lim[0];
            if (!isFinite(limit)) throw new Error('Open periodic bound');
            const a = openLoop(L, c, at, P, dirOf(L), snap);
            return { ring: closeAt(a, c, a.uv[0][c], limit, surf, defl, ang), ends: [a.uv[0][c]] };
        };
        let ring = null;
        if (!crossing) {
            const first = L0 || H0, mod = x => ((x % P) + P) % P;
            const nearest = (vals, x) => {   // value of the sorted list vals (mod P) nearest to x (mod P)
                let lo = 0, hi = vals.length;
                const m = mod(x);
                while (lo < hi) { const k = (lo + hi) >> 1; if (vals[k] < m) lo = k + 1; else hi = k; }
                let best = Infinity;
                for (const k of [lo - 1, lo, 0, vals.length - 1]) if (k >= 0 && k < vals.length) {
                    const d = Math.abs(vals[k] - m), w = Math.min(d, P - d);
                    if (w < best) best = w;
                }
                return best;
            };
            // candidates: points of the first bound by the slant of the seam (two bounds), with holes by the distance
            // to the cut (placed in the largest gap between them)
            const hv = L0 && H0 ? H0.uv.map(p => mod(p[c])).sort((x, y) => x - y) : null;
            const toCut = x => Math.abs(mod(x - cut + P / 2) - P / 2);
            const score = x => (hv ? nearest(hv, x) : 0) + toCut(x) * (holeLoops.length ? 1 : 1e-3);
            const cands = [...new Set(first.uv.map(p => p[c]))].map(x => [score(x), x]).sort((a, b) => a[0] - b[0]).slice(0, 6).map(e => e[1]);
            const holeRings = holeLoops.map(L => ({ uv: L.uv }));
            for (const at of cands) {
                const r = open(at, true);
                // band between the (slanted) seam lines
                const lo = Math.max(...r.ends) - (side > 0 ? 0 : P), hi = Math.min(...r.ends) + (side > 0 ? P : 0);
                const clear = holeLoops.every(L => { const [a, b] = range(L.uv, c); return a > lo + eps && b < hi - eps; });
                if (clear && !ringsCross([r.ring, ...holeRings])) { ring = r.ring; break; }
            }
        }
        if (!ring) ring = open(cut, false).ring;
        const rings = [ring];
        if (!crossing) {
            for (const L of holeLoops) rings.push(mkRing(L.uv, L.p3, 2));
            return rings;
        }
        // Holes cover the whole circumference, every seam cut line cuts through one
        // (e.g. staggered slots in a ring): region = band minus holes (periodically
        // continued) via polygon boolean operation. Result: possibly several polygons.
        return clipBand(ring, holeLoops, c, bandLo, P);
    }

    refine(mesh, surf, U, Vv, X, Y, P3, normals, su, sv, defl, ang) {
        const V = mesh.V, C = mesh.C;
        const cosA = Math.cos(ang);
        const defl2 = defl * defl;
        const minLen2 = defl2 * 0.01;
        const K = 1 << 22;
        const edgeOk = new Map(); // edges already checked as sufficient

        // Already occupied uv positions: Delaunay flips can restore a split edge;
        // splitting it again would create duplicate points at the same position
        // (endless loop up to the vertex limit, e.g. 120,000 triangles on a small sphere).
        const uvKey = (u, v) => Math.round(u * su * 1e6 / defl) + ':' + Math.round(v * sv * 1e6 / defl);
        const uvSeen = new Set();
        for (let i = 0; i < U.length; i++) uvSeen.add(uvKey(U[i], Vv[i]));

        // Boundary points lie on the edge curves, which exports place within their tolerance, not exactly on the surface.
        // An offset beyond the chord tolerance can never be refined away: a boundary 3e-3 off a small face (tolerance
        // 1.8e-3) made the refinement split every triangle along it down to the minimum length (hundreds of tiny, partly
        // folded triangles). Such offsets are subtracted (smaller ones are left alone – refined as before, which keeps the
        // triangles along the boundary small; interior points: none).
        const n0 = U.length;
        const off = new Float64Array(n0 * 3);
        let anyOff = false;
        for (let i = 0; i < n0; i++) {
            const q = surf.eval(U[i], Vv[i]), p = P3[i];
            const ox = p[0] - q[0], oy = p[1] - q[1], oz = p[2] - q[2];
            if (ox * ox + oy * oy + oz * oz > defl2 * 0.25) { off[i * 3] = ox; off[i * 3 + 1] = oy; off[i * 3 + 2] = oz; anyOff = true; }
        }
        const offX = i => (anyOff && i < n0 ? off[i * 3] : 0), offY = i => (anyOff && i < n0 ? off[i * 3 + 1] : 0), offZ = i => (anyOff && i < n0 ? off[i * 3 + 2] : 0);
        const addVertex = (u, v) => {
            const i = U.length;
            U.push(u); Vv.push(v); X.push(u * su); Y.push(v * sv);
            P3.push(surf.eval(u, v));
            normals.push(surf.normal(u, v));
            return i;
        };
        // Parameter speed at a vertex relative to the scaling (1 = as at the centre of the bound, → 0 towards a pole or
        // cone apex). Next to a pole the normal turns with the free parameter however short the edges get – splitting for
        // the normal angle there only stacks slivers towards the pole (they fold), the chord criterion still applies.
        const speed = [];
        const speedOf = i => {
            let sp = speed[i];
            if (sp === undefined) { const d = surf.evalD(U[i], Vv[i]); sp = speed[i] = Math.min(len(d.du) / su, len(d.dv) / sv); }
            return sp;
        };
        const edgeNeeds = (a, b) => {
            const key = a < b ? a * K + b : b * K + a;
            if (edgeOk.has(key)) return 0;
            const pa = P3[a], pb = P3[b];
            const l2 = dist2(pa, pb);
            let need = 0;
            if (l2 > minLen2) {
                const pm = surf.eval((U[a] + U[b]) / 2, (Vv[a] + Vv[b]) / 2);
                const mx = (pa[0] + pb[0] - offX(a) - offX(b)) / 2 - pm[0], my = (pa[1] + pb[1] - offY(a) - offY(b)) / 2 - pm[1], mz = (pa[2] + pb[2] - offZ(a) - offZ(b)) / 2 - pm[2];
                if (mx * mx + my * my + mz * mz > defl2) need = l2;
                else if (dot(normals[a], normals[b]) < cosA && speedOf(a) > 0.1 && speedOf(b) > 0.1) need = l2;
            }
            if (!need) edgeOk.set(key, 1);
            return need;
        };

        const queue = [];
        for (let t = 0; t < mesh.count; t++) queue.push(t);
        const stack = [];
        let guard = 0;
        while (queue.length && U.length < MAX_FACE_VERTS && guard++ < 400000) {
            const t = queue.pop();
            const b = 3 * t;
            let best = -1, bestL = 0;
            for (let i = 0; i < 3; i++) {
                if (C[b + i] === 2) continue;
                const need = edgeNeeds(V[b + i], V[b + (i + 1) % 3]);
                if (need > bestL) { bestL = need; best = i; }
            }
            let touched;
            if (best >= 0) {
                const a = V[b + best], c = V[b + (best + 1) % 3];
                const um = (U[a] + U[c]) / 2, vm = (Vv[a] + Vv[c]) / 2;
                const km = uvKey(um, vm);
                if (uvSeen.has(km)) {
                    edgeOk.set(a < c ? a * K + c : c * K + a, 1);
                    queue.push(t);
                    continue;
                }
                // only split if all resulting triangles are valid (no slivers)
                const mx = um * su, my = vm * sv;
                const cOpp = V[b + (best + 2) % 3];
                const nb = mesh.N[b + best];
                let ok = ccwPt(X, Y, a, mx, my, cOpp, true) && ccwPt(X, Y, c, mx, my, cOpp, false);
                if (ok && nb >= 0) {
                    const j = mesh.edgeIndex(nb, c, a);
                    if (j < 0) ok = false;
                    else {
                        const dOpp = V[3 * nb + (j + 2) % 3];
                        ok = ccwPt(X, Y, c, mx, my, dOpp, true) && ccwPt(X, Y, a, mx, my, dOpp, false);
                    }
                }
                if (!ok) {
                    edgeOk.set(a < c ? a * K + c : c * K + a, 1);
                    queue.push(t);
                    continue;
                }
                uvSeen.add(km);
                const m = addVertex(um, vm);
                touched = mesh.splitEdge(t, best, m);
            } else {
                const a = V[b], c = V[b + 1], d = V[b + 2];
                const pa = P3[a], pc = P3[c], pd = P3[d];
                // Only split triangles whose smallest height is clearly above the tolerance –
                // otherwise the centroid converges towards a (fixed) boundary chord whose
                // deviation does not decrease by splitting.
                const area2x = len(cross(sub(pc, pa), sub(pd, pa)));
                const maxE = Math.sqrt(Math.max(dist2(pa, pc), dist2(pc, pd), dist2(pd, pa)));
                if (area2x < 4 * defl * maxE) continue;
                const uc = (U[a] + U[c] + U[d]) / 3, vc = (Vv[a] + Vv[c] + Vv[d]) / 3;
                const kc = uvKey(uc, vc);
                if (uvSeen.has(kc)) continue;
                uvSeen.add(kc);
                const pm = surf.eval(uc, vc);
                const cx = (pa[0] + pc[0] + pd[0] - offX(a) - offX(c) - offX(d)) / 3 - pm[0];
                const cy = (pa[1] + pc[1] + pd[1] - offY(a) - offY(c) - offY(d)) / 3 - pm[1];
                const cz = (pa[2] + pc[2] + pd[2] - offZ(a) - offZ(c) - offZ(d)) / 3 - pm[2];
                if (cx * cx + cy * cy + cz * cz <= defl2) continue;
                if (!mesh.ccw(a, c, d)) continue;
                const m = addVertex(uc, vc);
                touched = mesh.splitTri(t, m);
            }
            stack.length = 0;
            for (let k = 0; k < touched.length; k++) stack.push(touched[k]);
            mesh.legalize(stack);
            for (let k = 0; k < touched.length; k += 2) queue.push(touched[k]);
            // flips may have changed neighbours – check neighbours again
            for (let k = 0; k < touched.length; k += 2) {
                const tt = touched[k];
                for (let i = 0; i < 3; i++) { const nb = mesh.N[3 * tt + i]; if (nb >= 0) queue.push(nb); }
            }
        }
    }
}

const samePos = (p, a, b) => p[a * 3] === p[b * 3] && p[a * 3 + 1] === p[b * 3 + 1] && p[a * 3 + 2] === p[b * 3 + 2];
const collinear = (a, b, c) => {
    const l = Math.max(dist2(a, b), dist2(b, c), dist2(c, a));
    const n = cross(sub(b, a), sub(c, a));
    return dot(n, n) <= 1e-24 * l * l;
};

// --- Ring helpers ---

// Bounds of a CURVE_BOUNDED_SURFACE after the projection: the standard does not fix the sense of the boundary curves
// (exports run outer and inner ones the same way) – oriented like face bounds, material on the left: outer bound
// counter-clockwise in uv, holes clockwise; bounds wrapping around a periodic direction alternately, from the lower one
// up (the band between two of them). implicit_outer: the basis surface's domain is the outer bound (only a finite,
// non-periodic one – otherwise the curves alone).
function orientCurveBounds(surf, loops, implicitOuter, defl, ang) {
    const reverse = L => { L.uv.reverse(); L.p3.reverse(); L.kU = -L.kU; L.kV = -L.kV; };
    const dom = implicitOuter && !surf.uPeriod && !surf.vPeriod && surf.domain ? surf.domain() : null;
    if (dom && dom.every(isFinite)) {
        const r = rectRing(surf, dom, defl, ang);
        for (const L of loops) L.outer = false;
        loops.unshift({ uv: r.uv, p3: r.p3, outer: true, kU: 0, kV: 0 });
    }
    const wrapU = loops.filter(L => L.kU), wrapV = loops.filter(L => L.kV);
    if (wrapU.length && wrapV.length) return;   // doubly periodic: periodicRings takes the sense as it is
    const holes = loops.filter(L => !L.kU && !L.kV);
    if (!wrapU.length && !wrapV.length) {
        if (!holes.length) return;
        let outer = holes.filter(L => L.outer).length === 1 ? holes.find(L => L.outer) : null;
        if (!outer) for (const L of holes) if (!outer || Math.abs(area2(L.uv)) > Math.abs(area2(outer.uv))) outer = L;
        for (const L of holes) if ((area2(L.uv) > 0) !== (L === outer)) reverse(L);
        return;
    }
    for (const L of holes) if (area2(L.uv) > 0) reverse(L);
    // c = wrapping coordinate; a bound running in +u has its material above (larger v), one running in +v on the side
    // of smaller u – the lower bound of a band runs in +u resp. −v. A single one (closed over a pole or a surface edge)
    // keeps its sense: the side is not decidable.
    const c = wrapU.length ? 0 : 1, o = 1 - c, W = c === 0 ? wrapU : wrapV;
    if (W.length < 2) return;
    W.sort((a, b) => avg(a.uv, o) - avg(b.uv, o));
    W.forEach((L, i) => {
        const k = c === 0 ? L.kU : -L.kV;
        if ((k > 0) !== (i % 2 === 0)) reverse(L);
    });
}

// Densify a bound for a curved surface: edges are sampled by their 3D shape,
// but often do not run straight in uv space (near poles, on splines, …). A boundary segment whose
// uv midpoint on the surface does not lie at the true curve midpoint is subdivided with true
// curve points – otherwise the uv bound cuts straight across the region (wrong triangles,
// endless refinement).
function densifyForSurface(pts, segs, surf, defl, link) {
    const n = pts.length;
    const uvCache = new Map();
    let guess = null;
    const uvOf = p => {
        let r = uvCache.get(p);
        if (!r) { r = surf.project(p, guess); uvCache.set(p, r); }
        guess = r;
        return r;
    };
    const tol2 = (defl * 0.5) ** 2;
    const out = [];
    // free parameter at a pole / cone apex (like projectLoop): 0 = u, 1 = v, -1 = regular point
    const freeOf = uv => {
        const d = surf.evalD(uv[0], uv[1]), lu = len(d.du), lv = len(d.dv);
        return lu < 1e-7 * lv ? 0 : lv < 1e-7 * lu ? 1 : -1;
    };
    const rec = (a, ta, b, tb, f, depth) => {
        if (depth > 8) return;
        let ua = uvOf(a), ub = uvOf(b);
        // the projection of a pole has an arbitrary value in its free parameter – take the other end's, otherwise
        // the uv segment towards the apex looks bent and is split again and again (points the neighbour lacks)
        const fa = freeOf(ua), fb = freeOf(ub);
        if (fa >= 0 && fb < 0) { ua = ua.slice(); ua[fa] = ub[fa]; }
        else if (fb >= 0 && fa < 0) { ub = ub.slice(); ub[fb] = ua[fb]; }
        let u2 = ub[0], v2 = ub[1];
        if (surf.uPeriod) u2 = wrapNear(u2, ua[0], surf.uPeriod);
        if (surf.vPeriod) v2 = wrapNear(v2, ua[1], surf.vPeriod);
        const ps = surf.eval((ua[0] + u2) / 2, (ua[1] + v2) / 2);
        const tm = (ta + tb) / 2, pc = f(tm);
        // Deviation must exceed the tolerance AND 1 % of the segment length – otherwise numerical
        // noise of the spline projection splits down to the maximum depth at tiny tolerances.
        // Measured within the surface (curve points projected onto it – an edge curve lying slightly off its surface, e.g. a
        // spline approximating the arc of a cylinder, otherwise never got closer than its offset: 18 000 boundary points)
        // and against the chord and the curve near pc, not against pc alone: the uv segment is fine if its middle lies on
        // the curve (a cylinder: the arc – only the curve's parameter speed differs, rational splines) or on the chord
        // (a plane-like spline). Every added point is a vertex the neighbouring face does not have (welded afterwards:
        // weldOpenChains in step-importer.js).
        const uc = uvOf(pc);
        const as = surf.eval(ua[0], ua[1]), bs = surf.eval(u2, v2);
        const cs = surf.eval(surf.uPeriod ? wrapNear(uc[0], ua[0], surf.uPeriod) : uc[0], surf.vPeriod ? wrapNear(uc[1], ua[1], surf.vPeriod) : uc[1]);
        const d2 = Math.min(dist2Seg(ps, as, bs), dist2Seg(ps, as, cs), dist2Seg(ps, cs, bs));
        if (d2 <= tol2 || d2 <= 1e-4 * dist2(a, b)) return;
        link(a, pc, f, ta, tm); link(pc, b, f, tm, tb);
        rec(a, ta, pc, tm, f, depth + 1);
        out.push(pc);
        rec(pc, tm, b, tb, f, depth + 1);
    };
    for (let i = 0; i < n; i++) {
        const a = pts[i], b = pts[(i + 1) % n], s = segs[i];
        out.push(a);
        if (s) rec(a, s.t0, b, s.t1, s.f, 0);
    }
    // pass already computed uv values on to projectLoop (projection is expensive for splines)
    out.uvHint = uvCache;
    return out;
}

// squared distance of point p from segment a–b
function dist2Seg(p, a, b) {
    const d = sub(b, a), l = dot(d, d);
    const t = l > 0 ? Math.max(0, Math.min(1, dot(sub(p, a), d) / l)) : 0;
    return dist2(p, [a[0] + d[0] * t, a[1] + d[1] * t, a[2] + d[2] * t]);
}

// Is triangle (p, m, o) or (m, p, o) with new point m=(mx,my) strictly counter-clockwise?
// (relative tolerance like TriMesh.ccw)
function ccwPt(X, Y, p, mx, my, o, pFirst) {
    const ax = pFirst ? X[p] : mx, ay = pFirst ? Y[p] : my;
    const bx = pFirst ? mx : X[p], by = pFirst ? my : Y[p];
    const cx = X[o], cy = Y[o];
    const or = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const l = (bx - ax) ** 2 + (by - ay) ** 2 + (cx - bx) ** 2 + (cy - by) ** 2 + (ax - cx) ** 2 + (ay - cy) ** 2;
    return or > 1e-9 * l;
}

// Triangulate rings (points X/Y, ring starts) with cdt2d (fallback only, slower)
function constrainedTriangulation(X, Y, ringStarts, n, ringOuter) {
    // merge exactly duplicate points (cdt2d expects unique points)
    const key = new Map(), rep = new Int32Array(n), pts = [], orig = [];
    for (let i = 0; i < n; i++) {
        const k = X[i] + ',' + Y[i];
        let u = key.get(k);
        if (u === undefined) { u = pts.length; key.set(k, u); pts.push([X[i], Y[i]]); orig.push(i); }
        rep[i] = u;
    }
    const edges = [];
    const starts = [...ringStarts, n];
    for (let r = 0; r < ringStarts.length; r++) {
        const s = starts[r], m = starts[r + 1] - s;
        for (let i = 0; i < m; i++) {
            const a = rep[s + i], b = rep[s + (i + 1) % m];
            if (a !== b) edges.push([a, b]);
        }
    }
    // Compute all triangles and determine inside/outside ourselves: otherwise cdt2d decides by
    // parity (every boundary edge toggles inside/outside) – with touching rings (hole at the
    // outer bound, boundary points used twice) whole regions flip (hole filled, ring empty).
    // Winding number of the centroid over all rings (outer bound and holes opposite) is robust.
    let all;
    try {
        all = cdt2d(pts, edges, { exterior: true });
    } catch {
        return null;
    }
    const sign = ringStarts.map((_, r) => {
        const a = signedArea(X, Y, starts[r], starts[r + 1]);
        return (a < 0 ? -1 : 1) * (ringOuter[r] ? 1 : -1);   // outer ring inside +1, hole inside −1
    });
    const cells = all.filter(([a, b, c]) => {
        // cells without area (boundary points on a uv line, e.g. a circle at constant v on a cylinder): their centroid lies
        // on the bound, the winding number there is chance – kept, the sliver became a fin standing on the face's rim.
        // Only cells flat to rounding: a looser limit (1e-9) also dropped real thin cells of a coiled spline face (the
        // holes made the refinement overlap the face with itself, 40 % too much area)
        const ax = pts[a][0], ay = pts[a][1], bx = pts[b][0], by = pts[b][1], qx = pts[c][0], qy = pts[c][1];
        const o = (bx - ax) * (qy - ay) - (by - ay) * (qx - ax);
        const l = (bx - ax) ** 2 + (by - ay) ** 2 + (qx - bx) ** 2 + (qy - by) ** 2 + (ax - qx) ** 2 + (ay - qy) ** 2;
        if (Math.abs(o) <= 1e-14 * l) return false;
        const cx = (pts[a][0] + pts[b][0] + pts[c][0]) / 3, cy = (pts[a][1] + pts[b][1] + pts[c][1]) / 3;
        let w = 0;
        for (let r = 0; r < ringStarts.length; r++) w += sign[r] * windingAt(X, Y, starts[r], starts[r + 1], cx, cy);
        return w > 0;
    });
    const out = new Array(cells.length * 3);
    for (let i = 0; i < cells.length; i++) {
        out[i * 3] = orig[cells[i][0]];
        out[i * 3 + 1] = orig[cells[i][1]];
        out[i * 3 + 2] = orig[cells[i][2]];
    }
    return out;
}

function signedArea(X, Y, s0, s1) {
    let a = 0;
    for (let i = s0; i < s1; i++) {
        const j = i + 1 < s1 ? i + 1 : s0;
        a += X[i] * Y[j] - X[j] * Y[i];
    }
    return a / 2;
}

// Winding number of ring [s0, s1) around point (x, y)
function windingAt(X, Y, s0, s1, x, y) {
    let w = 0;
    for (let i = s0; i < s1; i++) {
        const j = i + 1 < s1 ? i + 1 : s0;
        const ay = Y[i], by = Y[j];
        if (ay <= y) {
            if (by > y && (X[j] - X[i]) * (y - ay) - (x - X[i]) * (by - ay) > 0) w++;
        } else if (by <= y && (X[j] - X[i]) * (y - ay) - (x - X[i]) * (by - ay) < 0) w--;
    }
    return w;
}

function extent3(pts) {
    let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (const p of pts) for (let k = 0; k < 3; k++) { if (p[k] < mn[k]) mn[k] = p[k]; if (p[k] > mx[k]) mx[k] = p[k]; }
    return Math.hypot(mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]);
}

function dedupe3(pts, eps) {
    const e2 = eps * eps, out = [];
    for (const p of pts) if (!out.length || dist2(out[out.length - 1], p) > e2) out.push(p);
    while (out.length > 1 && dist2(out[0], out[out.length - 1]) <= e2) out.pop();
    return out;
}

// Unwraps a periodic coordinate continuously; returns the total drift of one round.
// At singular points the jump direction is chosen so that the bound
// runs counter-clockwise (material on the left).
function unwrapCoord(uv, free, c, period) {
    const n = uv.length, o = 1 - c;
    let prevIdx = 0, drift = 0;
    const step = (i, j, gapStart, gapEnd) => {
        // value of j relative to i (j follows i, possibly with singular points in between)
        let x = uv[j][c] + (j === 0 ? drift : 0);
        if (period) {
            x = wrapNear(x, uv[i][c], period);
            if (gapStart >= 0) {
                const so = uv[gapStart][o], oa = (uv[i][o] + uv[j][o]) / 2;
                const high = so > oa;
                // c=0 (u free, pole top/bottom): top -> du<0, bottom -> du>0
                // c=1 (v free, side right/left): right -> dv>0, left -> dv<0
                const wantPos = c === 0 ? !high : high;
                const d = x - uv[i][c];
                if (Math.abs(d) > 1e-9 && (d > 0) !== wantPos) x += wantPos ? period : -period;
            }
        }
        return x;
    };
    let gap = -1;
    for (let j = 1; j < n; j++) {
        if (free[j]) { if (gap < 0) gap = j; continue; }
        uv[j][c] = step(prevIdx, j, gap, j);
        prevIdx = j; gap = -1;
    }
    if (!period) return 0;
    // Closing step back to the start point
    const closeVal = step(prevIdx, 0, gap, 0);
    drift = closeVal - uv[0][c];
    return drift;
}

// The shared 3D point if the uv points a and b map to the same point (a pole: the surface collapses along a domain
// limit), otherwise null
function poleAt(surf, a, b) {
    const p = surf.eval(a[0], a[1]), m = surf.eval(b[0], b[1]);
    return dist2(p, m) <= 1e-18 * (1 + dot(p, p)) ? p : null;
}

// Segments of a closed, unwrapped bound in coordinate c: f(lo, hi) per segment (the closing one back to the start
// includes the drift of the wrap)
function forSegments(L, c, P, f) {
    const uv = L.uv, n = uv.length, drift = (c === 0 ? L.kU : L.kV) * P;
    for (let i = 0; i < n; i++) {
        const a = uv[i][c], b = uv[(i + 1) % n][c] + (i === n - 1 ? drift : 0);
        f(Math.min(a, b), Math.max(a, b));
    }
}

// How often the bound L crosses the lines x + k·P in coordinate c
function crossings(L, c, P, x) {
    let count = 0;
    forSegments(L, c, P, (lo, hi) => { count += Math.floor((hi - x) / P) - Math.floor((lo - x) / P); });
    return count;
}

// Cut position (mod P) where every wrapping bound crosses exactly once – preferably outside the holes; the middle of
// the largest such interval, null if there is none
function singleCrossingCut(wrapping, holes, c, P) {
    const ev = [];   // [position in [0, P), delta, list]: list 0..n-1 = coverage of bound i, n = holes
    const n = wrapping.length;
    const base = new Array(n + 1).fill(0);
    const addSpan = (lo, hi, k) => {
        let len = hi - lo;
        if (!(len > 0)) return;
        const full = Math.floor(len / P);
        base[k] += full;
        len -= full * P;
        if (len <= 0) return;
        const a = ((lo % P) + P) % P, b = a + len;
        ev.push([a, 1, k]);
        if (b <= P) ev.push([b, -1, k]);
        else { ev.push([P, -1, k]); ev.push([0, 1, k]); ev.push([b - P, -1, k]); }
    };
    wrapping.forEach((L, k) => forSegments(L, c, P, (lo, hi) => addSpan(lo, hi, k)));
    for (const L of holes) { const [a, b] = range(L.uv, c); addSpan(a, b, n); }
    ev.push([0, 0, 0], [P, 0, 0]);
    ev.sort((x, y) => x[0] - y[0]);
    const cov = base.slice();
    let best = null, bestFree = null, bestLen = 0, bestFreeLen = 0;
    for (let i = 0; i < ev.length - 1; i++) {
        cov[ev[i][2]] += ev[i][1];
        const a = ev[i][0], b = ev[i + 1][0];
        if (!(b > a)) continue;
        let ok = true;
        for (let k = 0; k < n; k++) if (cov[k] !== 1) { ok = false; break; }
        if (!ok) continue;
        if (b - a > bestLen) { bestLen = b - a; best = (a + b) / 2; }
        if (cov[n] === 0 && b - a > bestFreeLen) { bestFreeLen = b - a; bestFree = (a + b) / 2; }
    }
    return bestFree ?? best;
}

function area2(uv) {
    let a = 0;
    for (let i = 0, n = uv.length; i < n; i++) {
        const p = uv[i], q = uv[(i + 1) % n];
        a += p[0] * q[1] - q[0] * p[1];
    }
    return a / 2;
}
function range(uv, c) {
    let mn = Infinity, mx = -Infinity;
    for (const p of uv) { if (p[c] < mn) mn = p[c]; if (p[c] > mx) mx = p[c]; }
    return [mn, mx];
}
function avg(uv, c) { let s = 0; for (const p of uv) s += p[c]; return s / uv.length; }
function shiftInto(uv, c, center, P) {
    const k = Math.round((avg(uv, c) - center) / P);
    if (k) for (const p of uv) p[c] -= k * P;
}
export function mkRing(uv, p3, cons) {
    return { uv, p3, c: new Array(uv.length).fill(cons) };
}

// --- Faces with seams in u and v ---
// A surface periodic in both directions (torus, swept closed profile, spline closed in u and v) with bounds that
// wrap around both periods. Disjoint closed curves on such a surface that do not bound a disc all wrap the same way
// (same (kU, kV) up to the sign) – then the face is cut to one period cell (periodicCell). The one exception is a
// face whose bounds are one u- and one v-seam of its own (full torus, each seam listed once, like the two circles of a
// full cylinder): the whole surface, opened along both seams (seamCell).
function periodicRings(surf, loops, uP, vP, defl, ang) {
    const W = loops.filter(L => L.kU || L.kV), holes = loops.filter(L => !L.kU && !L.kV);
    if (W.every(L => L.kU * W[0].kV === L.kV * W[0].kU)) return periodicCell(surf, loops, uP, vP, defl, ang);
    const Lu = W.find(L => Math.abs(L.kU) === 1 && !L.kV), Lv = W.find(L => Math.abs(L.kV) === 1 && !L.kU);
    if (W.length === 2 && Lu && Lv) return seamCell(Lu, Lv, holes, uP, vP);
    throw new Error('Face with seams in u and v not supported (bounds wrap in different directions)');
}

// Point i of a wrapping bound on the unwrapped (lifted) curve: index past n = one more round, shifted by the drift
function liftedAt(L, i, uP, vP) {
    const n = L.uv.length, k = Math.floor(i / n), q = L.uv[i - k * n];
    return [q[0] + k * L.kU * uP, q[1] + k * L.kV * vP];
}

// Full surface between a u-seam Lu and a v-seam Lv: the cell from their common point, Lu along the bottom (and,
// shifted by one period, reversed along the top), Lv along the right side (reversed along the left one) – both sides
// of each seam share their points
function seamCell(Lu, Lv, holes, uP, vP) {
    const nu = Lu.uv.length, nv = Lv.uv.length;
    // common point (vertex where the two seams cross)
    let bi = 0, bj = 0, bd = Infinity;
    for (let i = 0; i < nu; i++) for (let j = 0; j < nv; j++) {
        const d = dist2(Lu.p3[i], Lv.p3[j]);
        if (d < bd) { bd = d; bi = i; bj = j; }
    }
    // both seams in rising direction (+u resp. +v), from the common point once around
    const su = Lu.kU > 0 ? 1 : -1, sv = Lv.kV > 0 ? 1 : -1;
    const U = [], V = [];
    for (let m = 0; m <= nu; m++) { const i = bi + su * m; U.push({ uv: liftedAt(Lu, i, uP, vP), p3: Lu.p3[((i % nu) + nu) % nu] }); }
    for (let m = 0; m <= nv; m++) { const j = bj + sv * m; V.push({ uv: liftedAt(Lv, j, uP, vP), p3: Lv.p3[((j % nv) + nv) % nv] }); }
    // Lv onto the same period cell as Lu's start
    const du = Math.round((U[0].uv[0] - V[0].uv[0]) / uP) * uP, dv = Math.round((U[0].uv[1] - V[0].uv[1]) / vP) * vP;
    for (const q of V) { q.uv[0] += du; q.uv[1] += dv; }
    const uv = [], p3 = [];
    const push = (q, x, y) => { uv.push([q.uv[0] + x, q.uv[1] + y]); p3.push(q.p3); };
    for (let m = 0; m < nu; m++) push(U[m], 0, 0);    // bottom
    for (let m = 0; m < nv; m++) push(V[m], uP, 0);   // right
    for (let m = nu; m > 0; m--) push(U[m], 0, vP);   // top
    for (let m = nv; m > 0; m--) push(V[m], 0, 0);    // left
    const rings = [mkRing(uv, p3, 2)];
    const cu = U[0].uv[0] + uP / 2, cv = U[0].uv[1] + vP / 2;
    for (const L of holes) { shiftInto(L.uv, 0, cu, uP); shiftInto(L.uv, 1, cv, vP); rings.push(mkRing(L.uv, L.p3, 2)); }
    return rings;
}

// Cut position (mod P) in the middle of the largest gap between the occupied intervals [a, b] (points: a = b)
function freeCut(iv, P) {
    const spans = iv.map(([a, b]) => { const s0 = ((a % P) + P) % P; return [s0, s0 + Math.min(b - a, P)]; }).sort((x, y) => x[0] - y[0]);
    let end = spans[0][1];
    for (const [, e] of spans) end = Math.max(end, e - P);
    let best = -1, at = spans[0][0];
    for (let i = 1; i <= spans.length; i++) {
        const next = i < spans.length ? spans[i][0] : spans[0][0] + P;
        if (next - end > best) { best = next - end; at = (end + next) / 2; }
        if (i < spans.length) end = Math.max(end, spans[i][1]);
    }
    return at;
}

// Bounds wrapping the same way: the face cut to one period cell Q = [cu, cu + uP] × [cv, cv + vP]. Every bound is
// followed on the unwrapped surface and split where it crosses a cell side (the pieces moved into Q), the pieces are
// joined along the cell sides (counter-clockwise from an exit to the next entry – material on the left), holes that
// cross no side stay rings of their own. The cell sides are seams: sampled once (seamPoints), the opposite side gets
// the same points; an exit and the matching entry on the opposite side share their (interpolated) point.
function periodicCell(surf, loops, uP, vP, defl, ang) {
    const P = [uP, vP];
    // cut lines away from the holes and between the points of the wrapping bounds; v: between the places where the
    // bounds cross the u cut line – the cell corner lies on no bound (a bound through it ran into both ends of the
    // perimeter, its two corner copies got different points)
    const cut = [freeCut(loops.flatMap(L => (L.kU || L.kV) ? L.uv.map(p => [p[0], p[0]]) : [range(L.uv, 0)]), uP)];
    const atCut = [];
    for (const L of loops) {
        if (!L.kU && !L.kV) { atCut.push(range(L.uv, 1)); continue; }
        for (let i = 0; i < L.uv.length; i++) {
            const A = liftedAt(L, i, uP, vP), B = liftedAt(L, i + 1, uP, vP);
            const ka = Math.floor((A[0] - cut[0]) / uP), kb = Math.floor((B[0] - cut[0]) / uP);
            for (let m = Math.min(ka, kb) + 1; m <= Math.max(ka, kb); m++) {
                const v = A[1] + (B[1] - A[1]) * (cut[0] + m * uP - A[0]) / (B[0] - A[0]);
                atCut.push([v, v]);
            }
        }
    }
    cut.push(freeCut(atCut.length ? atCut : loops.flatMap(L => L.uv.map(p => [p[1], p[1]])), vP));
    const cellOf = (x, c) => Math.floor((x - cut[c]) / P[c]);
    const local = (X, cell) => [X[0] - cell[0] * uP, X[1] - cell[1] * vP];
    const chains = [], closed = [];
    for (const L of loops) {
        const n = L.uv.length, wraps = !!(L.kU || L.kV);
        const at = i => (wraps ? liftedAt(L, i, uP, vP) : L.uv[i % n]);
        const p3At = i => L.p3[i % n];
        const A0 = at(0), cell = [cellOf(A0[0], 0), cellOf(A0[1], 1)];
        const pieces = [];
        let cur = [{ uv: local(A0, cell), p3: p3At(0) }];
        const add = (uv, p) => { const l = cur[cur.length - 1]; if (!l || l.uv[0] !== uv[0] || l.uv[1] !== uv[1]) cur.push({ uv, p3: p }); };
        for (let i = 0; i < n; i++) {
            const A = at(i), B = at(i + 1), pa = p3At(i), pb = p3At(i + 1);
            const ev = [];
            for (let c = 0; c < 2; c++) {
                const ca = cellOf(A[c], c), cb = cellOf(B[c], c);
                if (ca === cb) continue;
                const d = cb > ca ? 1 : -1;
                for (let m = ca; m !== cb; m += d) {
                    const x = cut[c] + (d > 0 ? m + 1 : m) * P[c];
                    ev.push({ t: Math.min(Math.max((x - A[c]) / (B[c] - A[c]), 0), 1), c, d });
                }
            }
            ev.sort((a, b) => a.t - b.t);
            for (let e = 0; e < ev.length; e++) {
                // a crossing through a cell corner: both sides at once
                const group = [ev[e]];
                while (e + 1 < ev.length && ev[e + 1].t - ev[e].t < 1e-12) group.push(ev[++e]);
                const t = group[0].t, X = [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t];
                const X3 = t <= 0 ? pa : t >= 1 ? pb : [pa[0] + (pb[0] - pa[0]) * t, pa[1] + (pb[1] - pa[1]) * t, pa[2] + (pb[2] - pa[2]) * t];
                const out = local(X, cell);
                for (const g of group) out[g.c] = cut[g.c] + (g.d > 0 ? P[g.c] : 0);
                add(out, X3);
                pieces.push(cur);
                for (const g of group) cell[g.c] += g.d;
                const inn = local(X, cell);
                for (const g of group) inn[g.c] = cut[g.c] + (g.d > 0 ? 0 : P[g.c]);
                cur = [{ uv: inn, p3: X3 }];
            }
            if (i < n - 1 || pieces.length) add(local(B, cell), pb);
        }
        if (!pieces.length) { closed.push({ uv: cur.map(q => q.uv), p3: cur.map(q => q.p3) }); continue; }
        // the last piece runs on into the first one (the start point, one round later, in the same cell)
        pieces[0] = cur.concat(pieces[0].slice(1));
        for (const q of pieces) if (q.length >= 2) chains.push(q);
    }

    // perimeter position, counter-clockwise from the corner (cu, cv)
    const [cu, cv] = cut, per = 2 * (uP + vP);
    const sOf = q => {
        if (q[1] === cv && q[0] !== cu) return q[0] - cu;
        if (q[0] === cu + uP) return uP + (q[1] - cv);
        if (q[1] === cv + vP) return uP + vP + (cu + uP - q[0]);
        return 2 * uP + vP + (cv + vP - q[1]);
    };
    // nodes on the cell sides: one corner point, the seams sampled once and shared by opposite sides
    const corner = surf.eval(cu, cv);
    const nodes = [[0, [cu, cv], corner], [uP, [cu + uP, cv], corner], [uP + vP, [cu + uP, cv + vP], corner], [2 * uP + vP, [cu, cv + vP], corner]];
    const sideU = seamPoints(surf, [cu, cv], corner, [cu + uP, cv], corner, defl, ang);
    sideU.uv.forEach((w, i) => { nodes.push([w[0] - cu, [w[0], cv], sideU.p3[i]]); nodes.push([uP + vP + (cu + uP - w[0]), [w[0], cv + vP], sideU.p3[i]]); });
    const sideV = seamPoints(surf, [cu, cv], corner, [cu, cv + vP], corner, defl, ang);
    sideV.uv.forEach((w, i) => { nodes.push([uP + (w[1] - cv), [cu + uP, w[1]], sideV.p3[i]]); nodes.push([2 * uP + vP + (cv + vP - w[1]), [cu, w[1]], sideV.p3[i]]); });
    nodes.sort((a, b) => a[0] - b[0]);
    // nodes strictly after s0 up to s0 + d, counter-clockwise
    const ccwNodes = (s0, d, uv, p3) => {
        const sel = [];
        for (const nd of nodes) { const x = ((nd[0] - s0) % per + per) % per; if (x > 1e-12 * per && x < d - 1e-12 * per) sel.push([x, nd]); }
        sel.sort((a, b) => a[0] - b[0]);
        for (const [, nd] of sel) { uv.push(nd[1]); p3.push(nd[2]); }
    };
    const rings = [];
    const sIn = chains.map(ch => sOf(ch[0].uv)), sOut = chains.map(ch => sOf(ch[ch.length - 1].uv));
    const used = new Array(chains.length).fill(false);
    for (let k0 = 0; k0 < chains.length; k0++) {
        if (used[k0]) continue;
        const uv = [], p3 = [];
        let k = k0;
        for (let guard = 0; guard <= chains.length; guard++) {
            used[k] = true;
            for (const q of chains[k]) { uv.push(q.uv); p3.push(q.p3); }
            let next = -1, bd = Infinity;
            for (let j = 0; j < chains.length; j++) {
                if (used[j] && j !== k0) continue;
                const d = ((sIn[j] - sOut[k]) % per + per) % per;
                if (d < bd) { bd = d; next = j; }
            }
            if (next < 0) break;
            ccwNodes(sOut[k], bd, uv, p3);
            if (next === k0) break;
            k = next;
        }
        rings.push({ uv, p3 });
    }
    const all = [...rings, ...closed];
    let outers = all.filter(r => area2(r.uv) > 0);
    const inner = all.filter(r => !(area2(r.uv) > 0));
    if (!outers.length) {
        // only holes: the whole cell is the outer bound
        const uv = [], p3 = [];
        ccwNodes(-1e-9 * per, per, uv, p3);
        outers = [{ uv, p3 }];
    }
    const polys = outers.map(o => [mkRing(o.uv, o.p3, 2)]);
    for (const h of inner) {
        const X = [], Y = [];
        const k = outers.findIndex(o => {
            X.length = Y.length = 0;
            for (const q of o.uv) { X.push(q[0]); Y.push(q[1]); }
            return windingAt(X, Y, 0, X.length, h.uv[0][0], h.uv[0][1]) !== 0;
        });
        polys[k < 0 ? 0 : k].push(mkRing(h.uv, h.p3, 2));
    }
    if (polys.length === 1) return polys[0];
    const out = polys[0];
    out.multi = polys;
    return out;
}

// Band (opened outer ring between cut and cut+P) minus holes -> polygons [outer, ...holes]
function clipBand(ring, holeLoops, c, cut, P) {
    const keyOf = p => p[0].toFixed(9) + ',' + p[1].toFixed(9);
    const p3map = new Map();
    ring.uv.forEach((p, i) => { if (ring.p3[i]) p3map.set(keyOf(p), ring.p3[i]); });
    const clips = [];
    for (const L of holeLoops) {
        for (const k of [-1, 0, 1]) {
            const pts = L.uv.map((p, i) => {
                const q = [p[0], p[1]];
                q[c] += k * P;
                if (L.p3[i]) p3map.set(keyOf(q), L.p3[i]);   // periodic: same 3D point
                return q;
            });
            clips.push([pts]);
        }
    }
    let result;
    try {
        result = polygonClipping.difference([ring.uv.map(p => [p[0], p[1]])], ...clips);
    } catch (err) {
        throw new Error('Holes across the seam cannot be resolved: ' + err.message);
    }
    const eps = P * 1e-7;
    const onCut = x => Math.abs(x - cut) < eps || Math.abs(x - cut - P) < eps;
    const restore = collinearRestorer(p3map);
    const polys = result.map(poly => poly.map(r => {
        const pts = restore(r.slice(0, -1));   // rings are closed (first = last point)
        return {
            uv: pts,
            p3: pts.map(p => p3map.get(keyOf(p)) || null),
            c: pts.map((p, i) => (onCut(p[c]) && onCut(pts[(i + 1) % pts.length][c]) ? 1 : 2)),
        };
    })).filter(poly => poly.length && poly[0].uv.length >= 3);
    const out = polys[0] || [];
    out.multi = polys;
    return out;
}

// polygon-clipping removes exactly collinear points (e.g. a circle at constant v is a straight
// line in uv space) -> reinsert the original boundary points on every result edge
function collinearRestorer(p3map) {
    const cand = [];
    for (const k of p3map.keys()) { const [x, y] = k.split(',').map(Number); cand.push([x, y]); }
    return pts => {
        const out = [];
        for (let i = 0; i < pts.length; i++) {
            const a = pts[i], b = pts[(i + 1) % pts.length];
            out.push(a);
            const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy;
            if (l2 === 0) continue;
            const tol = 1e-9 * Math.sqrt(l2);
            const on = [];
            for (const q of cand) {
                const t = ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / l2;
                if (t <= 1e-9 || t >= 1 - 1e-9) continue;
                if (Math.abs((q[0] - a[0]) * dy - (q[1] - a[1]) * dx) / Math.sqrt(l2) > tol + 1e-12) continue;
                on.push([t, q]);
            }
            on.sort((x, y) => x[0] - y[0]);
            for (const [, q] of on) out.push(q);
        }
        return out;
    };
}

// Do boundary segments cross (of one ring with itself or of two rings)? Proper crossings
// (no touching at endpoints); segments distributed over a grid -> nearly linear.
function ringsCross(rings, out = null) {
    let n = 0;
    for (const R of rings) n += R.uv.length;
    if (n < 4) return false;
    const AX = new Float64Array(n), AY = new Float64Array(n), BX = new Float64Array(n), BY = new Float64Array(n);
    const RI = new Int32Array(n), II = new Int32Array(n), RN = new Int32Array(n);
    let k = 0, minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    rings.forEach((R, r) => {
        const m = R.uv.length;
        for (let i = 0; i < m; i++, k++) {
            const a = R.uv[i], b = R.uv[(i + 1) % m];
            AX[k] = a[0]; AY[k] = a[1]; BX[k] = b[0]; BY[k] = b[1]; RI[k] = r; II[k] = i; RN[k] = m;
            minX = Math.min(minX, a[0]); maxX = Math.max(maxX, a[0]); minY = Math.min(minY, a[1]); maxY = Math.max(maxY, a[1]);
        }
    });
    const G = Math.max(1, Math.ceil(Math.sqrt(n)));
    const cw = (maxX - minX) / G || 1, ch = (maxY - minY) / G || 1;
    const cells = new Map();
    for (let s = 0; s < n; s++) {
        const x0 = Math.min(G - 1, Math.floor((Math.min(AX[s], BX[s]) - minX) / cw)), x1 = Math.min(G - 1, Math.floor((Math.max(AX[s], BX[s]) - minX) / cw));
        const y0 = Math.min(G - 1, Math.floor((Math.min(AY[s], BY[s]) - minY) / ch)), y1 = Math.min(G - 1, Math.floor((Math.max(AY[s], BY[s]) - minY) / ch));
        for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
            const key = x * G + y;
            let c = cells.get(key);
            if (!c) cells.set(key, c = []);
            c.push(s);
        }
    }
    const orient = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    for (const c of cells.values()) {
        for (let i = 0; i < c.length; i++) {
            const s = c[i];
            for (let j = i + 1; j < c.length; j++) {
                const t = c[j];
                if (RI[s] === RI[t]) {   // adjacent segments of a ring share a point
                    const d = Math.abs(II[s] - II[t]);
                    if (d <= 1 || d === RN[s] - 1) continue;
                }
                const d1 = orient(AX[s], AY[s], BX[s], BY[s], AX[t], AY[t]), d2 = orient(AX[s], AY[s], BX[s], BY[s], BX[t], BY[t]);
                if (!((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0))) continue;
                const d3 = orient(AX[t], AY[t], BX[t], BY[t], AX[s], AY[s]), d4 = orient(AX[t], AY[t], BX[t], BY[t], BX[s], BY[s]);
                if (!((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) continue;
                if (!out) return true;
                out.push(RI[s], II[s], RI[t], II[t]);
            }
        }
    }
    return out ? out.length > 0 : false;
}

// Bounds crossing each other because two edges run closer together than their chord error (a thin face, e.g. a
// narrow ring between a circle and a toothed profile): sample the crossing boundary pieces finer with true curve
// points (halving their chord error per round) until no crossing remains. Points only this face has – the
// importer welds the neighbouring face to them (weldOpenChains). Cutting the polygon apart instead (repairRings)
// kept the crossing chords: a thin ring got up to twice its area, overlapping its neighbours.
// Returns true if the rings no longer cross (changed in place); otherwise they are left as they were – points only this
// face has would stay open where the polygon repair takes over (a thin band got dozens of open edges).
function splitCrossings(rings, segOf, surf, defl) {
    const uP = surf.uPeriod, vP = surf.vPeriod;
    const tiny2 = (defl * 1e-3) ** 2;
    const saved = rings.map(R => [R.uv.slice(), R.p3.slice(), R.c.slice()]);
    const fail = () => { rings.forEach((R, r) => { [R.uv, R.p3, R.c] = saved[r]; }); return false; };
    for (let round = 0; round < 6; round++) {
        const hits = [];
        if (!ringsCross(rings, hits)) return true;
        const per = rings.map(() => new Set());
        for (let k = 0; k < hits.length; k += 2) per[hits[k]].add(hits[k + 1]);
        let added = 0;
        per.forEach((set, r) => {
            const R = rings[r], n = R.uv.length;
            for (const i of [...set].sort((x, y) => y - x)) {
                const a = R.p3[i], b = R.p3[(i + 1) % n];
                const sg = a && b && segOf.get(a) && segOf.get(a).get(b);
                if (!sg) continue;
                const tm = (sg.t0 + sg.t1) / 2, pm = sg.f(tm);
                // a straight piece cannot be resolved by splitting
                if (dist2(pm, [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]) <= tiny2) continue;
                const ua = R.uv[i], ub = R.uv[(i + 1) % n];
                const g = surf.project(pm, ua);
                const uv = [g[0], g[1]];
                if (uP) uv[0] = wrapNear(uv[0], (ua[0] + ub[0]) / 2, uP);
                if (vP) uv[1] = wrapNear(uv[1], (ua[1] + ub[1]) / 2, vP);
                R.uv.splice(i + 1, 0, uv); R.p3.splice(i + 1, 0, pm); R.c.splice(i + 1, 0, R.c[i]);
                const m = segOf.get(a);
                m.set(pm, { f: sg.f, t0: sg.t0, t1: tm });
                segOf.set(pm, new Map([[a, { f: sg.f, t0: tm, t1: sg.t0 }], [b, { f: sg.f, t0: tm, t1: sg.t1 }]]));
                segOf.get(b).set(pm, { f: sg.f, t0: sg.t1, t1: tm });
                added++;
            }
        });
        if (!added) return fail();
    }
    return ringsCross(rings) ? fail() : true;
}

// Clean up the boundary polygon: outer ring minus holes with polygon-clipping (self-intersections
// by the nonzero rule) -> valid, non-intersecting polygons. Boundary points keep their
// 3D points (watertight), new points appear only at crossings. Result like clipBand (multi).
function repairRings(rings) {
    const keyOf = p => p[0].toFixed(9) + ',' + p[1].toFixed(9);
    const p3map = new Map();
    for (const R of rings) R.uv.forEach((p, i) => { if (R.p3[i]) p3map.set(keyOf(p), R.p3[i]); });
    const eps = ringsScale(rings) * 1e-9;
    const ring = R => mergeClose(R.uv.map(p => [p[0], p[1]]), eps);
    let result;
    try {
        result = polygonClipping.difference([ring(rings[0])], ...rings.slice(1).map(R => [ring(R)]));
    } catch {
        return null;
    }
    const restore = collinearRestorer(p3map);
    const polys = result.map(poly => poly.map(r => {
        const pts = restore(r.slice(0, -1));   // rings are closed (first = last point)
        return { uv: pts, p3: pts.map(p => p3map.get(keyOf(p)) || null), c: pts.map(() => 2) };
    })).filter(poly => poly.length && poly[0].uv.length >= 3);
    if (!polys.length) return null;
    const out = polys[0];
    out.multi = polys;
    return out;
}

// Largest extent of the rings' uv box
function ringsScale(rings) {
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const R of rings) for (const p of R.uv) {
        if (p[0] < u0) u0 = p[0];
        if (p[0] > u1) u1 = p[0];
        if (p[1] < v0) v0 = p[1];
        if (p[1] > v1) v1 = p[1];
    }
    return Math.max(u1 - u0, v1 - v0, 0) || 1;
}

// Consecutive points closer than eps → one (the first; also across the closing edge). A degenerate bound (a face
// of a test model: 2486 points on 8 distinct spots, 2478 segments ~1e-16 long running back and forth) took
// polygon-clipping 89 s; merged it is 8 points.
function mergeClose(points, eps) {
    const out = [];
    for (const p of points) {
        const q = out[out.length - 1];
        if (!q || Math.abs(p[0] - q[0]) > eps || Math.abs(p[1] - q[1]) > eps) out.push(p);
    }
    while (out.length > 1 && Math.abs(out[0][0] - out[out.length - 1][0]) <= eps && Math.abs(out[0][1] - out[out.length - 1][1]) <= eps) out.pop();
    return out;
}

// Does the area of the triangles match the area of the boundary polygon (outer ring minus holes)?
// If the triangulation flips (hole filled, ring empty, overlapping triangles), it deviates clearly.
function areaMatches(T, rings, su, sv) {
    const { X, Y } = T, V = T.mesh.V;
    let tri = 0;
    for (let t = 0; t < V.length; t += 3) {
        const a = V[t], b = V[t + 1], c = V[t + 2];
        tri += Math.abs((X[b] - X[a]) * (Y[c] - Y[a]) - (Y[b] - Y[a]) * (X[c] - X[a])) / 2;
    }
    let poly = Math.abs(area2(rings[0].uv));
    for (let r = 1; r < rings.length; r++) poly -= Math.abs(area2(rings[r].uv));
    poly *= su * sv;
    if (!(poly > 0)) return true;   // no meaningful reference (e.g. holes larger than the bound)
    return Math.abs(tri - poly) <= 0.02 * poly;
}

// Opens a wrapping bound at coordinate cut: result runs from cut to cut + dir*P.
// snap: open at the bound's own point nearest to cut instead of an interpolated point (result runs from that
// point's value to value + dir*P, all points of the bound in order, the point itself at both ends)
function openLoop(L, c, cut, P, dir, snap = false) {
    const n = L.uv.length;
    const drift = dir * P;
    // Extended sequence: points 0..n-1, then 0..n-1 + drift, …
    const val = i => L.uv[i % n][c] + Math.floor(i / n) * drift;
    // Shift the loop start value so that the cut lies in the first round
    const k = Math.floor((dir * (L.uv[0][c] - cut)) / P);
    const shift = -dir * k * P;
    const target = cut + drift; // value to cross (after shifting)
    let i0 = -1;
    for (let i = 0; i < 2 * n - 1; i++) {
        const a = val(i) + shift, b = val(i + 1) + shift;
        if (dir > 0 ? (a < target && b >= target) : (a > target && b <= target)) { i0 = i; break; }
    }
    if (i0 < 0) {
        // No cut found: return unchanged
        return { uv: L.uv.map(p => p.slice()), p3: L.p3.slice() };
    }
    if (snap) {
        const j = Math.abs(val(i0) + shift - target) <= Math.abs(val(i0 + 1) + shift - target) ? i0 : i0 + 1;
        const o = 1 - c, uv = [], p3 = [];
        for (let i = j; i <= j + n; i++) {
            const q = [0, 0];
            q[c] = val(i) + shift - drift; q[o] = L.uv[i % n][o];
            uv.push(q); p3.push(L.p3[i % n]);
        }
        return { uv, p3 };
    }
    const a = val(i0) + shift, b = val(i0 + 1) + shift;
    const f = b !== a ? (target - a) / (b - a) : 0;
    const pa = L.uv[i0 % n], pb = L.uv[(i0 + 1) % n];
    const o = 1 - c;
    const xo = pa[o] + (pb[o] - pa[o]) * f;
    const qa = L.p3[i0 % n], qb = L.p3[(i0 + 1) % n];
    const X3 = [qa[0] + (qb[0] - qa[0]) * f, qa[1] + (qb[1] - qa[1]) * f, qa[2] + (qb[2] - qa[2]) * f];
    const uv = [], p3 = [];
    const push = (cv, ov, p) => { const q = [0, 0]; q[c] = cv; q[o] = ov; uv.push(q); p3.push(p); };
    push(cut, xo, X3);
    // only points strictly between the two cut points (rounding at the seam could otherwise
    // sort a point in shifted by one period -> backward spike in the ring)
    const eps = P * 1e-9;
    const lo = Math.min(cut, target) + eps, hi = Math.max(cut, target) - eps;
    for (let i = i0 + 1; i <= i0 + n; i++) {
        const v = val(i) + shift - drift;
        if (v <= lo || v >= hi) continue;
        push(v, L.uv[i % n][o], L.p3[i % n]);
    }
    push(target, xo, X3);
    // remove duplicate end points
    const outUV = [], outP = [];
    for (let i = 0; i < uv.length; i++) {
        const prev = outUV[outUV.length - 1];
        if (prev && Math.abs(prev[0] - uv[i][0]) < 1e-12 && Math.abs(prev[1] - uv[i][1]) < 1e-12) continue;
        outUV.push(uv[i]); outP.push(p3[i]);
    }
    return { uv: outUV, p3: outP };
}

// Closes an opened bound via a domain limit (pole / surface edge). The seam from the bound's end to the limit and
// its twin from the limit back to the bound's start share their points (seamPoints).
function closeAt(a, c, cut, limit, surf, defl, ang) {
    const o = 1 - c;
    const uv = a.uv.slice(), p3 = a.p3.slice(), cons = [];
    for (let i = 0; i < uv.length - 1; i++) cons.push(2);
    const endC = uv[uv.length - 1][c];
    const lim = q => { const r = [0, 0]; r[c] = q; r[o] = limit; return r; };
    const s = seamPoints(surf, uv[uv.length - 1], p3[p3.length - 1], lim(endC), null, defl, ang);
    for (let i = 0; i < s.uv.length; i++) { uv.push(s.uv[i]); p3.push(s.p3[i]); cons.push(2); }
    cons.push(2);
    const n = Math.max(2, Math.ceil(Math.abs(endC - cut) / (Math.PI / 8)));
    // a pole (the limit maps to one point): one shared point – evaluated per u, the copies differed by rounding
    const pole = poleAt(surf, lim(endC), lim((endC + cut) / 2));
    // back along the limit
    for (let k = 0; k <= n; k++) {
        uv.push(lim(endC + (cut - endC) * k / n)); p3.push(pole); cons.push(1);
    }
    cons[cons.length - 1] = 2;
    for (let i = s.uv.length - 1; i >= 0; i--) {
        const q = s.uv[i].slice();
        q[c] += cut - endC;
        uv.push(q); p3.push(s.p3[i]); cons.push(2);
    }
    return { uv, p3, c: cons };
}

// Points strictly between the uv points p and q on the straight uv segment, sampled by its 3D shape like an edge
// (chord error, normal angle). For seams: both sides of a seam use the same points (bit-exact 3D positions) and
// are not split again by refine – splitting them there independently left cracks inside the face.
function seamPoints(surf, p, pp, q, pq, defl, ang) {
    const uv = [], p3 = [];
    const cosA = Math.cos(ang), d2 = defl * defl;
    // like refine: no angle test at a pole or cone apex (substitute normal)
    const node = (w, pw) => ({ w, p: pw || surf.eval(w[0], w[1]), n: surf.singular(w[0], w[1]) ? null : surf.normal(w[0], w[1]) });
    const rec = (A, B, depth) => {
        if (depth >= 12 || dist2(A.p, B.p) <= d2 * 0.01) return;
        const m = [(A.w[0] + B.w[0]) / 2, (A.w[1] + B.w[1]) / 2], M = node(m);
        const dx = (A.p[0] + B.p[0]) / 2 - M.p[0], dy = (A.p[1] + B.p[1]) / 2 - M.p[1], dz = (A.p[2] + B.p[2]) / 2 - M.p[2];
        if (dx * dx + dy * dy + dz * dz <= d2 && !(A.n && B.n && dot(A.n, B.n) < cosA)) return;
        rec(A, M, depth + 1);
        uv.push(m); p3.push(M.p);
        rec(M, B, depth + 1);
    };
    // base pieces: the seam of a closed surface can start and end at the same 3D point (a few first), splines start
    // with their knot spans (a midpoint test alone misses an S-shaped seam)
    let prev = node(p, pp);
    const last = node(q, pq);
    const N0 = dist2(prev.p, last.p) <= d2 ? 4 : 1;
    const ts = [];
    for (let k = 1; k < N0; k++) ts.push(k / N0);
    [surf.Uu, surf.Uv].forEach((knots, d) => {
        if (!knots || q[d] === p[d]) return;
        for (const kn of knots) { const t = (kn - p[d]) / (q[d] - p[d]); if (t > 1e-9 && t < 1 - 1e-9) ts.push(t); }
    });
    ts.sort((a, b) => a - b);
    ts.push(1);
    let tPrev = 0;
    for (const t of ts) {
        if (t - tPrev <= 1e-9) continue;
        const w = [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
        const cur = t === 1 ? last : node(w);
        rec(prev, cur, 0);
        if (t < 1) { uv.push(w); p3.push(cur.p); }
        prev = cur; tPrev = t;
    }
    return { uv, p3 };
}

// Ring around the whole parameter domain (face without bounds, or bounded by vertex loops only). Periodic
// directions: the two sides are one seam – sampled once, shared (seamPoints); other sides as before.
export function rectRing(surf, dom, defl, ang) {
    const [u0, u1, v0, v1] = dom;
    const uP = !!surf.uPeriod, vP = !!surf.vPeriod;
    const corners = new Map();
    const bottomPole = !vP && poleAt(surf, [u0, v0], [(u0 + u1) / 2, v0]), topPole = !vP && poleAt(surf, [u0, v1], [(u0 + u1) / 2, v1]);
    const corner = (u, v) => {
        const k = (uP || (v === v0 && bottomPole) || (v === v1 && topPole) ? u0 : u) + ',' + (vP ? v0 : v);
        let p = corners.get(k);
        if (!p) corners.set(k, p = surf.eval(u, v));
        return p;
    };
    const uv = [], p3 = [], c = [];
    const side = (from, to, twin, cons) => {
        // twin: points of the opposite side (reversed, moved onto this side)
        uv.push(from); p3.push(corner(from[0], from[1])); c.push(cons);
        if (twin) {
            for (let i = twin.uv.length - 1; i >= 0; i--) {
                const w = twin.uv[i];
                uv.push(twin.alongU ? [w[0], from[1]] : [from[0], w[1]]); p3.push(twin.p3[i]); c.push(cons);
            }
            return null;
        }
        if (cons === 2) {
            const s = seamPoints(surf, from, corner(from[0], from[1]), to, corner(to[0], to[1]), defl, ang);
            for (let i = 0; i < s.uv.length; i++) { uv.push(s.uv[i]); p3.push(s.p3[i]); c.push(2); }
            return s;
        }
        // a side collapsing to a pole (sphere): one shared point, like closeAt
        const n = 8, pole = poleAt(surf, from, [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]);
        for (let i = 1; i < n; i++) { uv.push([from[0] + (to[0] - from[0]) * i / n, from[1] + (to[1] - from[1]) * i / n]); p3.push(pole); c.push(1); }
        return null;
    };
    const bottom = side([u0, v0], [u1, v0], null, vP ? 2 : 1);
    if (bottom) bottom.alongU = true;
    const right = side([u1, v0], [u1, v1], null, uP ? 2 : 1);
    side([u1, v1], [u0, v1], bottom, vP ? 2 : 1);
    side([u0, v1], [u0, v0], right, uP ? 2 : 1);
    return { uv, p3, c };
}

// Boundary edges of a face (edges belonging to only one triangle) with the triangle's running direction,
// as pairs of local vertex indices – for the orientation matching of neighbouring faces (orientFaces
// in step-importer). Note: direction from the face normal instead of the triangle was worse (spline data).
export function boundaryEdges(indices, nv) {
    const seen = new Map();   // undirected key -> directed edge (a * nv + b), or -1 if used more than once
    for (let i = 0; i < indices.length; i += 3) {
        for (let k = 0; k < 3; k++) {
            const a = indices[i + k], b = indices[i + (k + 1) % 3];
            if (a === b) continue;
            const key = a < b ? a * nv + b : b * nv + a;
            seen.set(key, seen.has(key) ? -1 : a * nv + b);
        }
    }
    const out = [];
    for (const d of seen.values()) if (d >= 0) out.push(Math.floor(d / nv), d % nv);
    return out;
}
