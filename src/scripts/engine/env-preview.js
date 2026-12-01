// Preview of the environment (environment panel, engine side): picture of an HDRI texture's data, × exposure, turned –
// the engine draws it (it holds the texture data); a UI elsewhere would get the picture.
import * as THREE from 'three/webgpu';

// Preview of the environment for the environment panel. Per texture once a linear RGB copy (up to 1024 × 512,
// box-filtered from the half float data – point samples looked blocky, cached); per draw bilinear into the canvas
// at device pixels, × exposure (intensity × light boost), shifted by the rotation (world azimuth a shows texture
// azimuth a + rotation – three.js looks up rotationᵀ · direction), ACES + sRGB like the HDRI editor's canvas →
// a few ms, live while dragging the sliders.
const envPreviewBase = new WeakMap();
function previewBase(tex) {
    const img = tex?.image;
    if (!img?.data || !img.width) return null;
    let base = envPreviewBase.get(tex);
    if (base) return base;
    const { data, width, height } = img;
    const W = Math.min(1024, width), H = Math.max(1, W >> 1);
    const ch = Math.round(data.length / (width * height));
    const value = data instanceof Uint16Array ? i => THREE.DataUtils.fromHalfFloat(data[i]) : i => data[i];
    const rgb = new Float32Array(W * H * 3);
    const fx = width / W, fy = height / H;
    for (let y = 0; y < H; y++) {
        // canvas row 0 = top, texture row 0 = bottom
        const y0 = Math.floor((H - 1 - y) * fy), y1 = Math.max(y0 + 1, Math.floor((H - y) * fy));
        for (let x = 0; x < W; x++) {
            const x0 = Math.floor(x * fx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * fx));
            let r = 0, g = 0, b = 0, n = 0;
            for (let sy = y0; sy < y1; sy++) {
                for (let sx = x0; sx < x1; sx++) {
                    const i = (sy * width + sx) * ch;
                    r += value(i); g += value(i + 1); b += value(i + 2); n++;
                }
            }
            const o = (y * W + x) * 3;
            rgb[o] = r / n; rgb[o + 1] = g / n; rgb[o + 2] = b / n;
        }
    }
    base = { W, H, rgb };
    envPreviewBase.set(tex, base);
    return base;
}
// tone mapping (ACES fit + sRGB, 0…255 as float) indexed by √(x / 64): fine steps in the darks – a linear 4096-step
// table spanned several 8-bit levels per step there (gradients showed bands)
const PREVIEW_LUT_SIZE = 16384;
const PREVIEW_LUT = (() => {
    const lut = new Float32Array(PREVIEW_LUT_SIZE);
    for (let i = 0; i < PREVIEW_LUT_SIZE; i++) {
        const q = i / (PREVIEW_LUT_SIZE - 1), x = 64 * q * q;
        const a = Math.max(0, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14));
        lut[i] = Math.min(1, a <= 0.0031308 ? 12.92 * a : 1.055 * Math.pow(a, 1 / 2.4) - 0.055) * 255;
    }
    return lut;
})();
// 4 × 4 ordered dither (−0.5…0.5 of an 8-bit step): no visible steps left in soft gradients
const DITHER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16 - 0.5);
const toneMapped = (v, dither) => {
    const i = Math.min(PREVIEW_LUT_SIZE - 1, (Math.sqrt(Math.max(v, 0) / 64) * (PREVIEW_LUT_SIZE - 1)) | 0);
    return PREVIEW_LUT[i] + dither;
};
export function drawEnvironmentPreview(canvas, tex, exposure, rotation) {
    const base = previewBase(tex);
    if (!base) return;
    // canvas in device pixels of its CSS size (sharp on HiDPI)
    const r = canvas.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(w / 2));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    const ctx = canvas.getContext('2d'), out = ctx.createImageData(w, h);
    const { W, H, rgb } = base;
    const shift = rotation / (2 * Math.PI) * W;
    const px = [0, 0, 0];
    for (let y = 0; y < h; y++) {
        // bilinear: rows clamped, columns wrap around (equirect)
        const fy = Math.min(Math.max((y + 0.5) / h * H - 0.5, 0), H - 1), y0 = Math.floor(fy), y1 = Math.min(y0 + 1, H - 1), ty = fy - y0;
        for (let x = 0; x < w; x++) {
            let fx = ((x + 0.5) / w * W - 0.5 + shift) % W;
            if (fx < 0) fx += W;
            const x0 = Math.floor(fx), x1 = (x0 + 1) % W, tx = fx - x0;
            const a = (y0 * W + x0) * 3, b = (y0 * W + x1) * 3, c = (y1 * W + x0) * 3, d = (y1 * W + x1) * 3;
            for (let ch = 0; ch < 3; ch++) {
                px[ch] = (rgb[a + ch] * (1 - tx) + rgb[b + ch] * tx) * (1 - ty) + (rgb[c + ch] * (1 - tx) + rgb[d + ch] * tx) * ty;
            }
            const o = (y * w + x) * 4, dither = DITHER[(y & 3) * 4 + (x & 3)];
            out.data[o] = toneMapped(px[0] * exposure, dither);   // Uint8ClampedArray rounds + clamps
            out.data[o + 1] = toneMapped(px[1] * exposure, dither);
            out.data[o + 2] = toneMapped(px[2] * exposure, dither);
            out.data[o + 3] = 255;
        }
    }
    ctx.putImageData(out, 0, 0);
}
