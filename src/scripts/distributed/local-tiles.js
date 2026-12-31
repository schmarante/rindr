// Preserve the wire bucket, camera coordinates and pixel-major results. A client with a small working
// budget traces pieces serially. Only a complete bucket goes back (there is no common partial sample).
export async function renderLocalTiles(region, edge, options, render) {
    const { w, h } = region;
    if (w <= edge && h <= edge) return render(region, options);
    const data = new Float32Array(w * h * 4);
    // Even parts: a full edge plus the remainder would leave slivers that cost a round of their own and keep the GPU idle.
    const stepX = Math.ceil(w / Math.ceil(w / edge)), stepY = Math.ceil(h / Math.ceil(h / edge));
    let passes, done = 0;
    for (let y = 0; y < h; y += stepY) for (let x = 0; x < w; x += stepX) {
        options.signal?.throwIfAborted();
        const width = Math.min(stepX, w - x), height = Math.min(stepY, h - y);
        const area = width * height;
        const part = await render({ ...region, x: region.x + x, y: region.y + y, w: width, h: height }, {
            ...options, onPartial: null, onProgress: p => options.onProgress?.((done + area * p) / (w * h)),
        });
        const insert = (src, dst, stride) => {
            const row = width * stride;
            for (let i = 0; i < height; i++) dst.set(src.subarray(i * row, (i + 1) * row), ((y + i) * w + x) * stride);
        };
        insert(part.data ?? part, data, 4);
        if (part.passes) {
            const stride = part.passes.length / area;
            passes ??= new Float32Array(w * h * stride);
            insert(part.passes, passes, stride);
        }
        done += area;
    }
    return passes ? { data, passes } : data;
}
