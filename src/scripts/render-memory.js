// Device-local render decisions. WebGPU exposes limits per resource, never the free memory of a GPU.
// Budget temporary work conservatively even on a machine reporting lots of system RAM.
import { memoryBudget } from './memory-budget.js';

const MiB = 2 ** 20;
// The library runs a whole picture in row strips up to about this size, beyond it in many small tiles.
const WHOLE_PIXELS = 12.5e6;
const devices = new WeakMap();

// Estimate pixel payload only. Driver padding, swap chains and acceleration structures are outside our view.
export function textureBytes(t) {
    const channels = /^(rgba|bgra|rg|r)(8|16|32)/.exec(t.format);
    const bytes = channels ? channels[1].length * Number(channels[2]) / 8
        : t.format === 'depth16unorm' ? 2 : t.format === 'depth32float-stencil8' ? 8 : 4;
    let total = 0;
    for (let level = 0; level < t.mipLevelCount; level++) {
        const layers = t.dimension === '3d' ? Math.max(1, t.depthOrArrayLayers >> level) : t.depthOrArrayLayers;
        total += Math.max(1, t.width >> level) * Math.max(1, t.height >> level) * layers;
    }
    return total * bytes * t.sampleCount;
}

// Only the shared renderer's device, after the accelerator has installed its prototype hooks. Never hold a
// resource alive for accounting. Explicit destroy is immediate, abandoned resources drop out at collection.
export function trackRenderMemory(device) {
    if (!device || devices.has(device)) return;
    const state = { live: 0, peak: 0, edge: Infinity, pixels: Infinity };
    try {
        const previous = Number(sessionStorage.getItem('rindr.denoiseEdge'));
        if (previous >= 128 && previous <= 1024 && previous % 64 === 0) state.edge = previous;
    } catch { /* storage disabled */ }
    devices.set(device, state);
    const release = bytes => { state.live -= bytes; };
    const registry = new FinalizationRegistry(release);
    for (const key of ['createBuffer', 'createTexture']) {
        const create = device[key];
        if (!create || !Object.isExtensible(device)) continue;
        device[key] = function (descriptor) {
            const resource = create.call(this, descriptor);
            const bytes = key === 'createBuffer' ? resource.size : textureBytes(resource);
            if (!bytes || !Object.isExtensible(resource)) return resource;
            state.live += bytes;
            state.peak = Math.max(state.peak, state.live);
            registry.register(resource, bytes, resource);
            const destroy = resource.destroy;
            resource.destroy = function () {
                destroy.call(this);
                if (registry.unregister(this)) release(bytes);
            };
            return resource;
        };
    }
}

export function renderMemory(device, accelerator, cautious) {
    const { live = 0, peak = 0, edge = Infinity, pixels = Infinity } = devices.get(device) ?? {};
    const mirrored = accelerator?.mirrorBytes ?? 0;
    // RAM bounds the scratch allowance on shared-memory devices. More resident scene data and native
    // mirrors reduce it on any device. Keep a small working set even when the estimate is already high.
    const budget = memoryBudget();
    const available = Math.min(budget, 3 * 2 ** 30) - live - mirrored;
    const scratch = cautious ? 48 * MiB : Math.max(48 * MiB, Math.min(448 * MiB, available / 6));
    // The whole picture in one denoise is the normal case and much faster than windows: it may take half of what is left.
    // Both can shrink after a failed allocation (a bucket cannot), so they count with the full budget.
    const free = budget - live - mirrored;
    const whole = cautious ? scratch : Math.max(scratch, free / 2);
    const window = cautious ? scratch : Math.max(scratch, Math.min(448 * MiB, free / 6));
    const binding = Math.min(device?.limits?.maxBufferSize ?? Infinity, device?.limits?.maxStorageBufferBindingSize ?? Infinity);
    const fp16 = device?.features?.has('shader-f16') ?? false;
    return { live, peak, mirrored, scratch, whole, window, binding, edge, pixels, fp16 };
}

export function denoisePlan(memory, width, height, maxEdge, overlap = 96) {
    const { binding, whole, window, edge, fp16 } = memory;
    const pixels = width * height;
    // Packed RGB + both guides cost 48 B/px in addition to the guides and the result. Reserve
    // room for the network. Windows are the exception: pictures beyond the library's strips, too little memory for the
    // whole one, or an allocation that failed before (this size or larger, or even a window).
    const network = fp16 ? 128 : 256;
    const stream = edge < Infinity || pixels > WHOLE_PIXELS || pixels >= memory.pixels || pixels * 16 > binding
        || pixels * 80 + network * MiB > whole;
    // ~280 B/input pixel for fp16 activations plus colour, guides, conversion and tile output.
    // On devices without shader-f16 budget for full float activations.
    const side = Math.sqrt(Math.min(window / (fp16 ? 384 : 672), binding / network));
    const core = Math.floor((side - 2 * overlap) / 64) * 64;
    return { stream, edge: Math.max(128, Math.min(maxEdge, edge, core)) };
}

export function bucketEdge({ binding, scratch }, passBytes) {
    // Includes storage layers, counters and readback, with the pass buffer and a staging copy when needed.
    const pixels = Math.min(scratch / (96 + 2 * passBytes), (binding - 32) / Math.max(16, passBytes));
    return Math.max(64, Math.floor(Math.sqrt(pixels) / 64) * 64);
}

// Only remember downward corrections after allocation failures. A fast run says nothing about free VRAM.
export function limitDenoiseEdge(device, edge) {
    const state = devices.get(device);
    if (!state) return;
    state.edge = Math.min(state.edge, edge);
    try { sessionStorage.setItem('rindr.denoiseEdge', String(state.edge)); } catch { /* storage disabled */ }
}

// The whole picture did not fit: this size and larger ones in windows from now on, smaller ones still whole.
export function limitWholeDenoise(device, pixels) {
    const state = devices.get(device);
    if (state) state.pixels = Math.min(state.pixels, pixels);
}

export function pacedEdge(max, run, budgetMs, border, initial) {
    if (!(run?.inputPixelCount > 0 && run.submitMs?.mean > 0 && run.parts > 0)) return Math.min(max, initial);
    const rate = run.submitMs.mean * run.parts / run.inputPixelCount;
    const edge = Math.floor((Math.sqrt(budgetMs / rate) - 2 * border) / 64) * 64;
    return Math.max(128, Math.min(max, edge));
}

const isGpuError = (err, type) => err?.constructor?.name === type || err?.name === type;
export const outOfMemory = err => isGpuError(err, 'GPUOutOfMemoryError');
// oidn-webgpu reports the first error of its scopes, validation before out-of-memory. A buffer that could not be allocated
// is invalid and fails validation at its first use, so a validation error can hide a failed allocation.
export const maybeOutOfMemory = err => outOfMemory(err) || isGpuError(err, 'GPUValidationError');

// A scope must never stay on a shared device across an await (other players and the denoiser use scopes too).
export async function checkedGpuWork(device, submit) {
    device.pushErrorScope('out-of-memory');
    // An invalid resource from an allocation failure can also trigger a validation error on use.
    device.pushErrorScope('validation');
    let result, failure;
    try { result = submit(); } catch (err) { failure = err; }
    const [validation, memory] = await Promise.all([device.popErrorScope(), device.popErrorScope()]);
    if (memory || failure || validation) throw memory || failure || validation;
    return result;
}

export async function retryDenoise(device, edge, signal, run, release) {
    for (let unsure = false; ;) {
        signal.throwIfAborted();
        try {
            const result = await run(edge);
            if (unsure) limitDenoiseEdge(device, edge);   // the smaller window worked: it was the memory
            return result;
        } catch (err) {
            signal.throwIfAborted();
            if (!maybeOutOfMemory(err)) throw err;
            await release();
            if (edge <= 128) throw err;
            edge = Math.max(128, Math.floor(edge / 128) * 64);
            if (outOfMemory(err)) limitDenoiseEdge(device, edge);
            else unsure = true;
        }
    }
}
