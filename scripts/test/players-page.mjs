// A page that embeds players (dist/player/) and counts what they register on it: listeners of window and document, timers,
// workers, GPU buffers and textures. window.held() → what is there now; heldDetails() names it (window.traceGpu = true
// before: with the place each GPU object was made).
export const playersPage = script => `<!DOCTYPE html><meta charset="utf-8"><title>players</title>
<style>rindr-player { display: block; width: 320px; height: 200px }</style><body><script>
{
    const listeners = new Map(), timers = new Set(), workers = new Set(), gpu = new Map();
    for (const target of [window, document]) {
        const { addEventListener, removeEventListener } = target, name = target === window ? 'window' : 'document';
        const key = (type, fn, o) => [name, type, !!(typeof o === 'object' ? o?.capture : o)].join(' ');
        target.addEventListener = function (type, fn, o) {
            const k = key(type, fn, o), entry = { fn, k, at: new Error().stack.split('\\n').slice(2, 5).join(' < ') };
            listeners.set(entry, k);
            const gone = () => listeners.delete(entry);
            o?.signal?.addEventListener('abort', gone);
            if (o?.once) { addEventListener.call(this, type, gone, o); }
            return addEventListener.call(this, type, fn, o);
        };
        target.removeEventListener = function (type, fn, o) {
            const k = key(type, fn, o);
            for (const e of listeners.keys()) if (e.fn === fn && e.k === k) listeners.delete(e);
            return removeEventListener.call(this, type, fn, o);
        };
    }
    const { setInterval, clearInterval } = window;
    window.setInterval = (...a) => { const id = setInterval(...a); timers.add(id); return id; };
    window.clearInterval = id => { timers.delete(id); clearInterval(id); };
    window.Worker = class extends Worker { constructor(...a) { super(...a); workers.add(this); } terminate() { workers.delete(this); super.terminate(); } };
    if (window.GPUDevice) {
        const track = (method, size) => { const make = GPUDevice.prototype[method]; GPUDevice.prototype[method] = function (d) { const o = make.call(this, d); gpu.set(o, { bytes: size(o, d), label: d.label || '', kind: method.slice(6), at: window.traceGpu ? new Error().stack.split('\\n').slice(2, 40).join(' < ') : '' }); return o; }; };
        track('createBuffer', b => b.size);
        track('createTexture', t => { const px = { rgba16float: 8, rgba32float: 16, r8unorm: 1, rg16float: 4, r16float: 2 }[t.format] ?? 4; return t.width * t.height * t.depthOrArrayLayers * t.sampleCount * px * (t.mipLevelCount > 1 ? 4 / 3 : 1); });
        for (const T of [GPUBuffer, GPUTexture]) { const { destroy } = T.prototype; T.prototype.destroy = function () { gpu.delete(this); return destroy.call(this); }; }
    }
    window.held = () => ({ listeners: listeners.size, timers: timers.size, workers: workers.size, resources: gpu.size, megabytes: Math.round([...gpu.values()].reduce((a, g) => a + g.bytes, 0) / 1e6) });
    window.heldDetails = () => ({ listeners: [...listeners.keys()].map(e => e.k + ' ' + e.at), gpu: [...gpu.values()] });
}
</script><script type="module" src="${script}"></script>`;
