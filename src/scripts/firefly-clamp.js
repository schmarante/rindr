// Firefly clamp of the path tracer, set from the scene's light (PATHTRACING.fireflyClamp, pathtracer.js _applyClamp).
// three-gpu-pathtracer clamps every light contribution of a path after its first bounce (`clampIndirect`, an RGB-sum
// limit of 3 × the value, chromaticity kept) – by default with a fixed 10. A fixed number fits only one brightness: a
// scene in absolute light units (pbrt lamps, a sun of 100 000 lux) had nearly every indirect path cut (far too dark),
// a dim scene was never clamped at all (fireflies → blotches after denoising).
// 'auto' scales it with the light that reaches the model instead: 10 × the radiance of a white diffuse surface under
// the scene's light (E / π) – about the old 10 under the studio environment – plus the brightest light seen directly
// (a glowing mesh or an area light in a mirror is a legitimate bright sample, the clamp must not dull it):
//   E = environment irradiance (the library's own estimate: ∫ L dΩ / 4 × intensity, getEnvWeight – from the sum of its
//       sampling table, built on the GPU and read back once per map: EnvironmentSum)
//     + directional lights (intensity × luminance of the colour – irradiance)
//     + point / spot lights: intensity / d^decay, d = distance to the model's centre, at least its radius (a lamp in a
//       room lights the walls around it, not the point it sits on); spots without their cone (an upper bound)
//     + area lights: radiance × area / d², like a point light
//   peak = largest radiance of a glowing material (emissive × intensity) or area light
// The clamp biases the image (very bright indirect light ends a little darker); 'fixed' = the library's 10, 'off' = 0.
import { Vector3, StorageBufferAttribute } from 'three/webgpu';
import { storage } from 'three/tsl';
import { wgslTagFn } from 'three-mesh-bvh/webgpu';

export const FIXED_CLAMP = 10;    // the library's default clampIndirect
const AUTO_FACTOR = 10;           // × the radiance of a white diffuse surface under the scene's light

const luminance = c => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
const _p = new Vector3();

/**
 * The sum of the library's environment sampling weights (Σ luminance × sin θ over its patches – the last entry of its
 * CDF table, built on the GPU since three-gpu-pathtracer 0.0.29), read back once per environment map. `value` / `map`:
 * the sum and the map it belongs to (0 / null until read). Also the caustics' estimate of the HDRI's flux.
 */
export class EnvironmentSum {
    constructor() {
        this.value = 0;
        this.map = null;
        this._key = '';
        this._attribute = new StorageBufferAttribute(new Float32Array(4), 1);
        this._envInfo = null;
        this._kernel = null;
    }

    /** read it anew when the environment map changed (envInfo: the library's EquirectHdrInfoNode); onRead once it is there */
    update(renderer, envInfo, onRead) {
        const map = envInfo?.mapNode?.value ?? null;
        const key = map && map !== envInfo.defaultMap ? `${map.uuid}:${map.version}` : '';
        if (key === this._key) return;
        this._key = key;
        this.value = 0;
        this.map = null;
        if (!key) return;
        if (envInfo !== this._envInfo) {
            this._envInfo = envInfo;
            const out = storage(this._attribute, 'float', 4);
            this._kernel = wgslTagFn/* wgsl */`
                fn compute() -> void {

                    ${ out }[ 0 ] = ${ envInfo.getTotalSum }();

                }
            `().computeKernel([1, 1, 1]);
        }
        renderer.compute(this._kernel, [1, 1, 1]);
        renderer.getArrayBufferAsync(this._attribute).then(buffer => {
            if (this._key !== key) return;
            this.value = new Float32Array(buffer)[0];
            this.map = map;
            onRead?.();
        }, () => {});
    }
}

/** environment irradiance as the library estimates it (EquirectHdrInfoNode getEnvWeight) – 0 without one */
export function environmentIrradiance(sum, intensity) {
    const img = sum?.map?.image;
    if (!img?.width || !img?.height || !(sum.value > 0)) return 0;
    return Math.max(intensity, 0) * Math.PI * Math.PI * sum.value / (2 * img.width * img.height);
}

/** light of the scene's lamps and glowing materials at the model: { irradiance, peak } */
export function lampLight(scene, center, radius) {
    let irradiance = 0, peak = 0;
    const r = Math.max(radius, 1e-6);
    scene?.traverseVisible(o => {
        if (o.isLight && o.intensity > 0) {
            const power = o.intensity * luminance(o.color);
            if (o.isDirectionalLight || o.isSunLight) irradiance += power;
            else if (o.isPointLight || o.isSpotLight) {
                const d = Math.max(o.getWorldPosition(_p).distanceTo(center), r);
                irradiance += power / Math.pow(d, o.decay > 0 ? o.decay : 2);
            } else if (o.isRectAreaLight) {
                const s = o.getWorldScale(_p);
                const area = Math.abs(o.width * s.x * o.height * s.y) * (o.isCircular ? Math.PI / 4 : 1);
                const d = Math.max(o.getWorldPosition(_p).distanceTo(center), r);
                irradiance += power * area / (d * d);
                peak = Math.max(peak, power);
            }
            return;
        }
        if (!o.isMesh) return;
        for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
            if (m?.emissive && m.visible !== false) peak = Math.max(peak, luminance(m.emissive) * (m.emissiveIntensity ?? 1));
        }
    });
    return { irradiance, peak };
}

/** clampIndirect for the library from the mode and the scene's light */
export function fireflyClamp(mode, { envIrradiance = 0, lamps = { irradiance: 0, peak: 0 } } = {}) {
    if (mode === 'off') return 0;
    if (mode !== 'auto') return FIXED_CLAMP;
    const value = AUTO_FACTOR * (envIrradiance + lamps.irradiance) / Math.PI + lamps.peak;
    // no light at all: nothing to measure the outliers against – the library's value
    return value > 0 && Number.isFinite(value) ? value : FIXED_CLAMP;
}
