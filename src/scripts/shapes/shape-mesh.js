// Base geometry → triangles (pure – runs in Node for tests; notes/scene-state.md "Shapes"): surfaces of revolution from
// B-spline, arc or ellipse profiles, spheres, a plate with rounded edges on feet, a box, and the union of a hollow body with
// a foot. Everything is evaluated from the description: exact normals, UVs by rule, as many triangles as the tolerance asks for.
//
// buildShape(shape, tolerance) → { P, N, U, I } (positions in mm, normals, UVs, triangle indices)
// tolerance: largest distance between a triangle's edge and the true surface, in mm.

const RAD = Math.PI / 180;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = a => { const l = Math.hypot(...a) || 1; return a.map(x => x / l); };
const range = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const emptyMesh = () => ({ P: [], N: [], U: [], I: [] });

/** Segments of a full circle whose chords stay within the tolerance. */
function segments(r, tolerance, min = 12) {
    return Math.max(min, Math.ceil(Math.PI / Math.acos(Math.max(0, 1 - tolerance / Math.max(r, tolerance)))));
}

// --- Profiles: rows { r, t: distance from and place along the axis, nr, nt: normal, v, s: place on the spline } ---

/** Uniform cubic B-spline through the control points [r, t, v]; open ones end at their first and last point. */
function splineAt(points, closed, s) {
    const n = points.length, i = Math.floor(s), f = s - i, g = 1 - f;
    const at = k => {
        if (closed) return points[((k % n) + n) % n];
        if (k < 0) return points[1].map((x, j) => 2 * points[0][j] - x);
        if (k >= n) return points[n - 2].map((x, j) => 2 * points[n - 1][j] - x);
        return points[k];
    };
    const p = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    const w = [g ** 3 / 6, (3 * f ** 3 - 6 * f * f + 4) / 6, (-3 * f ** 3 + 3 * f * f + 3 * f + 1) / 6, f ** 3 / 6];
    const d = [-g * g / 2, (3 * f * f - 4 * f) / 2, (-3 * f * f + 2 * f + 1) / 2, f * f / 2];
    const sum = (weights, k) => p.reduce((a, q, j) => a + q[k] * weights[j], 0);
    const dr = sum(d, 0), dt = sum(d, 1), l = Math.hypot(dr, dt) || 1;
    return { r: Math.max(0, sum(w, 0)), t: sum(w, 1), v: sum(w, 2), dr: dr / l, dt: dt / l, nr: dt / l, nt: -dr / l, s };
}
// each span in as many steps as the tolerance needs (and no step turns by more than ~25°)
function splineProfile(points, closed, tolerance, from = 0) {
    const rows = [], spans = closed ? points.length : points.length - 1, at = s => splineAt(points, closed, s);
    const tooCoarse = (i, m) => range(m, k => {
        const a = at(i + k / m), b = at(i + (k + 1) / m), c = at(i + (k + 0.5) / m);
        return Math.hypot(c.r - (a.r + b.r) / 2, c.t - (a.t + b.t) / 2) > tolerance || a.nr * b.nr + a.nt * b.nt < 0.9;
    }).some(Boolean);
    for (let i = 0; i < spans; i++) {
        let m = 1;
        while (m < 64 && tooCoarse(i, m)) m++;
        for (let k = 0; k < m; k++) if (i + k / m >= from) rows.push(at(i + k / m));
    }
    if (!closed) rows.push(at(spans));
    return rows;
}
/** Arc about the origin of the axis, angles in degrees from the axis; side −1: normals to the inside. */
function arcProfile(r, from, to, tolerance, side = 1) {
    const n = Math.max(2, Math.ceil(segments(r, tolerance) * Math.abs(to - from) / 360));
    return range(n + 1, k => {
        const angle = from + (to - from) * k / n, sin = Math.sin(angle * RAD), cos = Math.cos(angle * RAD);
        return { r: r * sin, t: r * cos, nr: side * sin, nt: side * cos, v: angle };
    });
}
function ellipseProfile({ r, t, a, b }, [v0, dv], tolerance) {
    const n = segments(Math.max(a, b), tolerance, 8);
    return range(n, k => {
        const h = k / n * 2 * Math.PI, cos = Math.cos(h), sin = Math.sin(h), l = Math.hypot(cos / a, sin / b);
        return { r: r + a * cos, t: t + b * sin, nr: cos / a / l, nt: sin / b / l, v: v0 + dv * sin };
    });
}
/** A cap cut out of a spherical shell (radii outer/inner, half opening angle in degrees) with rounded edges. */
function capProfile({ outer, inner, half, edge }, tolerance) {
    const H = half * RAD, out = [Math.sin(H), Math.cos(H)], side = [Math.cos(H), -Math.sin(H)], steps = 6;
    const corner = (radius, dir) => range(steps, k => {
        const h = (dir > 0 ? (k + 1) / steps : 1 - (k + 1) / steps) * Math.PI / 2, o = Math.cos(h) * dir, q = Math.sin(h);
        const nr = o * out[0] + q * side[0], nt = o * out[1] + q * side[1], c = radius - dir * edge, b = H - edge / radius;
        return { r: c * Math.sin(b) + edge * nr, t: c * Math.cos(b) + edge * nt, nr, nt, v: 0 };
    });
    return [...arcProfile(outer, 0, half - edge / outer / RAD, tolerance), ...corner(outer, 1), ...corner(inner, -1),
        ...arcProfile(inner, half - edge / inner / RAD, 0, tolerance, -1)];
}
function profileOf(shape, tolerance) {
    if (shape.spline) return splineProfile(shape.spline, shape.closed, tolerance);
    if (shape.arc) return arcProfile(shape.arc.r, shape.arc.from, shape.arc.to, tolerance).map(q => ({ ...q, v: shape.v ? shape.v[0] + shape.v[1] * q.v : 0 }));
    if (shape.ellipse) return ellipseProfile(shape.ellipse, shape.v || [0, 0], tolerance);
    return capProfile(shape.cap, tolerance);
}

// --- Surfaces of revolution ---

function axisFrame(axis) {
    const a = unit(axis), x = Math.abs(a[1]) < 0.99 ? unit(cross(a, [0, 1, 0])) : [0, 0, 1];
    return { a, x, y: cross(a, x) };
}
function pointAt(shape, frame, row, degrees) {
    const cos = Math.cos(degrees * RAD), sin = Math.sin(degrees * RAD), out = [0, 1, 2].map(k => frame.x[k] * cos + frame.y[k] * sin);
    return { out, at: [0, 1, 2].map(k => shape.at[k] + frame.a[k] * row.t + out[k] * row.r) };
}
/** u = turns · angle / 360 + start, v from the profile; `planar`: two planes [x, y, z, offset] instead. → index */
function addPoint(mesh, shape, frame, row, degrees) {
    const { out, at } = pointAt(shape, frame, row, degrees), [turns, start] = shape.u || [1, 0];
    mesh.P.push(...at);
    mesh.N.push(...[0, 1, 2].map(k => frame.a[k] * row.nt + out[k] * row.nr));
    if (shape.planar) { const d = sub(at, shape.at); mesh.U.push(...shape.planar.map(w => dot(w, d) + w[3])); }
    else mesh.U.push(turns * degrees / 360 + start, row.v);
    mesh.places?.push(degrees, row.s ?? 0);
    return mesh.P.length / 3 - 1;
}
function lathe(shape, tolerance) {
    const rows = profileOf(shape, tolerance), frame = axisFrame(shape.axis), mesh = { ...emptyMesh(), places: [] };
    const n = segments(shape.arc?.r ?? Math.max(...rows.map(q => q.r)), tolerance, 24);
    if (shape.closed || shape.ellipse) rows.push({ ...rows[0], s: shape.spline?.length ?? 0 });
    for (const row of rows) for (let j = 0; j <= n; j++) addPoint(mesh, shape, frame, row, j / n * 360);
    for (let i = 0; i < rows.length - 1; i++) for (let j = 0; j < n; j++) {
        const a = i * (n + 1) + j, c = a + n + 1;
        if (rows[i].r > 1e-6) mesh.I.push(a, a + 1, c + 1);
        if (rows[i + 1].r > 1e-6) mesh.I.push(a, c + 1, c);
    }
    return mesh;
}

// --- Union: hollow body + foot on a vertical axis ---
// The outer side of the body is cut open on a circle around the foot's axis; from every point of that circle a curve runs,
// tangential to the body, into the foot's profile (at its second control point). One closed surface – glass needs that.

function union({ body, foot, blend }, tolerance) {
    const shell = lathe(body, tolerance), frame = axisFrame(body.axis), mesh = { ...shell, I: [] };
    const loop = cutOpen(mesh, shell.I, body, frame, foot, blend);
    const [turns, start] = foot.u, rows = splineProfile(foot.spline, false, tolerance, 1).map(q => ({ ...q, nr: -q.nr, nt: -q.nt }));
    const end = rows[0], steps = Math.max(6, Math.ceil(Math.sqrt(30 / tolerance) / 5)), rings = [];
    const angles = [...loop.map(q => q.angle), loop[0].angle + 2 * Math.PI];
    for (let k = 0; k < steps; k++) {
        const f = k / steps, h = [2 * f ** 3 - 3 * f * f + 1, f ** 3 - 2 * f * f + f, -2 * f ** 3 + 3 * f * f, f ** 3 - f * f];
        const d = [6 * f * f - 6 * f, 3 * f * f - 4 * f + 1, -6 * f * f + 6 * f, 3 * f * f - 2 * f];
        rings.push(angles.map((angle, j) => {
            const { i } = loop[j % loop.length], out = [Math.sin(angle), 0, Math.cos(angle)];
            const p0 = mesh.P.slice(i * 3, i * 3 + 3), n0 = mesh.N.slice(i * 3, i * 3 + 3), nr = dot(n0, out), l = Math.hypot(nr, n0[1]);
            const curve = w => [0, 1].map(c => [blend.radius, p0[1]][c] * w[0] + [n0[1] / l, -nr / l][c] * blend.start * w[1] + [end.r, end.t][c] * w[2] + [end.dr, end.dt][c] * blend.end * w[3]);
            const [r, y] = curve(h), [tr, ty] = curve(d), tl = Math.hypot(tr, ty), rest = sub(n0, [out[0] * nr, n0[1], out[2] * nr]);
            mesh.P.push(...(k ? [foot.at[0] + out[0] * r, y, foot.at[2] + out[2] * r] : p0));
            mesh.N.push(...(k ? unit([0, 1, 2].map(c => -out[c] * ty / tl + (c === 1 ? tr / tl : 0) + rest[c] * (1 - f))) : n0));
            mesh.U.push(turns * angle / 2 / Math.PI + start, end.v + (1 - f) * blend.v);
            return mesh.P.length / 3 - 1;
        }));
    }
    for (let k = 0; k < steps - 1; k++) strip(mesh.I, rings[k], rings[k + 1], angles, angles);
    const n = segments(Math.max(...rows.map(q => q.r)), tolerance, 24), footFrame = axisFrame(foot.axis);
    const footAngles = range(n + 1, j => angles[0] + j / n * 2 * Math.PI);
    const grid = rows.map(row => footAngles.map(angle => addPoint(mesh, foot, footFrame, row, angle / RAD)));
    strip(mesh.I, rings[steps - 1], grid[0], angles, footAngles);
    for (let k = 0; k < grid.length - 1; k++) for (let j = 0; j < n; j++) {
        const [a, b] = grid[k].slice(j, j + 2), [c, d] = grid[k + 1].slice(j, j + 2);
        mesh.I.push(a, b, rows[k + 1].r > 1e-6 ? d : c);
        if (rows[k + 1].r > 1e-6) mesh.I.push(a, d, c);
    }
    return mesh;
}
// triangles between two rings with different numbers of points, by angle
function strip(I, a, b, angleA, angleB) {
    let i = 0, j = 0;
    while (i < a.length - 1 || j < b.length - 1) {
        if (j >= b.length - 1 || (i < a.length - 1 && angleA[i + 1] <= angleB[j + 1])) { I.push(a[i], a[i + 1], b[j]); i++; }
        else { I.push(a[i], b[j + 1], b[j]); j++; }
    }
}
/** Cuts the body's triangles at the circle (points exactly on surface and circle) → the circle's points { i, angle } in order. */
function cutOpen(mesh, triangles, body, frame, foot, { radius, outside }) {
    const beside = at => Math.hypot(at[0] - foot.at[0], at[2] - foot.at[2]) - radius;
    const keep = range(mesh.P.length / 3, i => {
        const at = mesh.P.slice(i * 3, i * 3 + 3);
        return at[1] > body.at[1] || Math.hypot(...sub(at, body.at)) < outside || beside(at) >= 0;
    });
    const cuts = new Map();
    const cutAt = (i, j) => {
        const key = i < j ? `${i},${j}` : `${j},${i}`;
        if (cuts.has(key)) return cuts.get(key);
        const place = f => [0, 1].map(k => mesh.places[i * 2 + k] * (1 - f) + mesh.places[j * 2 + k] * f);
        let lo = 0, hi = 1;
        for (let k = 0; k < 40; k++) {
            const f = (lo + hi) / 2, [degrees, s] = place(f);
            if (beside(pointAt(body, frame, splineAt(body.spline, true, s), degrees).at) >= 0 === keep[i]) lo = f; else hi = f;
        }
        const [degrees, s] = place((lo + hi) / 2), index = addPoint(mesh, body, frame, splineAt(body.spline, true, s), degrees);
        cuts.set(key, index);
        return index;
    };
    const kept = [];
    for (let t = 0; t < triangles.length; t += 3) {
        const corners = [];
        for (let k = 0; k < 3; k++) {
            const a = triangles[t + k], b = triangles[t + (k + 1) % 3];
            if (keep[a]) corners.push(a);
            if (keep[a] !== keep[b]) corners.push(cutAt(a, b));
        }
        for (let k = 1; k < corners.length - 1; k++) kept.push(corners[0], corners[k], corners[k + 1]);
    }
    // points of the circle that nearly coincide become one
    const points = [...cuts.values()].map(i => ({ i, angle: Math.atan2(mesh.P[i * 3] - foot.at[0], mesh.P[i * 3 + 2] - foot.at[2]) })).sort((a, b) => a.angle - b.angle);
    const gap = 2 * Math.PI / points.length * 0.35, joined = new Map(), loop = [];
    for (const q of points) {
        const last = loop.at(-1);
        if (last && q.angle - last.angle < gap) joined.set(q.i, last.i); else loop.push(q);
    }
    if (loop.length > 1 && loop[0].angle + 2 * Math.PI - loop.at(-1).angle < gap) {
        const q = loop.pop();
        for (const [from, to] of joined) if (to === q.i) joined.set(from, loop[0].i);
        joined.set(q.i, loop[0].i);
    }
    for (let t = 0; t < kept.length; t += 3) {
        const [a, b, c] = kept.slice(t, t + 3).map(i => joined.get(i) ?? i);
        if (a !== b && b !== c && a !== c) mesh.I.push(a, b, c);
    }
    return loop;
}

// --- Spheres, plate, box ---

/** `inside`: normals to the centre – air bubbles in glass. */
function spheres({ list, inside = false }, tolerance) {
    const mesh = emptyMesh(), side = inside ? -1 : 1;
    for (const [x, y, z, r] of list) {
        const n = segments(r, tolerance, 8), m = Math.ceil(n / 2), first = mesh.P.length / 3;
        for (let i = 0; i <= m; i++) for (let j = 0; j <= n; j++) {
            const a = i / m * Math.PI, b = j / n * 2 * Math.PI, d = [Math.sin(a) * Math.sin(b), Math.cos(a), Math.sin(a) * Math.cos(b)];
            mesh.P.push(x + d[0] * r, y + d[1] * r, z + d[2] * r);
            mesh.N.push(...d.map(q => q * side));
            mesh.U.push(j / n, 1 - i / m);
        }
        for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) {
            const a = first + i * (n + 1) + j, c = a + n + 1;
            if (i) mesh.I.push(a, c, a + 1);
            if (i < m - 1) mesh.I.push(a + 1, c, c + 1);
        }
    }
    return mesh;
}
/** Box min…max, edges rounded by `round` (0 = sharp), `uv`: [scale, offset] of the planar UVs per side; feet = cylinders with rounded edges below
 *  (`top` a little under the box: bodies of glass that overlap would be wrong). */
function box({ min, max, round = 0, uv: [scale, offset] = [0.01, 0], feet = null }, tolerance) {
    const mesh = emptyMesh(), k = round ? Math.max(2, Math.ceil(segments(round, tolerance, 8) / 4)) : 0;
    const low = min.map(x => x + round), high = max.map(x => x - round);
    // per side a grid: the flat face and half of each rounding (direction · round around the inner box)
    const steps = round ? [...range(k + 1, i => [0, -Math.tan((1 - i / k) * Math.PI / 4)]), ...range(k + 1, i => [1, Math.tan(i / k * Math.PI / 4)])] : [[0, 0], [1, 0]];
    for (let axis = 0; axis < 3; axis++) for (const side of [-1, 1]) {
        const u = (axis + 1) % 3, v = (axis + 2) % 3, first = mesh.P.length / 3, n = steps.length;
        for (const [a, x] of steps) for (const [b, y] of steps) {
            const d = [0, 0, 0];
            d[axis] = side; d[u] = x; d[v] = y;
            const normal = unit(d), at = [0, 0, 0];
            at[axis] = (side > 0 ? high : low)[axis] + normal[axis] * round;
            at[u] = (a ? high : low)[u] + normal[u] * round;
            at[v] = (b ? high : low)[v] + normal[v] * round;
            mesh.P.push(...at);
            mesh.N.push(...normal);
            const from = [at[0] - min[0], at[1] - min[1], max[2] - at[2]].map(q => q * scale + offset);
            mesh.U.push(...(axis === 1 ? [from[0], from[2]] : axis === 0 ? [from[2], from[1]] : [from[0], from[1]]));
        }
        for (let i = 0; i < n - 1; i++) for (let j = 0; j < n - 1; j++) { const a = first + i * n + j, b = a + n; mesh.I.push(a, b, b + 1, a, b + 1, a + 1); }
    }
    for (const [x, z] of feet?.at || []) {
        const { r, top, bottom, round: e } = feet, n = segments(r, tolerance, 24), first = mesh.P.length / 3;
        // [radius, height, normal outwards, normal up] from the middle of the top to the middle of the bottom
        const edge = (y, from) => range(5, i => { const a = (from - i / 4 * 90) * RAD; return [r - e + e * Math.cos(a), y + e * Math.sin(a), Math.cos(a), Math.sin(a)]; });
        const rows = [[0, top, 0, 1], ...edge(top - e, 90), ...edge(bottom + e, 0), [0, bottom, 0, -1]];
        for (const [rr, y, nr, ny] of rows) for (let j = 0; j <= n; j++) {
            const a = j / n * 2 * Math.PI, sin = Math.sin(a), cos = Math.cos(a);
            mesh.P.push(x + sin * rr, y, z + cos * rr);
            mesh.N.push(sin * nr, ny, cos * nr);
            mesh.U.push(...(nr > 0.99 ? [a * r * scale, y * scale] : [sin * rr * scale, cos * rr * scale]));
        }
        for (let i = 0; i < rows.length - 1; i++) for (let j = 0; j < n; j++) {
            const a = first + i * (n + 1) + j, c = a + n + 1;
            if (rows[i][0]) mesh.I.push(a, c, a + 1);
            if (rows[i + 1][0]) mesh.I.push(a + 1, c, c + 1);
        }
    }
    return mesh;
}

const BUILDERS = { lathe, union, spheres, box };

/** @returns {{ P: number[], N: number[], U: number[], I: number[] }} triangles facing along their normals, no degenerate ones */
export function buildShape(shape, tolerance) {
    const build = Object.hasOwn(BUILDERS, shape?.type) && BUILDERS[shape.type];
    if (!build) throw new Error(`Unknown shape "${shape?.type}"`);
    const { P, N, U, I } = build(shape, tolerance), out = [];
    // a profile may run either way round: normals to the outside (positive volume), an open cap keeps its own
    if (shape.type === 'lathe' && !shape.arc && volume(P, I, N) < 0) for (let i = 0; i < N.length; i++) N[i] = -N[i];
    for (let t = 0; t < I.length; t += 3) {
        const [a, b, c] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3], n = faceNormal(P, a, b, c);
        if (Math.hypot(...n) < 1e-9) continue;
        const along = n[0] * (N[a] + N[b] + N[c]) + n[1] * (N[a + 1] + N[b + 1] + N[c + 1]) + n[2] * (N[a + 2] + N[b + 2] + N[c + 2]);
        out.push(I[t], along < 0 ? I[t + 2] : I[t + 1], along < 0 ? I[t + 1] : I[t + 2]);
    }
    return { P, N, U, I: out };
}
const faceNormal = (P, a, b, c) => cross([P[b] - P[a], P[b + 1] - P[a + 1], P[b + 2] - P[a + 2]], [P[c] - P[a], P[c + 1] - P[a + 1], P[c + 2] - P[a + 2]]);
// volume enclosed with every triangle seen from the side its normals point to
function volume(P, I, N) {
    let sum = 0;
    for (let t = 0; t < I.length; t += 3) {
        const [a, b, c] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3], n = faceNormal(P, a, b, c);
        const v = dot(P.slice(a, a + 3), n) / 6;
        sum += dot(n, [N[a] + N[b] + N[c], N[a + 1] + N[b + 1] + N[c + 1], N[a + 2] + N[b + 2] + N[c + 2]]) < 0 ? -v : v;
    }
    return sum;
}
