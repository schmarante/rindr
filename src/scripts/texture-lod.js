// Texture filtering of the path tracer by ray cones (Akenine-Möller et al. 2019, "Texture Level of Detail Strategies for
// Real-Time Ray Tracing"; own implementation). three-gpu-pathtracer reads every texture of its atlas at full resolution
// (sampleTexel has a `lod` parameter, always 0): a texture seen from afar covers many texels per pixel – fine patterns
// sparkle in the first samples, need many samples to average out, and each sample reads all over the big texture
// (cache misses). With ray cones each hit reads the mip level that matches the footprint of its pixel.
//   - Atlas (RINDR's atlas in pt-texture-lod.js, three-gpu-pathtracer 0.0.29+: the shading model's): every texture also
//     gets its mip levels as tiles of their own, box-filtered from the source (MipBlit below – averaged in linear, stored
//     like the texture: sRGB textures encoded, the atlas holds them so); the texture's table entry w = index of its first
//     mip entry | levels << 24. Each mip tile is a whole copy of the texture, so the library's sampleTexel – wrapping,
//     filtering, sRGB decoding – works on it unchanged: RINDR's sampleTexel only swaps the texture index for the mip's.
//   - A cone per path, kept by RINDR's shading model in its getSurfaceRecord (no kernel patch): width at the camera
//     (orthographic: the pixel height), spread = angle of a pixel; at a hit its width w = width + spread × distance –
//     from the camera for camera rays (bounce 0, also past alpha-tested surfaces), else from the previous hit. The hit's
//     texel density comes from its triangle (√ uv area / world area, uv channel of its first map) → `rindrTexLod`
//     (private): x = log2 of w in uv units + `bias`, y = a random number (the level is rounded stochastically: one level
//     read, the mean of many samples is the trilinear blend), z = 1 active – only while the surface is read. The next
//     segment starts with the width at the hit (spread unchanged: no widening by roughness or curvature – indirect light
//     keeps the sharpness of the first hit's level).
//   - Sharper than a rasterizer's mip choice, on purpose: a progressive path tracer already averages over the pixel
//     (jittered camera rays) – reading a level filtered over the whole pixel on top blurs twice, and too much
//     filtering stays in the finished picture as blur, too little only costs a little more noise. Measured (RTX 3080,
//     checker floor to the horizon, error against 1024 samples without filtering; far = near the horizon, near =
//     close to the camera, at a grazing angle): without filtering 64 samples far 0.075 / near 0.112; the pixel's full
//     width with the long axis of the slanted footprint (w / cos, as rasterizers do) or its equal-area circle (w / √cos)
//     left a lasting blur near (0.135 after 1024 samples); short axis w: 0.087; bias −1: 0.037, **−1.5: 0.014** (64
//     samples far 0.039 – half the error, as good as ~200 samples without –, near 0.110), −2: 0.002 but near as noisy
//     as without. Scratchpad test t2.cjs.
//   - Material sampling (material.wgsl.js – Vite plugin rindr-texture-lod – and the OpenPBR maps): the map's uv
//     transform adds ½ log2 |det| (tiling × 10 = ten times finer) as the library's `lod` argument, sampleTexel adds
//     log2 √(tile texels) and picks the level. Shadow rays, alpha tests during the traversal, emissive triangles and the
//     caustics' photons read full resolution; the guides kernel (denoiser albedo) filters like the picture.
// Settings: PATHTRACING.textureLod (on/off, GUI), `bias` (levels, < 0 sharper).
import * as THREE from 'three/webgpu';
import { uniform, wgsl, texture, uv, vec2, vec4, Fn, mix, sRGBTransferOETF } from 'three/tsl';

/** highest mip level stored per texture (1/64 of the size) and taps per axis of the box filter (8 × 8 bilinear) */
export const MAX_MIP_LEVELS = 6;
const TAPS = 8;

export const TEX_LOD = {
    // module-scope declaration of the per-invocation state (shading model and sampleTexel): the footprint of the hit
    // being read, the cone at the last hit (xyz position, w width; set: valid for this path), off: a kernel without
    // filtering (caustics' photons)
    decl: wgsl(/* wgsl */`
var<private> rindrTexLod: vec3f;
var<private> rindrTexCone: vec4f;
var<private> rindrTexConeSet: bool;
var<private> rindrTexLodOff: bool;
`),
    enabled: uniform(1, 'uint'),
    pixelSpread: uniform(0),    // perspective: angle of a pixel (height of the view at distance 1 / image height), 0 otherwise
    pixelWidth: uniform(0),     // orthographic: height of a pixel in world units, 0 otherwise
    cameraPosition: uniform(new THREE.Vector3()),
    bias: uniform(-1.5),        // added to the level (see above: −1.5 measured best)
};
// tests (?debug): tune the uniforms in the running page
if (new URLSearchParams(globalThis.location?.search).has('debug')) globalThis.__texLod = TEX_LOD;

/** camera → uniforms (pathtracer.js, every frame; cheap). height = pixels of the camera's whole view in the traced
 *  image (a bucket: the full picture's height) */
export function setTextureLodCamera(camera, enabled, height) {
    TEX_LOD.enabled.value = enabled && camera && height > 0 ? 1 : 0;
    if (!TEX_LOD.enabled.value) return;
    camera.updateMatrixWorld();
    TEX_LOD.cameraPosition.value.setFromMatrixPosition(camera.matrixWorld);
    if (camera.isOrthographicCamera) {
        TEX_LOD.pixelSpread.value = 0;
        TEX_LOD.pixelWidth.value = Math.abs(camera.top - camera.bottom) / (camera.zoom || 1) / height;
    } else {
        TEX_LOD.pixelSpread.value = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov ?? 50) / 2) / (camera.zoom || 1) / height;
        TEX_LOD.pixelWidth.value = 0;
    }
}

/** mip levels per texture for the atlas: down to 1 px on the longer side, at most MAX_MIP_LEVELS; fewer if the
 *  table (one entry per tile – a one-row texture) would not fit (maxEntries) */
export function mipLevels(sizes, maxEntries) {
    const full = sizes.map(({ w, h }) => Math.max(0, Math.floor(Math.log2(Math.max(w, h, 1)))));
    for (let cap = MAX_MIP_LEVELS; cap >= 0; cap--) {
        const levels = full.map(l => Math.min(l, cap));
        if (sizes.length + levels.reduce((a, b) => a + b, 0) <= maxEntries) return levels;
    }
    return full.map(() => 0);
}

// box filter of a texture into a smaller tile: TAPS × TAPS bilinear samples over the footprint of each output texel
// (exact box up to 16 × reduction, sparser beyond); the source's own wrapping fills the edges (a repeating texture
// blends across its seam like the hardware's mipmaps). An sRGB texture reads decoded (averaged in linear) and is stored
// encoded again – the atlas keeps sRGB textures encoded, sampleTexel decodes them (stored linear the mips came out
// too dark: decoded twice)
class MipBlit {
    constructor() {
        this.footprint = uniform(new THREE.Vector2(1, 1));   // size of an output texel in the source's uv
        this.srgb = uniform(0);
        this.map = texture(new THREE.Texture());
        const material = new THREE.MeshBasicNodeMaterial();
        material.blending = THREE.NoBlending;
        material.toneMapped = false;
        material.colorNode = Fn(() => {
            let sum = vec4(0);
            for (let j = 0; j < TAPS; j++) {
                for (let i = 0; i < TAPS; i++) {
                    const offset = vec2((i + 0.5) / TAPS - 0.5, (j + 0.5) / TAPS - 0.5).mul(this.footprint);
                    sum = sum.add(this.map.sample(uv().add(offset)).level(0));
                }
            }
            const mean = sum.div(TAPS * TAPS);
            return mix(mean, vec4(sRGBTransferOETF(mean.rgb), mean.a), this.srgb);
        })();
        this.quad = new THREE.QuadMesh(material);
    }

    render(renderer, source, w, h) {
        this.map.value = source;
        this.srgb.value = source.colorSpace === THREE.SRGBColorSpace ? 1 : 0;
        this.footprint.value.set(1 / w, 1 / h);
        this.quad.render(renderer);
    }
}

let blit = null;
/** the atlas draws a mip tile (pt-texture-lod.js): viewport/target set by the caller */
export function renderMipTile(renderer, source, w, h) {
    blit ??= new MipBlit();
    blit.render(renderer, source, w, h);
}

/** WGSL: the uv scale of a map's transform as the `lod` of its read – ½ log2 |det| (tiling × 10 = ten times finer) */
export const uvScaleLod = transform => `0.5 * log2( max( abs( determinant( mat2x2f( ${transform}[ 0 ].xy, ${transform}[ 1 ].xy ) ) ), 1e-20 ) )`;
