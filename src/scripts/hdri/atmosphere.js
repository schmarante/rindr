// Physical sky of the HDRI editor (Sonne & Himmel, model 'physical' – notes/hdri-editor.md): light scattered in a
// spherical atmosphere around the earth, single and multiple scattering, own implementation after the published
// methods (Bruneton & Neyret 2008 "Precomputed Atmospheric Scattering": the atmosphere and its constants;
// Hillaire 2020 "A Scalable and Production Ready Sky and Atmosphere Rendering Technique": multiple scattering as a
// small table instead of iterated scattering orders). No DOM/three – runs in the HDRI worker and in Node tests.
//   - Air (Rayleigh, scale height 8 km), aerosols (Mie, 1.2 km, mostly forward, a little absorbing) and ozone (a layer
//     at 25 km that absorbs red/green – the blue of the sky with the sun low, the twilight colours)
//   - optical depth table (height × direction, built once): transmittance to the sun from any point; rays below the
//     horizon of their point see the ground → no sun (the earth's shadow – the sky after sunset)
//   - multiple scattering table (height × sun angle, Hillaire's Ψms): light scattered twice and more, isotropic, incl.
//     the light the ground reflects (albedo = ground colour); rebuilt when haze or ground colour change
//   - sky radiance: a march along the view ray from the ground to the top of the atmosphere, quadratic steps (dense
//     near the ground where the air is dense)
// Units: radiance per unit of solar irradiance at the top of the atmosphere (× SOLAR, the sun's colour above the air);
// hdri-render.js scales it to the editor's brightness.

const R_G = 6360e3, R_T = 6460e3, TOP = R_T - R_G;          // ground and top radius (m)
const RAY_S = [5.802e-6, 13.558e-6, 33.1e-6], RAY_H = 8000;  // Rayleigh scattering per m (680/550/440 nm), height
const MIE_S = 3.996e-6, MIE_E = 4.44e-6, MIE_H = 1200, MIE_G = 0.8;
const OZONE = [0.650e-6, 1.881e-6, 0.085e-6], OZ_C = 25e3, OZ_W = 15e3;   // absorption, tent profile
/** solar irradiance above the atmosphere (relative, the same wavelengths) */
export const SOLAR = [1.474, 1.8504, 1.91198];
const R0 = R_G + 2;                                           // the viewer: 2 m above the ground

/** aerosol amount (× the standard clear atmosphere) from the editor's haze (turbidity 1 … 10): the Mie coefficient
 *  of the analytic sky models is linear in the turbidity (0.6544 T − 0.651) – normalised at T = 2 (clear) */
export const mieAmount = turbidity => Math.max((0.6544 * turbidity - 0.651) / 0.6578, 0);

const INV4PI = 1 / (4 * Math.PI);
const rayleighPhase = c => 3 / (16 * Math.PI) * (1 + c * c);
// Cornette-Shanks (a Henyey-Greenstein with the Rayleigh-like 1 + cos² factor – Bruneton's choice)
const miePhase = c => {
    const g2 = MIE_G * MIE_G;
    return 3 / (8 * Math.PI) * (1 - g2) * (1 + c * c) / ((2 + g2) * Math.pow(1 + g2 - 2 * MIE_G * c, 1.5));
};

/** distance from radius r along μ (cos to the zenith) to the top of the atmosphere */
function distToTop(r, mu) {
    const d = r * r * (mu * mu - 1) + R_T * R_T;
    return Math.max(-r * mu + Math.sqrt(Math.max(d, 0)), 0);
}
/** distance to the ground, or -1 if the ray misses it */
function distToGround(r, mu) {
    if (mu >= 0) return -1;
    const d = r * r * (mu * mu - 1) + R_G * R_G;
    return d < 0 ? -1 : Math.max(-r * mu - Math.sqrt(d), 0);
}
const horizonMu = r => -Math.sqrt(Math.max(1 - (R_G / r) ** 2, 0));

// --- optical depth: [Rayleigh, Mie, ozone] density integrated from (height, μ) to the top; independent of haze ---
// rows: height h = TOP · u² (dense near the ground); columns: μ from the horizon of that height up, s = u²
const NH = 64, NMU = 128;
let depthLut = null;

function densityR(h) { return Math.exp(-h / RAY_H); }
function densityM(h) { return Math.exp(-h / MIE_H); }
function densityO(h) { return Math.max(0, 1 - Math.abs(h - OZ_C) / OZ_W); }

// from t0 towards t1 along the ray, steps dense near t0 (the lowest point of the segment)
function addSegment(r, mu, t0, t1, acc) {
    const n = 96, len = t1 - t0;
    if (len === 0) return;
    for (let k = 0; k < n; k++) {
        const x = (k + 0.5) / n, t = t0 + len * x * x, dt = Math.abs(len) * 2 * x / n;
        const h = Math.sqrt(r * r + t * t + 2 * r * t * mu) - R_G;
        acc[0] += densityR(h) * dt; acc[1] += densityM(h) * dt; acc[2] += densityO(h) * dt;
    }
}

function buildDepthLut() {
    const lut = new Float32Array(NH * NMU * 3), acc = [0, 0, 0];
    for (let j = 0; j < NH; j++) {
        const u = j / (NH - 1), r = R_G + TOP * u * u, muH = horizonMu(r);
        for (let i = 0; i < NMU; i++) {
            const s = (i / (NMU - 1)) ** 2, mu = muH + s * (1 - muH);
            const d = distToTop(r, mu), tLow = Math.min(Math.max(-r * mu, 0), d);   // closest point to the centre
            acc[0] = acc[1] = acc[2] = 0;
            addSegment(r, mu, tLow, 0, acc);
            addSegment(r, mu, tLow, d, acc);
            const o = (j * NMU + i) * 3;
            lut[o] = acc[0]; lut[o + 1] = acc[1]; lut[o + 2] = acc[2];
        }
    }
    return lut;
}

// optical depths at (r, μ) into out (bilinear) – false if the ray hits the ground (no sun)
function depthAt(r, mu, out) {
    const h = Math.min(Math.max(r - R_G, 0), TOP);
    const muH = horizonMu(R_G + h);
    if (mu < muH) return false;
    const fy = Math.sqrt(h / TOP) * (NH - 1), j0 = Math.min(Math.floor(fy), NH - 2), ty = fy - j0;
    const fx = Math.sqrt(Math.min((mu - muH) / (1 - muH), 1)) * (NMU - 1), i0 = Math.min(Math.floor(fx), NMU - 2), tx = fx - i0;
    const lut = depthLut;
    const a = (j0 * NMU + i0) * 3, b = a + 3, c = a + NMU * 3, d = c + 3;
    for (let k = 0; k < 3; k++) {
        out[k] = (lut[a + k] * (1 - tx) + lut[b + k] * tx) * (1 - ty) + (lut[c + k] * (1 - tx) + lut[d + k] * tx) * ty;
    }
    return true;
}

// --- one atmosphere: haze + ground albedo → extinction, multiple scattering table ---
// multiple scattering table: full (~80 ms, Node), and a coarse one while dragging haze / ground colour (~30 ms) –
// measured against 64 × 256 directions × 128 × 48: below 1 % mean down to the sun 3° under the horizon
export const MS_FULL = { heights: 32, suns: 64, dirs: 32, steps: 12 };
export const MS_FAST = { heights: 16, suns: 32, dirs: 32, steps: 12 };
// sun columns: cos of the sun μs = v · |v|^(p−1), v = 2u − 1 – dense around the horizon, where the terminator of every
// height lies (0 at the ground, −0.18 at the top) and the light of the twilight changes fast
const MS_POW = 2;
const msMu = u => { const v = 2 * u - 1; return Math.sign(v) * Math.abs(v) ** MS_POW; };
const msU = mu => (Math.sign(mu) * Math.abs(mu) ** (1 / MS_POW) + 1) / 2;

export class Atmosphere {
    constructor(mie, albedo, ms = MS_FULL) {
        depthLut ??= buildDepthLut();
        this.mie = mie;
        this.mieS = MIE_S * mie;
        this.mieE = MIE_E * mie;
        this.albedo = albedo;
        this._d = [0, 0, 0];
        this._tSun = [0, 0, 0]; this._psi = [0, 0, 0]; this._T = [0, 0, 0];
        this.msH = ms.heights;
        this.msMu = ms.suns;
        this.ms = this._buildMultipleScattering(ms);
    }

    /** transmittance from (r, μ) to the top into out (0 if the ray hits the ground) */
    transmittance(r, mu, out) {
        const d = this._d;
        if (!depthAt(r, mu, d)) { out[0] = out[1] = out[2] = 0; return out; }
        for (let c = 0; c < 3; c++) out[c] = Math.exp(-(RAY_S[c] * d[0] + this.mieE * d[1] + OZONE[c] * d[2]));
        return out;
    }

    // Ψms (Hillaire 2020, eq. 10): second-order light at a point, isotropic, for a unit sun – divided by (1 − f) for
    // all higher orders (geometric series of the share f the surroundings scatter back). Table: height × cos of the sun
    _buildMultipleScattering({ heights: NH_MS, suns: NMU_MS, dirs: MS_DIRS, steps: MS_STEPS }) {
        const ms = new Float32Array(NH_MS * NMU_MS * 3);
        const dirs = [];
        for (let k = 0; k < MS_DIRS; k++) {    // Fibonacci sphere: evenly spread directions
            const y = 1 - 2 * (k + 0.5) / MS_DIRS, s = Math.sqrt(1 - y * y), a = k * Math.PI * (3 - Math.sqrt(5));
            dirs.push([s * Math.cos(a), y, s * Math.sin(a)]);
        }
        const tSun = [0, 0, 0], T = [0, 0, 0], L = [0, 0, 0], F = [0, 0, 0];
        for (let j = 0; j < NH_MS; j++) {
            const u = j / (NH_MS - 1), r = R_G + Math.max(TOP * u * u, 1);
            for (let i = 0; i < NMU_MS; i++) {
                const muS = msMu(i / (NMU_MS - 1)), sx = Math.sqrt(1 - muS * muS), sy = muS;   // sun in the x-y plane
                L[0] = L[1] = L[2] = F[0] = F[1] = F[2] = 0;
                for (const [dx, dy, dz] of dirs) {
                    const tg = distToGround(r, dy), tMax = tg >= 0 ? tg : distToTop(r, dy), dt = tMax / MS_STEPS;
                    T[0] = T[1] = T[2] = 1;
                    for (let k = 0; k < MS_STEPS; k++) {
                        const t = (k + 0.5) * dt, px = dx * t, py = r + dy * t, pz = dz * t;
                        const rr = Math.sqrt(px * px + py * py + pz * pz), h = rr - R_G;
                        const dR = densityR(h), dM = densityM(h), dO = densityO(h);
                        this.transmittance(rr, (px * sx + py * sy) / rr, tSun);
                        for (let c = 0; c < 3; c++) {
                            const sS = RAY_S[c] * dR + this.mieS * dM, sT = RAY_S[c] * dR + this.mieE * dM + OZONE[c] * dO;
                            const e = Math.exp(-sT * dt), w = sT > 0 ? (1 - e) / sT : dt;
                            L[c] += T[c] * sS * tSun[c] * INV4PI * w;
                            F[c] += T[c] * sS * w;
                            T[c] *= e;
                        }
                    }
                    if (tg >= 0) {   // the ground: diffuse, lit by the sun
                        const px = dx * tg, py = r + dy * tg, pz = dz * tg, rr = Math.sqrt(px * px + py * py + pz * pz);
                        const cosS = (px * sx + py * sy) / rr;
                        if (cosS > 0) {
                            this.transmittance(rr, cosS, tSun);
                            for (let c = 0; c < 3; c++) L[c] += T[c] * this.albedo[c] / Math.PI * cosS * tSun[c];
                        }
                    }
                }
                const o = (j * NMU_MS + i) * 3;
                for (let c = 0; c < 3; c++) {
                    const l2 = L[c] / MS_DIRS, f = F[c] / MS_DIRS;   // averages over the sphere = ∫ … p_u dω
                    ms[o + c] = l2 / (1 - Math.min(f, 0.999));
                }
            }
        }
        return ms;
    }

    _msAt(r, muS, out) {
        const nh = this.msH, nm = this.msMu;
        const h = Math.min(Math.max(r - R_G, 0), TOP);
        const fy = Math.sqrt(h / TOP) * (nh - 1), j0 = Math.min(Math.floor(fy), nh - 2), ty = fy - j0;
        const fx = msU(Math.min(Math.max(muS, -1), 1)) * (nm - 1), i0 = Math.min(Math.floor(fx), nm - 2), tx = fx - i0;
        const ms = this.ms, a = (j0 * nm + i0) * 3, b = a + 3, c = a + nm * 3, d = c + 3;
        for (let k = 0; k < 3; k++) out[k] = (ms[a + k] * (1 - tx) + ms[b + k] * tx) * (1 - ty) + (ms[c + k] * (1 - tx) + ms[d + k] * tx) * ty;
        return out;
    }

    /** radiance towards a direction (unit, dy ≥ 0 – below the horizon the horizon's) for a sun direction, per unit
     *  solar irradiance × SOLAR: a march from the viewer to the top of the atmosphere */
    radiance(sun, dx, dy, dz, out, steps = 32) {
        const [sx, sy, sz] = sun, tSun = this._tSun, psi = this._psi, T = this._T;
        const mu = Math.max(dy, 0), d = distToTop(R0, mu);
        const cosT = dx * sx + dy * sy + dz * sz, pR = rayleighPhase(cosT), pM = miePhase(cosT);
        out[0] = out[1] = out[2] = 0;
        T[0] = T[1] = T[2] = 1;
        for (let k = 0; k < steps; k++) {
            const x = (k + 0.5) / steps, t = d * x * x, dt = d * 2 * x / steps;
            const px = dx * t, py = R0 + mu * t, pz = dz * t;
            const rr = Math.sqrt(px * px + py * py + pz * pz), h = rr - R_G;
            const dR = densityR(h), dM = densityM(h), dO = densityO(h);
            const muS = (px * sx + py * sy + pz * sz) / rr;
            this.transmittance(rr, muS, tSun);
            this._msAt(rr, muS, psi);
            const sM = this.mieS * dM;
            for (let c = 0; c < 3; c++) {
                const sR = RAY_S[c] * dR, sT = sR + this.mieE * dM + OZONE[c] * dO;
                const S = (sR * pR + sM * pM) * tSun[c] + (sR + sM) * psi[c];
                const e = Math.exp(-sT * dt);
                out[c] += T[c] * S * (sT > 0 ? (1 - e) / sT : dt);
                T[c] *= e;
            }
        }
        for (let c = 0; c < 3; c++) out[c] *= SOLAR[c];
        return out;
    }

    /** the sky for one sun direction (unit, y up) as a table over the upper hemisphere – the sky is symmetric about
     *  the sun's vertical plane: elevation (dense near the horizon, e = 90° · u²) × azimuth relative to the sun
     *  (0 … 180°, dense near the sun, u²). radiance(dx, dy, dz, out) reads it bilinearly; sunTransmittance(dy, out)
     *  along a direction from the viewer (the colour of the sun's disc) */
    sky(sun, { elevations = 64, azimuths = 96, steps = 32 } = {}) {
        const sunAz = Math.atan2(sun[2], sun[0]);
        const table = new Float32Array(elevations * azimuths * 3), c = [0, 0, 0];
        for (let j = 0; j < elevations; j++) {
            const e = Math.PI / 2 * (j / (elevations - 1)) ** 2, ce = Math.cos(e), se = Math.sin(e);
            for (let i = 0; i < azimuths; i++) {
                const a = sunAz + Math.PI * (i / (azimuths - 1)) ** 2;
                this.radiance(sun, ce * Math.cos(a), se, ce * Math.sin(a), c, steps);
                table.set(c, (j * azimuths + i) * 3);
            }
        }
        const radiance = (dx, dy, dz, out) => {
            const e = Math.asin(Math.min(Math.max(dy, 0), 1));
            let rel = Math.abs(Math.atan2(dz, dx) - sunAz);
            if (rel > Math.PI) rel = 2 * Math.PI - rel;
            const fy = Math.sqrt(e / (Math.PI / 2)) * (elevations - 1), j0 = Math.min(Math.floor(fy), elevations - 2), ty = fy - j0;
            const fx = Math.sqrt(rel / Math.PI) * (azimuths - 1), i0 = Math.min(Math.floor(fx), azimuths - 2), tx = fx - i0;
            const a = (j0 * azimuths + i0) * 3, b = a + 3, cc = a + azimuths * 3, d = cc + 3;
            for (let k = 0; k < 3; k++) {
                out[k] = (table[a + k] * (1 - tx) + table[b + k] * tx) * (1 - ty) + (table[cc + k] * (1 - tx) + table[d + k] * tx) * ty;
            }
            return out;
        };
        const sunTransmittance = (dy, out) => this.transmittance(R0, dy, out);
        return { radiance, sunTransmittance };
    }
}

/** horizontal irradiance of a sky (sky(): its radiance) over the upper hemisphere → [r, g, b] */
export function skyIrradiance(radiance) {
    const E = [0, 0, 0], c = [0, 0, 0], ne = 24, na = 48, de = Math.PI / 2 / ne, da = 2 * Math.PI / na;
    for (let j = 0; j < ne; j++) {
        const e = (j + 0.5) * de, ce = Math.cos(e), se = Math.sin(e), w = se * ce * de * da;
        for (let i = 0; i < na; i++) {
            const a = (i + 0.5) * da;
            radiance(ce * Math.cos(a), se, ce * Math.sin(a), c);
            E[0] += c[0] * w; E[1] += c[1] * w; E[2] += c[2] * w;
        }
    }
    return E;
}

/** sky and sun irradiance on the ground (horizontal) of a reference sky – an atmosphere of its own, so the cache
 *  of the edited one stays: { sky: [r, g, b], sun: [r, g, b] } */
export function referenceIrradiance(sun, turbidity, albedo) {
    const atm = new Atmosphere(mieAmount(turbidity), albedo);
    const t = atm.transmittance(R0, sun[1], [0, 0, 0]);
    return { sky: skyIrradiance(atm.sky(sun).radiance), sun: SOLAR.map((s, c) => s * t[c] * Math.max(sun[1], 0)) };
}

const cached = { full: null, fast: null };
/** the atmosphere for a haze and ground albedo (linear RGB) – the last one of each quality is kept (dragging the
 *  sun reuses it); fast = coarse multiple scattering while dragging */
export function atmosphere(turbidity, albedo, fast = false) {
    const mie = mieAmount(turbidity), key = fast ? 'fast' : 'full';
    const a = albedo.map(v => Math.round(Math.min(Math.max(v, 0), 1) * 64) / 64);
    const c = cached[key];
    if (c && c.mie === mie && c.albedo.every((v, i) => v === a[i])) return c;
    return (cached[key] = new Atmosphere(mie, a, fast ? MS_FAST : MS_FULL));
}
