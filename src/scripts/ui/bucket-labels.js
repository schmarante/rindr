// The buckets of a distributed render being worked on, over the 3D view (notes/distributed.md): a frame in the client's
// colour with corner brackets, its name, a progress bar – part of the interface. The engine (and the render clients)
// deliver the buckets' picture; which bucket is rendered by whom and how far comes as data (viewer.js toUi.buckets) – a
// remote UI (?remote) draws them itself over the engine's video.
//   createBucketLabels(container) → draw(state) – state { width, height, pending: [{ x, y, w, h, color, name, progress }] }
//   (picture pixels, y from the top) or null (no job)
export function createBucketLabels(container) {
    const c = document.createElement('canvas');
    c.className = 'pointer-events-none absolute inset-0 size-full';
    c.dataset.part = 'bucket-labels';
    c.hidden = true;
    container.append(c);
    return {
        draw(state) {
            c.hidden = !state;
            const dpr = window.devicePixelRatio || 1;
            const cw = Math.round(c.clientWidth * dpr), ch = Math.round(c.clientHeight * dpr);
            if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
            const g = c.getContext('2d');
            g.clearRect(0, 0, cw, ch);
            if (!state?.width) return;
            // the picture letterboxed in the view when its aspect differs (a picture size of the render window)
            const k = Math.min(cw / state.width, ch / state.height), sx = k, sy = k;
            const ox = (cw - state.width * k) / 2, oy = (ch - state.height * k) / 2;
            const font = Math.round(9 * dpr);
            g.font = `600 ${font}px ui-sans-serif, system-ui, sans-serif`;
            g.textBaseline = 'top';
            for (const p of state.pending) {
                const X = Math.round(ox + p.x * sx) + 0.5, Y = Math.round(oy + p.y * sy) + 0.5, W = Math.round(p.w * sx) - 1, H = Math.round(p.h * sy) - 1;
                g.lineWidth = Math.max(1, dpr);
                g.strokeStyle = p.color;
                g.strokeRect(X, Y, W, H);
                // corner brackets thicker (like a viewfinder)
                g.lineWidth = 3 * dpr;
                const k = Math.min(W, H) * 0.2;
                g.beginPath();
                for (const [px, py, dx, dy] of [[X, Y, 1, 1], [X + W, Y, -1, 1], [X, Y + H, 1, -1], [X + W, Y + H, -1, -1]]) {
                    g.moveTo(px + dx * k, py); g.lineTo(px, py); g.lineTo(px, py + dy * k);
                }
                g.stroke();
                // name tag
                const text = p.name || '?';
                const tw = g.measureText(text).width + 8 * dpr;
                g.fillStyle = p.color;
                g.fillRect(X, Y, Math.min(tw, W), font + 4 * dpr);
                g.fillStyle = '#0b0b0b';
                g.save();
                g.beginPath();
                g.rect(X, Y, W, font + 4 * dpr);
                g.clip();
                g.fillText(text, X + 4 * dpr, Y + 2 * dpr);
                g.restore();
                // progress
                g.fillStyle = 'rgba(0,0,0,0.5)';
                g.fillRect(X + 2 * dpr, Y + H - 5 * dpr, W - 4 * dpr, 3 * dpr);
                g.fillStyle = p.color;
                g.fillRect(X + 2 * dpr, Y + H - 5 * dpr, (W - 4 * dpr) * Math.min(p.progress || 0, 1), 3 * dpr);
            }
        },
    };
}
