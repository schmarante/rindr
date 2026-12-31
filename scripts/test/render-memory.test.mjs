import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bucketEdge, checkedGpuWork, denoisePlan, limitWholeDenoise, pacedEdge, renderMemory, retryDenoise, textureBytes, trackRenderMemory } from '../../src/scripts/render-memory.js';
import { denoiseTiles, denoiseWindowed } from '../../src/scripts/denoise-tiles.js';
import { renderLocalTiles } from '../../src/scripts/distributed/local-tiles.js';
import { encodePsd } from '../../src/scripts/psd-encode.js';
import { inflateSync } from 'node:zlib';

const MiB = 2 ** 20;
const oom = () => Object.assign(new Error('allocation'), { name: 'GPUOutOfMemoryError' });
// what oidn-webgpu reports for a failed allocation: the invalid buffer's validation error comes first
const invalid = () => Object.assign(new Error('invalid buffer'), { name: 'GPUValidationError' });

test('payload includes samples, mips, arrays, shrinking volumes and native copies', () => {
    const desc = { format: 'rgba16float', width: 8, height: 8, depthOrArrayLayers: 4, mipLevelCount: 2, sampleCount: 1 };
    assert.equal(textureBytes(desc), 8 * 4 * (64 + 16));
    assert.equal(textureBytes({ ...desc, dimension: '3d' }), 8 * (64 * 4 + 16 * 2));
    assert.equal(textureBytes({ ...desc, format: 'r32uint', sampleCount: 4 }), 4 * 4 * 4 * (64 + 16));
    let calls = 0;
    const create = d => ({ ...d, destroy() { calls++; } });
    const gpu = { createBuffer: create, createTexture: create, limits: { maxBufferSize: 512 * MiB, maxStorageBufferBindingSize: 128 * MiB } };
    trackRenderMemory(gpu);
    trackRenderMemory(gpu);
    const t = gpu.createTexture(desc), b = gpu.createBuffer({ size: MiB });
    const before = renderMemory(gpu);
    assert.equal(before.live, MiB + textureBytes(desc));
    assert.equal(before.binding, 128 * MiB);
    assert.ok(renderMemory(gpu, { mirrorBytes: 2 ** 32 }).scratch < before.scratch);
    b.destroy();
    b.destroy();
    assert.equal(renderMemory(gpu).live, textureBytes(desc));
    t.destroy();
    assert.equal(calls, 3);
    assert.equal(renderMemory(gpu).live, 0);
    assert.equal(renderMemory(gpu).peak, before.live);
});

test('memory and speed independently limit local tiles, even with generous binding limits', () => {
    const roomy = { fp16: true, binding: 512 * MiB, scratch: 448 * MiB, whole: 1536 * MiB, window: 448 * MiB, edge: Infinity, pixels: Infinity };
    const small = { ...roomy, scratch: 48 * MiB, whole: 48 * MiB, window: 48 * MiB };
    assert.equal(denoisePlan(roomy, 1920, 1080, 1024).stream, false);
    assert.equal(denoisePlan(small, 1920, 1080, 1024).stream, true);
    // the whole picture up to the library's strips, windows beyond them, on little memory or after a failure
    assert.equal(denoisePlan(roomy, 3840, 2160, 1024).stream, false);
    assert.equal(denoisePlan(roomy, 8192, 6144, 1024).stream, true);
    assert.equal(denoisePlan({ ...roomy, whole: 700 * MiB }, 3840, 2160, 1024).stream, true);
    assert.equal(denoisePlan({ ...roomy, whole: 700 * MiB }, 2560, 1440, 1024).stream, false);
    assert.equal(denoisePlan({ ...roomy, edge: 256 }, 1920, 1080, 1024).stream, true);
    const gpu = {};
    trackRenderMemory(gpu);
    limitWholeDenoise(gpu, 3840 * 2160);
    const { pixels } = renderMemory(gpu);
    assert.equal(denoisePlan({ ...roomy, pixels }, 3840, 2160, 1024).stream, true);
    assert.equal(denoisePlan({ ...roomy, pixels }, 1920, 1080, 1024).stream, false);
    assert.ok(denoisePlan(small, 8192, 6144, 1024).edge < denoisePlan(roomy, 8192, 6144, 1024).edge);
    assert.equal(denoisePlan({ ...roomy, binding: 16 * MiB }, 1920, 1080, 1024).stream, true);
    assert.ok(denoisePlan({ ...roomy, fp16: false }, 4096, 4096, 1024).edge < denoisePlan(roomy, 4096, 4096, 1024).edge);
    assert.ok(bucketEdge(small, 448) < bucketEdge(roomy, 448));
    assert.ok(bucketEdge(small, 448) < bucketEdge(small, 0));
    const stats = { inputPixelCount: 1024 ** 2, parts: 1, submitMs: { mean: 250 } };
    assert.equal(pacedEdge(896, stats, 250, 96, 320), 832);
    assert.equal(pacedEdge(128, stats, 250, 96, 320), 128);
    assert.equal(pacedEdge(896, null, 250, 96, 320), 320);
});

test('non-square OIDN windows cover the output exactly once and keep aligned context at seams', () => {
    for (const [width, height] of [[1, 1], [327, 561], [640, 359], [8192, 6144]]) {
        let area = 0;
        for (const t of denoiseTiles(width, height, 128, 96)) {
            assert.equal(t.y * width + t.x * t.h, area);
            assert.equal((t.left | t.top) % 16, 0);
            assert.ok(t.left <= Math.max(t.x - 96, 0) && t.top <= Math.max(t.y - 96, 0));
            assert.ok(t.left + t.width >= Math.min(width, t.x + t.w + 96));
            assert.ok(t.top + t.height >= Math.min(height, t.y + t.h + 96));
            assert.ok(t.width <= 320 && t.height <= 320 && t.left + t.width <= width && t.top + t.height <= height);
            area += t.w * t.h;
        }
        assert.equal(area, width * height);
    }
});

test('one received bucket, several local tiles, unchanged coordinates, samples and pass layout', async () => {
    const region = { x: 8, y: 7, w: 17, h: 13, fullW: 40, fullH: 37 };
    const pixels = (r, stride) => Float32Array.from({ length: r.w * r.h * stride }, (_, i) => {
        const p = Math.floor(i / stride);
        return (r.x + p % r.w + (r.y + Math.floor(p / r.w)) * r.fullW) * stride + i % stride;
    });
    for (const stride of [0, 6, 45]) {
        const progress = [];
        const output = await renderLocalTiles(region, 8, { passes: !!stride, onProgress: p => progress.push(p) }, (part, hooks) => {
            assert.ok(part.w <= 8 && part.h <= 8);
            assert.equal(part.fullH, region.fullH);
            assert.equal(hooks.onPartial, null);
            hooks.onProgress(1);
            const data = pixels(part, 4);
            return stride ? { data, passes: pixels(part, stride) } : data;
        });
        assert.deepEqual(output.data ?? output, pixels(region, 4));
        if (stride) assert.deepEqual(output.passes, pixels(region, stride));
        assert.equal(progress.length, 6);
        assert.equal(progress.at(-1), 1);
        assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
    }
});

test('a bucket slightly larger than the local edge is split evenly, without slivers', async () => {
    const parts = [];
    await renderLocalTiles({ x: 0, y: 0, w: 512, h: 512, fullW: 1024, fullH: 1024 }, 448, {}, part => {
        parts.push([part.w, part.h]);
        return new Float32Array(part.w * part.h * 4);
    });
    assert.deepEqual(parts, Array(4).fill([256, 256]));
});

test('scopes pop on throws, only allocation failures retry, and cancellation stops the next attempt', async () => {
    const gpu = { pushErrorScope() { this.open = true; }, popErrorScope() { this.open = false; return Promise.resolve(null); } };
    trackRenderMemory(gpu);
    const controller = new AbortController();
    await assert.rejects(checkedGpuWork(gpu, () => { throw Error('other'); }), /other/);
    assert.equal(gpu.open, false);
    const attempts = [];
    const result = await retryDenoise(gpu, 512, controller.signal, edge => {
        attempts.push(edge);
        if (edge > 128) throw oom();
        return true;
    }, () => {});
    assert.equal(result, true);
    assert.deepEqual(attempts, [512, 256, 128]);
    assert.equal(renderMemory(gpu).edge, 128);
    // a validation error may hide the failed allocation: smaller too, but remembered only once a smaller window worked
    const other = { ...gpu };
    trackRenderMemory(other);
    assert.equal(await retryDenoise(other, 512, controller.signal, edge => { if (edge > 256) throw invalid(); return edge; }, () => {}), 256);
    assert.equal(renderMemory(other).edge, 256);
    const broken = { ...gpu };
    trackRenderMemory(broken);
    await assert.rejects(retryDenoise(broken, 512, controller.signal, () => { throw invalid(); }, () => {}), /invalid buffer/);
    assert.equal(renderMemory(broken).edge, Infinity);
    await assert.rejects(retryDenoise(gpu, 256, controller.signal, () => { throw Error('shader'); }, assert.fail), /shader/);
    await assert.rejects(retryDenoise(gpu, 256, controller.signal, () => { throw oom(); }, () => controller.abort()), { name: 'AbortError' });
});

test('PSD streams grouped layers and a planar composite in bounded row bands', async () => {
    const width = 17, height = 37, calls = [];
    const read = k => async (y, rows) => {
        calls.push([k, y, rows]);
        return Float32Array.from({ length: width * rows * 4 }, (_, i) => (y * width * 4 + i + k) / 1024);
    };
    const layers = [1, 2].map(n => ({ name: String(n), group: 'guides', read: read(n) }));
    const encode = async band => Buffer.from(await (await encodePsd(width, height, layers, read(3), { band })).arrayBuffer());
    const full = await encode(height);
    calls.length = 0;
    const parts = await encode(8);
    assert.ok(calls.every(([, , n]) => n <= 8));
    assert.deepEqual(calls.slice(0, 4), [[1, 0, 8], [2, 0, 8], [1, 8, 8], [2, 8, 8]]);
    function decoded(file) {
        const start = file.indexOf('8BIMLr32') + 12;
        let pos = start + 2;
        const lengths = [];
        for (let i = 0; i < file.readUInt16BE(start); i++) {
            pos += 18;
            for (let j = 0; j < 4; j++, pos += 6) lengths.push(file.readUInt32BE(pos + 2));
            pos += 12;
            pos += file.readUInt32BE(pos) + 4;
        }
        assert.equal(lengths.length, 8);
        const channels = lengths.map(length => {
            const raw = inflateSync(file.subarray(pos + 2, pos + length));
            pos += length;
            assert.equal(raw.length, width * height * 4);
            return raw;
        });
        const composite = file.subarray(start + file.readUInt32BE(start - 4) + 2);
        assert.equal(composite.length, width * height * 12);
        return [...channels, composite];
    }
    assert.deepEqual(decoded(parts), decoded(full));
});

test('windowed OIDN retries with less scratch, keeps the source and frees incomplete results', async t => {
    for (const key of ['GPUTextureUsage', 'GPUBufferUsage']) {
        const original = globalThis[key];
        if (original) continue;
        globalThis[key] = { UNIFORM: 1, COPY_DST: 2, COPY_SRC: 4, TEXTURE_BINDING: 8, STORAGE_BINDING: 16 };
        t.after(() => { delete globalThis[key]; });
    }
    const live = new Set(), copies = [], writes = [];
    const alloc = o => {
        const r = { ...o, createView: () => ({}), destroy: () => live.delete(r) };
        live.add(r);
        return r;
    };
    const source = { width: 641, height: 341, format: 'rgba16float' };
    const device = {
        createTexture: ({ size }) => alloc({ width: size[0], height: size[1] }),
        createBuffer: alloc, pushErrorScope() {}, popErrorScope() { return Promise.resolve(null); },
        createShaderModule() {}, createComputePipeline: () => ({ getBindGroupLayout() {} }), createBindGroup() {},
        createCommandEncoder: () => ({
            copyTextureToTexture({ texture, origin }, dst, size) {
                assert.equal(texture, source);
                copies.push([...origin, ...size]);
            },
            beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
            finish() {},
        }),
        queue: { submit() {}, writeBuffer(buffer, offset, values) { writes.push([...values]); } },
    };
    const controller = new AbortController();
    let released = 0, progress = 0;
    const unet = {
        getDevice: () => device,
        async denoise({ color, normal, albedo }) {
            assert.equal(normal.width, color.width);
            assert.equal(albedo.height, color.height);
            if (color.width > 320) throw oom();
            return { output: { data: {} } };
        },
    };
    const opts = { unet, source, edge: 256, light: true, signal: controller.signal, release: () => released++,
        guides: () => ({ normal: {}, albedo: {} }), progress: p => { progress = p; } };
    const image = await denoiseWindowed(opts);
    assert.equal(progress, 1);
    assert.equal(released, 1);
    assert.deepEqual([...live], [image]);
    image.destroy();
    const expected = [...denoiseTiles(source.width, source.height, 128, 96)];
    assert.deepEqual(copies.slice(1), expected.map(t => [t.left, t.top, t.width, t.height]));
    assert.deepEqual(writes, expected.map(t => [t.x, t.y, t.w, t.h, t.x - t.left, t.y - t.top, t.width, 1]));
    // speed unknown at first: the first window's pace allows a larger one – once, started over from the beginning
    copies.length = writes.length = 0;
    const large = { ...source, width: 1281, height: 961 }, opened = { ...opts, unet: { ...unet, denoise: async () => ({ output: { data: {} } }) } };
    const texture = device.createCommandEncoder;
    device.createCommandEncoder = () => ({ ...texture(), copyTextureToTexture: ({ origin }, dst, size) => copies.push([...origin, ...size]) });
    let asked = 0;
    const paced = await denoiseWindowed({ ...opened, source: large, edge: 128, pace: () => { asked++; return 384; } });
    device.createCommandEncoder = texture;
    assert.equal(asked, 1);
    assert.deepEqual(copies.slice(1), [...denoiseTiles(1281, 961, 384, 96)].map(t => [t.left, t.top, t.width, t.height]));
    assert.equal(writes.reduce((n, w) => n + w[2] * w[3], 0), 1281 * 961);
    paced.destroy();
    // no memory for the larger window: on with the first size, which worked
    trackRenderMemory(device);
    writes.length = 0;
    (await denoiseWindowed({ ...opts, edge: 128, pace: () => 256 })).destroy();
    assert.deepEqual(writes, expected.map(t => [t.x, t.y, t.w, t.h, t.x - t.left, t.y - t.top, t.width, 1]));
    assert.equal(renderMemory(device).edge, 128);
    await assert.rejects(denoiseWindowed({ ...opts, edge: 128, progress: () => controller.abort() }), { name: 'AbortError' });
    assert.equal(live.size, 0);
});
