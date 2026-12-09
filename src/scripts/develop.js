// Develop (camera panel "Image" → "Develop"): the controls of a raw developer over the finished picture – parametric
// black / white point, tone curve, clarity, vibrance, sharpening. They work on display values (after the renderer's tone mapping curve +
// exposure, sRGB-encoded 0…1), like the style filters: lens-effects.js routes the HDR picture into the style filter's
// target (end()), finish() calls render() here, which tone maps per pixel itself and draws the developed picture onto
// the canvas (renderer tone mapping off for the rest of the frame) or into `out` for a style filter after it.
//
// Order (as in a raw developer): exposure → white balance → contrast/saturation (scene-linear, lens-effects.js before
// the tone mapping) → tone mapping → black / white point + tone curve → clarity → vibrance → sharpening. Clarity and vibrance look at the
// result of the curve (the mid-tones they weight are those of the finished picture); sharpening comes last so it
// sharpens what is shown and is not amplified by the curve.
//
// - Black / white point (levels, before the curve): display value `blackPoint` % becomes 0, `whitePoint` % becomes 1,
//   linear between, clamped to 0…1: v' = clamp((v − black) / (white − black)). White > 100 % = no input reaches white
//   (input 1 → (1 − black)/(white − black) < 1: the top is lowered instead of clipped – the curve's highlights can lift
//   it again); black < 0 = no input reaches black (raised, faded blacks). Part of the tone function with the curve.
// - Tone curve (parametric): four regions on the value axis split at s1/s2/s3 (default 25/50/75 %): shadows, darks,
//   lights, highlights. Each slider (−100…+100) moves the curve at its region's centre by ±AMP × region width, the
//   ends 0 and 1 stay; a monotone cubic (Fritsch–Carlson, slopes on the CPU) through the six points – neighbouring
//   regions overlap smoothly, the curve never turns back.
// - Colour mode of the tone function (levels + curve), `curveColor`:
//   'hue' (default): hue-preserving – the largest and the smallest channel go through it, the middle one keeps its
//     relative position between them (no hue shift, saturation changes like with a per-channel curve, no channel
//     leaves 0…1).
//   'channels': per channel in a wide working space, as raw developers do: display sRGB → linear → ProPhoto (ROMM)
//     primaries (D50, Bradford) → sRGB transfer → tone function on R, G, B each → back. A steep curve saturates and
//     shifts strong colours a little (a saturated blue loses red, darkens), greys are the same as in 'hue'.
// - Clarity (−100…+100): large-radius unsharp mask on the luminance – base = Gauss with σ = CLARITY_RADIUS × image
//   height (resolution independent: preview and a 10 000 px export look the same; a crop/bucket rendered with a view
//   offset uses the height of the whole picture), the difference soft-limited (halo limit h·d/(h+|d|)) and weighted to
//   mid-tones 4L(1−L) so highlights and shadows don't clip. The base: luminance into a mipmapped target, the mip
//   level where σ is 2.5…5 texels, a separable Gauss there (2 small passes), sampled bilinearly in the main pass.
// - Vibrance (−100…+100): saturation change weighted to muted colours ((1 − saturation)²), half as strong around skin
//   hues (orange).
// - Sharpening: amount 0…150, radius 0.5…3 px (σ in pixels of the picture being drawn – screen pixels on screen,
//   export pixels in an export: sharpening belongs to the pixel grid, a 4× export is sharpened at its own scale like
//   a raw developer at full resolution), detail 0…100 (halo suppression: limit of the sharpening difference,
//   small = only fine, low-contrast detail is sharpened fully). Unsharp mask on the luminance, 2 passes (Gauss H, V).
// Values are uniforms (live while dragging); a control at 0 drops its passes (shader variants by which are on).
import * as THREE from 'three/webgpu';
import { Fn, texture, uniform, uv, vec2, vec3, vec4, float, clamp, select, dot, max, min, abs, exp,
    sRGBTransferOETF, sRGBTransferEOTF, toneMapping, toneMappingExposure } from 'three/tsl';

export const NEUTRAL_DEVELOP = {
    clarity: 0, vibrance: 0,
    blackPoint: 0, whitePoint: 100, curveColor: 'hue',
    curveShadows: 0, curveDarks: 0, curveLights: 0, curveHighlights: 0, curveSplit1: 25, curveSplit2: 50, curveSplit3: 75,
    sharpen: 0, sharpenRadius: 1, sharpenDetail: 25,
};
export const DEVELOP_KEYS = Object.keys(NEUTRAL_DEVELOP);

const AMP = 0.4;               // tone curve: shift at a region's centre for ±100 = AMP × region width
const CLARITY_RADIUS = 0.015;  // clarity σ as share of the picture height
const CLARITY_HALO = 0.08;     // clarity: soft limit of the local difference (display values)
const CLARITY_TAPS = 12;       // Gauss taps to each side at the chosen mip level (σ 2.5…5 texels)
const SHARPEN_TAPS = 9;        // sharpening taps to each side (σ ≤ 3 px)
const LUMA = vec3(0.2126, 0.7152, 0.0722);
// linear sRGB (D65) ↔ linear ProPhoto/ROMM (D50, Bradford adaptation); rows sum to 1 (white stays white)
export const SRGB_TO_PROPHOTO = [
    [0.5293459, 0.3300728, 0.1405813],
    [0.0983744, 0.8734609, 0.0281647],
    [0.0168832, 0.1176725, 0.8654443],
];
export const PROPHOTO_TO_SRGB = [
    [2.0340757, -0.7273341, -0.3067416],
    [-0.2288135, 1.2317304, -0.0029169],
    [-0.0085698, -0.1532866, 1.1618564],
];
const mat = (rows, c) => vec3(...rows.map(r => dot(vec3(...r), c)));

/** Knots of the parametric curve: x, y and slopes (monotone cubic, Fritsch–Carlson) */
export function curveKnots(d) {
    const s1 = Math.min(Math.max(d.curveSplit1, 5), 90) / 100;
    const s2 = Math.min(Math.max(d.curveSplit2, s1 * 100 + 5), 95) / 100;
    const s3 = Math.min(Math.max(d.curveSplit3, s2 * 100 + 5), 95) / 100;
    const x = [0, s1 / 2, (s1 + s2) / 2, (s2 + s3) / 2, (s3 + 1) / 2, 1];
    const widths = [s1, s2 - s1, s3 - s2, 1 - s3];
    const k = [d.curveShadows, d.curveDarks, d.curveLights, d.curveHighlights];
    const y = [0, ...x.slice(1, 5).map((v, i) => v + AMP * Math.min(Math.max(k[i], -100), 100) / 100 * widths[i]), 1];
    // strictly increasing (the cubic is then monotone too)
    for (let i = 1; i < 6; i++) y[i] = Math.max(y[i], y[i - 1] + 1e-3 * (x[i] - x[i - 1]));
    for (let i = 4; i > 0; i--) y[i] = Math.min(y[i], y[i + 1] - 1e-3 * (x[i + 1] - x[i]));
    const delta = x.slice(1).map((v, i) => (y[i + 1] - y[i]) / (v - x[i]));
    const m = x.map((_, i) => (i === 0 ? delta[0] : i === 5 ? delta[4] : delta[i - 1] * delta[i] <= 0 ? 0 : (delta[i - 1] + delta[i]) / 2));
    for (let i = 0; i < 5; i++) {
        const a = m[i] / delta[i], b = m[i + 1] / delta[i], s = a * a + b * b;
        if (s > 9) { const t = 3 / Math.sqrt(s); m[i] = t * a * delta[i]; m[i + 1] = t * b * delta[i]; }
    }
    return { x, y, m };
}

/** The curve on the CPU (tests, the panel's preview) */
export function curveValue(knots, v) {
    const { x, y, m } = knots;
    v = Math.min(Math.max(v, 0), 1);
    let i = 0;
    while (i < 4 && v >= x[i + 1]) i++;
    const h = x[i + 1] - x[i], t = (v - x[i]) / h, t2 = t * t, t3 = t2 * t;
    return y[i] * (2 * t3 - 3 * t2 + 1) + h * m[i] * (t3 - 2 * t2 + t) + y[i + 1] * (-2 * t3 + 3 * t2) + h * m[i + 1] * (t3 - t2);
}

export function developActive(d) {
    return d.clarity !== 0 || d.vibrance !== 0 || d.sharpen !== 0 || curveActive(d);
}

function curveActive(d) {
    return d.curveShadows !== 0 || d.curveDarks !== 0 || d.curveLights !== 0 || d.curveHighlights !== 0
        || Number(d.blackPoint) !== 0 || Number(d.whitePoint) !== 100;
}

/** black / white point (display values 0…1); white at least 1 % above black */
export function levels(d) {
    const black = Math.min(Math.max(Number(d.blackPoint) || 0, -50), 50) / 100;
    const white = Math.max(Math.min(Math.max(Number(d.whitePoint ?? 100), 50), 200) / 100, black + 0.01);
    return { black, white };
}

/** The tone function on the CPU: levels, then the curve (one channel, display value 0…1) */
export function toneValue(d, knots, v) {
    const { black, white } = levels(d);
    return curveValue(knots, (v - black) / (white - black));
}

const target = (opts = {}) => new THREE.RenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false, ...opts });

export class Develop {
    constructor(renderer) {
        this.renderer = renderer;
        this.fullScale = 1;   // picture height / drawn height (a crop with a camera view offset: clarity of the whole)
        this.luma = target({ generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
        this.blurA = target();
        this.blurB = target();
        this.out = target();
        this.sharpH = target();
        this.out2 = target();
        for (const [k, t] of Object.entries({ luma: this.luma, blurA: this.blurA, blurB: this.blurB, out: this.out, sharpH: this.sharpH, out2: this.out2 })) t.texture.name = 'Develop.' + k;
        this.input = texture(null);    // HDR picture (the style filter's target)
        this.u = {
            black: uniform(0), invRange: uniform(1),
            kx: [0, 1, 2, 3, 4, 5].map(() => uniform(0)), ky: [0, 1, 2, 3, 4, 5].map(() => uniform(0)), km: [0, 1, 2, 3, 4, 5].map(() => uniform(1)),
            clarity: uniform(0), lod: uniform(0), sigma: uniform(3), lowTexel: uniform(new THREE.Vector2()),
            vibrance: uniform(0),
            sharpen: uniform(0), sharpenSigma: uniform(1), sharpenLimit: uniform(0.05), texel: uniform(new THREE.Vector2()),
        };
        this.quad = new THREE.QuadMesh();
        this.quad.name = 'Develop';
        this._materials = {};
        this._size = new THREE.Vector2();
        this.values = { ...NEUTRAL_DEVELOP };
    }

    /** Values into the uniforms (cheap, every change) */
    apply(values) {
        this.values = { ...NEUTRAL_DEVELOP, ...values };
        const d = this.values, u = this.u;
        const k = curveKnots(d);
        for (let i = 0; i < 6; i++) { u.kx[i].value = k.x[i]; u.ky[i].value = k.y[i]; u.km[i].value = k.m[i]; }
        const { black, white } = levels(d);
        u.black.value = black;
        u.invRange.value = 1 / (white - black);
        u.clarity.value = d.clarity / 100;
        u.vibrance.value = d.vibrance / 100;
        u.sharpen.value = d.sharpen / 100;
        u.sharpenSigma.value = Math.min(Math.max(d.sharpenRadius, 0.3), 3);
        u.sharpenLimit.value = 0.02 + 0.5 * (Math.min(Math.max(d.sharpenDetail, 0), 100) / 100) ** 2;
    }

    get active() {
        return developActive(this.values);
    }

    // --- shader parts ---

    /** display value (0…1, sRGB) of the HDR input at p */
    _show(curve, p) {
        return clamp(sRGBTransferOETF(toneMapping(curve, toneMappingExposure, vec4(this.input.sample(p).rgb, 1)).rgb), 0, 1);
    }

    /** the parametric curve (one cubic segment, picked by selects) after the black / white point */
    _curve(v0) {
        const { kx, ky, km } = this.u;
        const v = clamp(v0.sub(this.u.black).mul(this.u.invRange), 0, 1);
        const pick = arr => {
            let r = arr[4];
            for (let i = 3; i >= 0; i--) r = select(v.lessThan(kx[i + 1]), arr[i], r);
            return r;
        };
        const x0 = pick(kx.slice(0, 5)), x1 = pick(kx.slice(1)), y0 = pick(ky.slice(0, 5)), y1 = pick(ky.slice(1));
        const m0 = pick(km.slice(0, 5)), m1 = pick(km.slice(1));
        const h = max(x1.sub(x0), 1e-5);
        const t = clamp(v.sub(x0).div(h), 0, 1), t2 = t.mul(t), t3 = t2.mul(t);
        return y0.mul(t3.mul(2).sub(t2.mul(3)).add(1)).add(h.mul(m0).mul(t3.sub(t2.mul(2)).add(t)))
            .add(y1.mul(t2.mul(3).sub(t3.mul(2)))).add(h.mul(m1).mul(t3.sub(t2)));
    }

    /** the tone function in the colour mode `mode` ('hue' | 'channels', see top) */
    _applyCurve(c, mode) {
        if (mode === 'channels') {
            const p = sRGBTransferOETF(mat(SRGB_TO_PROPHOTO, sRGBTransferEOTF(c)));
            const t = vec3(this._curve(p.r), this._curve(p.g), this._curve(p.b));
            return clamp(sRGBTransferOETF(max(mat(PROPHOTO_TO_SRGB, sRGBTransferEOTF(t)), 0)), 0, 1);
        }
        // hue-preserving: largest + smallest channel through the curve, the middle one keeps its place between
        const hi = max(c.r, max(c.g, c.b)), lo = min(c.r, min(c.g, c.b));
        const hi2 = this._curve(hi), lo2 = this._curve(lo);
        const t = c.sub(lo).div(max(hi.sub(lo), 1e-6));
        return vec3(lo2).add(t.mul(hi2.sub(lo2)));
    }

    _vibrance(c) {
        const l = dot(c, LUMA);
        const hi = max(c.r, max(c.g, c.b)), lo = min(c.r, min(c.g, c.b));
        const sat = hi.sub(lo);
        // hue 0…1 (only needed near orange: r largest, g between) – skin protection around ~25°
        const hue = c.g.sub(c.b).div(max(sat, 1e-5)).div(6);
        const skin = select(c.r.greaterThanEqual(hi).and(c.g.greaterThanEqual(c.b)), exp(hue.sub(0.07).div(0.05).mul(hue.sub(0.07).div(0.05)).negate()), float(0));
        const f = float(1).add(this.u.vibrance.mul(float(1).sub(sat).mul(float(1).sub(sat))).mul(float(1).sub(skin.mul(0.5))));
        return clamp(vec3(l).add(c.sub(l).mul(f)), 0, 1);
    }

    _material(key, build) {
        let m = this._materials[key];
        if (!m) {
            m = this._materials[key] = new THREE.NodeMaterial();
            m.fragmentNode = build();
            m.name = 'Develop.' + key.split('|')[0];
        }
        return m;
    }

    _pass(material, targetRT) {
        const r = this.renderer;
        r.setRenderTarget(targetRT);
        this.quad.material = material;
        this.quad.render(r);
    }

    /**
     * Develop `input` (HDR, linear); toCanvas: draw onto the canvas (tone mapping already off), else return the texture
     * with the developed display values (for a style filter)
     */
    render(input, curve, toCanvas) {
        const r = this.renderer, d = this.values, u = this.u;
        this.input.value = input;
        r.getDrawingBufferSize(this._size);
        const W = this._size.x, H = this._size.y;
        u.texel.value.set(1 / W, 1 / H);
        const clarity = d.clarity !== 0, sharpen = d.sharpen !== 0, vib = d.vibrance !== 0;
        const curveOn = curveActive(d) && (d.curveColor === 'channels' ? 'channels' : 'hue');   // shader variant
        const autoClear = r.autoClear;
        r.autoClear = true;
        if (clarity) {
            if (this.luma.width !== W || this.luma.height !== H) this.luma.setSize(W, H);
            // σ in pixels of the whole picture → mip level where it is 2.5…5 texels
            const sigmaPx = CLARITY_RADIUS * H * this.fullScale;
            const maxLod = Math.floor(Math.log2(Math.max(1, Math.min(W, H))));
            const lod = Math.min(Math.max(Math.floor(Math.log2(sigmaPx / 2.5)), 0), maxLod);
            const lw = Math.max(1, W >> lod), lh = Math.max(1, H >> lod);
            for (const t of [this.blurA, this.blurB]) if (t.width !== lw || t.height !== lh) t.setSize(lw, lh);
            u.lod.value = lod;
            u.sigma.value = sigmaPx / 2 ** lod;
            u.lowTexel.value.set(1 / lw, 1 / lh);
            this._pass(this._material(`luma|${curve}|${curveOn}`, () => Fn(() => {
                let c = this._show(curve, uv());
                if (curveOn) c = this._applyCurve(c, curveOn);
                return vec4(vec3(dot(c, LUMA)), 1);
            })()), this.luma);
            const blur = (src, dir, level) => Fn(() => {
                const p = uv(), step = u.lowTexel.mul(vec2(...dir));
                const sum = float(0).toVar(), wsum = float(0).toVar();
                for (let i = -CLARITY_TAPS; i <= CLARITY_TAPS; i++) {
                    const w = exp(float(i * i).div(u.sigma.mul(u.sigma).mul(-2)));
                    const s = texture(src, p.add(step.mul(i)));
                    sum.addAssign((level ? s.level(u.lod) : s).r.mul(w));
                    wsum.addAssign(w);
                }
                return vec4(vec3(sum.div(wsum)), 1);
            })();
            this._pass(this._material('blurH', () => blur(this.luma.texture, [1, 0], true)), this.blurA);
            this._pass(this._material('blurV', () => blur(this.blurA.texture, [0, 1], false)), this.blurB);
        }
        // main pass: curve → clarity → vibrance
        const developed = c0 => {
            let c = c0;
            if (curveOn) c = this._applyCurve(c, curveOn);
            if (clarity) {
                const l = dot(c, LUMA);
                const dl = l.sub(texture(this.blurB.texture, uv()).r);
                const limited = dl.mul(CLARITY_HALO).div(abs(dl).add(CLARITY_HALO));
                const w = clamp(l.mul(float(1).sub(l)).mul(4), 0, 1);
                c = clamp(c.add(limited.mul(w).mul(u.clarity)), 0, 1);
            }
            if (vib) c = this._vibrance(c);
            return c;
        };
        const final = !sharpen && toCanvas;
        const outRT = final ? null : this.out;
        if (outRT && (outRT.width !== W || outRT.height !== H)) outRT.setSize(W, H);
        this._pass(this._material(`main|${curve}|${curveOn}|${clarity}|${vib}|${final}`, () => Fn(() => {
            const c = developed(this._show(curve, uv()));
            return final ? vec4(sRGBTransferEOTF(c), 1) : vec4(c, 1);
        })()), outRT);
        let result = this.out.texture;
        if (sharpen) {
            if (this.sharpH.width !== W || this.sharpH.height !== H) this.sharpH.setSize(W, H);
            const gauss = (src, dir) => {
                const p = uv(), step = u.texel.mul(vec2(...dir));
                const sum = float(0).toVar(), wsum = float(0).toVar();
                for (let i = -SHARPEN_TAPS; i <= SHARPEN_TAPS; i++) {
                    const w = exp(float(i * i).div(u.sharpenSigma.mul(u.sharpenSigma).mul(-2)));
                    const s = texture(src, p.add(step.mul(i)));
                    sum.addAssign((dir[0] ? dot(s.rgb, LUMA) : s.r).mul(w));
                    wsum.addAssign(w);
                }
                return sum.div(wsum);
            };
            this._pass(this._material('sharpH', () => Fn(() => vec4(vec3(gauss(this.out.texture, [1, 0])), 1))()), this.sharpH);
            const target2 = toCanvas ? null : this.out2;
            if (target2 && (target2.width !== W || target2.height !== H)) target2.setSize(W, H);
            this._pass(this._material(`sharpV|${toCanvas}`, () => Fn(() => {
                const c = texture(this.out.texture, uv()).rgb;
                const dl = dot(c, LUMA).sub(gauss(this.sharpH.texture, [0, 1]));
                const limited = dl.mul(u.sharpenLimit).div(abs(dl).add(u.sharpenLimit));
                const s = clamp(c.add(limited.mul(u.sharpen)), 0, 1);
                return toCanvas ? vec4(sRGBTransferEOTF(s), 1) : vec4(s, 1);
            })()), target2);
            result = this.out2.texture;
        }
        r.autoClear = autoClear;
        return toCanvas ? null : result;
    }

    dispose() {
        for (const t of [this.luma, this.blurA, this.blurB, this.out, this.sharpH, this.out2]) t.dispose();
        for (const m of Object.values(this._materials)) m.dispose();
    }
}
