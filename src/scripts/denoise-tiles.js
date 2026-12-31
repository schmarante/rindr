// Feed OIDN one window at a time. GPU texture inputs use the same fixed HDR scale as a full GPU run.
// Keep the convolution grid anchored at pixel zero (four 2x downsamplings), including the last window.
import { checkedGpuWork, limitDenoiseEdge, maybeOutOfMemory, retryDenoise } from './render-memory.js';

function windowAt(start, length, edge, border) {
    const size = Math.min(length, edge + 2 * border);
    const origin = Math.max(0, Math.min(start - border, Math.ceil((length - size) / 16) * 16));
    return { origin, size: Math.min(size, length - origin) };
}

export function* denoiseTiles(width, height, edge, border) {
    // At an outside edge the missing context is useful output. Consume it once, including
    // the whole final window if it already reaches the opposite edge.
    for (let y = 0; y < height;) {
        const row = windowAt(y, height, edge, border);
        const h = row.origin + row.size - y - (row.origin + row.size === height ? 0 : border);
        for (let x = 0; x < width;) {
            const col = windowAt(x, width, edge, border);
            const w = col.origin + col.size - x - (col.origin + col.size === width ? 0 : border);
            yield { x, y, w, h, left: col.origin, top: row.origin, width: col.size, height: row.size };
            x += w;
        }
        y += h;
    }
}

const pipelines = new WeakMap();
function writeCore(device, params, tile, src, dst, original, light) {
    let pipeline = pipelines.get(device);
    if (!pipeline) {
        const module = device.createShaderModule({ code: /* wgsl */`
            struct Window { dst: vec2u, size: vec2u, offset: vec2u, stride: u32, light: u32 }
            @group(0) @binding(0) var<uniform> win: Window;
            @group(0) @binding(1) var<storage, read> pixels: array<vec4f>;
            @group(0) @binding(2) var result: texture_storage_2d<rgba16float, write>;
            @group(0) @binding(3) var original: texture_2d<f32>;

            @compute @workgroup_size(8, 8)
            fn main(@builtin(global_invocation_id) id: vec3u) {
                if (any(id.xy >= win.size)) { return; }
                let p = id.xy + win.offset;
                var value = pixels[p.y * win.stride + p.x];
                if (win.light != 0u) {
                    value = vec4f(max(value.rgb, vec3f(0.0)), textureLoad(original, p, 0).a);
                }
                textureStore(result, win.dst + id.xy, value);
            }
        ` });
        pipeline = device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint: 'main' } });
        pipelines.set(device, pipeline);
    }
    const { x, y, w, h, left, top, width } = tile;
    device.queue.writeBuffer(params, 0, new Uint32Array([x, y, w, h, x - left, y - top, width, Number(light)]));
    const bind = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: [
        { binding: 0, resource: { buffer: params } }, { binding: 1, resource: { buffer: src } },
        { binding: 2, resource: dst.createView() }, { binding: 3, resource: original.createView() },
    ] });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bind);
    pass.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
}

// Never publish a partial texture. The source survives cancellation and a retry at a smaller edge.
// pace(): the edge the first window's speed allows – once, when it was unknown before. Much larger: start over with it.
export async function denoiseWindowed({ unet, source, edge, guides, signal, progress, release, pace = null, light = false }) {
    const device = unet.getDevice();
    const { width, height, format } = source;
    const border = unet._session?.defaultTileOverlap ?? 96;
    let result, params;
    try {
        await checkedGpuWork(device, () => {
            result = device.createTexture({ label: 'Denoised image', size: [width, height], format: 'rgba16float',
                usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
            params = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        });
        const run = async size => {
            let input, faster = 0;
            try {
                for (const tile of denoiseTiles(width, height, size, border)) {
                    signal.throwIfAborted();
                    const { width: w, height: h, left, top } = tile;
                    const images = await checkedGpuWork(device, () => {
                        if (input?.width !== w || input.height !== h) {
                            input?.destroy();
                            input = device.createTexture({ size: [w, h], format,
                                usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
                        }
                        const encoder = device.createCommandEncoder();
                        encoder.copyTextureToTexture({ texture: source, origin: [left, top] }, { texture: input }, [w, h]);
                        device.queue.submit([encoder.finish()]);
                        const image = data => ({ data, width: w, height: h });
                        const { normal, albedo } = guides(tile);
                        return { color: image(input), normal: image(normal), albedo: image(albedo) };
                    });
                    signal.throwIfAborted();
                    const { output } = await unet.denoise(images, { signal, priority: 'throughput', scheduling: 'event-loop' });
                    signal.throwIfAborted();
                    const paced = pace?.() ?? 0;
                    pace = null;
                    if (paced >= size * 1.5 && tile.w * tile.h < width * height / 4) { faster = paced; break; }
                    await checkedGpuWork(device, () => writeCore(device, params, tile, output.data, result, input, light));
                    signal.throwIfAborted();
                    progress((tile.y * width + (tile.x + tile.w) * tile.h) / (width * height));
                }
            } finally { input?.destroy(); }
            if (!faster) return size;
            await release();   // the small window's network buffers
            try { return await run(faster); } catch (err) {
                signal.throwIfAborted();
                if (!maybeOutOfMemory(err)) throw err;
                limitDenoiseEdge(device, size);   // no memory for the larger one: the small one worked
                await release();
                return run(size);
            }
        };
        await retryDenoise(device, edge, signal, run, release);
        signal.throwIfAborted();
        const finished = result;
        result = null;
        return finished;
    } finally {
        params?.destroy();
        result?.destroy();
    }
}
