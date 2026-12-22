// Studio environment as an HDR equirect texture (generated on the CPU).
// Shared by the rasterizer (automatic PMREM) and the WebGPU path tracer –
// the path tracer needs an equirect texture with CPU data for importance sampling.
import { viewAngle, PERSPECTIVE_LIMIT } from './fisheye.js';
import * as THREE from 'three/webgpu';
import { ProceduralEquirectTexture } from 'three-gpu-pathtracer/src/textures/ProceduralEquirectTexture.js';
import { renderStudioHall } from './studio-hall.js';

// Environments the players of a page share (notes/player.md, stage 3): the built-in studio (small and 4k – 64 MB) and
// HDRIs by URL are made once and counted per use; releaseEnvironment() frees one when no player uses it any more
const shared = new Map();   // key → { promise, texture, users }
function share(key, make) {
    let entry = shared.get(key);
    if (!entry) {
        entry = { users: 0, texture: null };
        shared.set(key, entry);
        const keep = texture => { texture.userData.sharedKey = key; entry.texture = texture; return texture; };
        const made = make();
        entry.promise = made instanceof Promise
            ? made.then(keep, err => { if (shared.get(key) === entry) shared.delete(key); throw err; })
            : Promise.resolve(keep(made));
    }
    entry.users++;
    return entry;
}

/** a player no longer uses `texture` (an environment): freed unless another player of the page still does */
export function releaseEnvironment(texture) {
    const entry = shared.get(texture?.userData?.sharedKey);
    if (entry?.texture === texture) {
        if (--entry.users > 0) return;
        shared.delete(texture.userData.sharedKey);
    }
    texture?.dispose();
}

// Built-in studio: procedural hall with light strips on the ceiling (studio-hall.js).
// At startup a small version on the main thread (1k, ~70 ms), the full one (renderStudioEnvironment, 4k) in a worker.
export function createStudioEnvironment(width = 1024, height = width / 2) {
    return share(`studio:${width}x${height}`, () => studioTexture(renderStudioHall(width, height, new Uint16Array(width * height * 4), THREE.DataUtils.toHalfFloat), width, height)).texture;
}

/** built-in studio in a worker (4k: sharp enough as a visible background) – once for the page */
export function renderStudioEnvironment(width = 4096, height = width / 2) {
    return share(`studio:${width}x${height}`, () => new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./studio-hall-worker.js', import.meta.url), { type: 'module', name: 'studio-hdri' });
        worker.onmessage = ({ data: msg }) => { worker.terminate(); resolve(studioTexture(msg.data, msg.width, msg.height)); };
        worker.onerror = e => { worker.terminate(); reject(new Error(e.message || 'studio worker failed')); };
        worker.postMessage({ width, height });
    })).promise;
}

function studioTexture(data, width, height) {
    const texture = new THREE.DataTexture(
        data, width, height, THREE.RGBAFormat, THREE.HalfFloatType, THREE.EquirectangularReflectionMapping,
        THREE.RepeatWrapping, THREE.ClampToEdgeWrapping, THREE.LinearFilter, THREE.LinearFilter,
    );
    texture.colorSpace = THREE.LinearSRGBColorSpace;
    texture.name = 'Studio';
    texture.needsUpdate = true;
    return texture;
}

// Default background without HDRI: dark grey centre, fading to black towards the edges (vignette).
// As an equirect texture whose forward direction (-Z) follows the camera via backgroundRotation –
// this way it works in the rasterizer AND in the path tracer (which only knows equirect backgrounds;
// glass then shows it correctly too). Falloff over the image radius (corner = 1), hence regenerated
// when the field of view or aspect ratio changes.
const VIGNETTE_CENTER = 0.06;   // linear, before ACES -> approx. #3a3a3a

export class VignetteBackground {
    constructor(width = 512, height = 256) {
        this.texture = new ProceduralEquirectTexture(width, height);
        this.texture.name = 'Vignette';
        this._key = '';
    }

    /**
     * Adapt to the camera; true if the texture was regenerated. look (the background picked in the environment panel –
     * viewer.js backdropLook): null = the built-in dark vignette (a scene value, as always), otherwise { type: 'radial'
     * (centre → edge) | 'linear' (top → bottom) | 'solid', ramp: scene colours along the gradient (tone-inverse.js
     * backgroundRamp, flat RGB), key }.
     */
    update(camera, scene, look = null) {
        scene.backgroundRotation.setFromQuaternion(camera.quaternion);
        const angle = viewAngle(camera);
        const key = angle.toFixed(1) + '/' + camera.aspect.toFixed(2) + (look ? '/' + look.key : '');
        if (key === this._key) return false;
        this._key = key;
        // screen radius (half height = 1) of a direction at angle θ from the view axis: perspective
        // tan θ / tan(fov/2); beyond it fisheye (fisheye.js: θ = k·atan(ρ·tan(limit/2))) → ρ = tan(θ/k) / tan(limit/2)
        const k = Math.max(1, angle / PERSPECTIVE_LIMIT);
        const tanEdge = Math.tan(THREE.MathUtils.degToRad(Math.min(angle, PERSPECTIVE_LIMIT) / 2));
        const corner = Math.hypot(1, camera.aspect);
        const ramp = look?.ramp, steps = ramp ? ramp.length / 3 : 0;
        // a colour along the ramp (t 0…1, linear between its entries)
        const fromRamp = (t, color) => {
            const f = Math.min(Math.max(t, 0), 1) * (steps - 1), i = Math.min(Math.floor(f), steps - 2), w = f - i;
            if (steps < 2) { color.setRGB(ramp[0], ramp[1], ramp[2]); return; }
            color.setRGB(ramp[i * 3] + (ramp[i * 3 + 3] - ramp[i * 3]) * w, ramp[i * 3 + 1] + (ramp[i * 3 + 4] - ramp[i * 3 + 1]) * w, ramp[i * 3 + 2] + (ramp[i * 3 + 5] - ramp[i * 3 + 2]) * w);
        };
        this.texture.generationCallback = (polar, uv, coord, color) => {
            // direction as in three.js equirectUV (u = atan2(z, x) / 2π + 0.5) – setFromSpherical(polar)
            // would be rotated by 90° around y; uv.x is already u - 0.5 here
            const a = uv.x * 2 * Math.PI;
            const c = -Math.sin(a) * Math.sin(polar.phi);   // -z = cos of the angle to the view direction
            const half = Math.acos(Math.min(Math.max(c, -1), 1)) / k;
            const ahead = half < Math.PI / 2 - 1e-4;
            if (!look) {
                let v = 0;
                if (ahead) {
                    const r = Math.tan(half) / tanEdge / corner;
                    v = VIGNETTE_CENTER * (1 - THREE.MathUtils.smoothstep(r, 0, 1.25));
                }
                color.setRGB(v, v, v);
                return;
            }
            if (look.type === 'solid') { fromRamp(0, color); return; }
            if (look.type === 'linear') {
                // height on the screen (top +1 … bottom −1): radius × the direction's up share in the image plane
                const up = Math.cos(polar.phi), side = Math.cos(a) * Math.sin(polar.phi);
                const across = Math.hypot(up, side);
                const sy = !ahead ? (up > 0 ? 1 : -1) : across < 1e-9 ? 0 : (Math.tan(half) / tanEdge) * (up / across);
                fromRamp((1 - sy) / 2, color);
                return;
            }
            fromRamp(ahead ? THREE.MathUtils.smoothstep(Math.tan(half) / tanEdge / corner, 0, 1.25) : 1, color);
        };
        this.texture.update();
        return true;
    }

    dispose() {
        this.texture.dispose();
    }
}

/**
 * Load an HDRI from public/hdr (decoded in a worker and downscaled to ≤ 4k width).
 * @param {string} url
 * @param {(p: {loaded?: number, total?: number, decoding?: boolean}) => void} [onProgress]
 * @returns {Promise<THREE.DataTexture>}
 */
export function loadHdri(url, onProgress) {
    // once for the page (players showing the same HDRI share it – progress for the first one)
    return share(`hdri:${url}`, () => decodeHdri(url, onProgress)).promise;
}

function decodeHdri(url, onProgress) {
    return new Promise((resolve, reject) => {
        const worker = new Worker(new URL('./hdr-worker.js', import.meta.url), { type: 'module', name: 'hdr-decode' });
        worker.onmessage = ({ data: msg }) => {
            if (msg.type === 'progress') { onProgress?.(msg); return; }
            worker.terminate();
            if (msg.type === 'error') { reject(new Error(msg.message)); return; }
            const texture = new THREE.DataTexture(
                msg.data, msg.width, msg.height, THREE.RGBAFormat, THREE.HalfFloatType, THREE.EquirectangularReflectionMapping,
                THREE.RepeatWrapping, THREE.ClampToEdgeWrapping, THREE.LinearFilter, THREE.LinearFilter,
            );
            texture.colorSpace = THREE.LinearSRGBColorSpace;
            texture.needsUpdate = true;
            if (msg.credit) texture.userData.credit = msg.credit;   // copyright holder from the file's metadata
            resolve(texture);
        };
        worker.onerror = e => { worker.terminate(); reject(new Error(e.message || 'HDR worker failed')); };
        worker.postMessage({ url });
    });
}

/**
 * The HDRI mirrored left ↔ right (u → 1 − u): some renderers read equirect panoramas the other way round than three.js
 * and the modeller – a scene made there (and its reference pictures) only matches with the panorama mirrored. A new texture
 * with its own data: the path tracer's importance table and the caustics' sun are cached per data.
 */
export function mirroredHdri(texture) {
    const { data, width, height } = texture.image;
    const out = new data.constructor(data.length);
    const row = width * 4;
    for (let y = 0; y < height; y++) {
        const o = y * row;
        for (let x = 0; x < width; x++) {
            const a = o + x * 4, b = o + (width - 1 - x) * 4;
            out[a] = data[b]; out[a + 1] = data[b + 1]; out[a + 2] = data[b + 2]; out[a + 3] = data[b + 3];
        }
    }
    const copy = new THREE.DataTexture(out, width, height, texture.format, texture.type, texture.mapping,
        texture.wrapS, texture.wrapT, texture.magFilter, texture.minFilter);
    copy.colorSpace = texture.colorSpace;
    copy.flipY = texture.flipY;
    copy.userData = { ...texture.userData, mirrored: !texture.userData.mirrored };
    copy.needsUpdate = true;
    return copy;
}

/** File names of the HDRIs in public/hdr (written into the page at build time, see index.astro) */
export function listHdris() {
    try {
        return JSON.parse(document.getElementById('hdr-list')?.textContent || '[]');
    } catch {
        return [];
    }
}
