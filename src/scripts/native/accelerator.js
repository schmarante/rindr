// HQ accelerator: the path tracer's megakernel runs on RINDR-Render.exe of this computer (clients/windows – D3D12 with
// hardware ray tracing, native/service.h) instead of in the browser. The page stays the brain (scene, materials, the
// kernel's WGSL); the program is a small GPU of its own behind a WebSocket on 127.0.0.1 (notes/render-split.md
// "HQ-Beschleuniger").
// How: hooks on the WebGPU objects (installed by runtime.js at the start, before the renderer creates anything – only
// when wanted: setting or ?native) know every buffer, texture, view, sampler, bind group and pipeline. The megakernel's resources are
// mirrored in the program (copied once – snapshot – then kept up to date: CPU writes and copies between mirrored
// resources are sent along); its dispatches inside a forwarding scope (pathtracer.js: the view's samples, renderRegion)
// run only there. Other kernels writing a mirrored resource run in both when the program has them compiled (the
// library's zero-out kernels at a restart), else the resource is marked and copied again before the next dispatch there.
// The picture comes back on request (pull: into the browser's texture – the image chain as usual; readTexture: buckets).
// Rounds: the path tracer ends each frame's dispatches with endRound() – busy until the program finished them (and,
// every PULL_MS and at the last sample, the picture is back).
/* global GPUDevice, GPUPipelineLayout, GPUTexture, GPUTextureView, GPUSampler, GPUBuffer, GPUBufferUsage, GPUTextureUsage, GPUMapMode, GPUQueue, GPUCommandEncoder, GPUComputePassEncoder, Float16Array */
import { WindowLink } from './window-link.js';
import { debugLog } from '../log.js';

const PORTS = [39821, 39822, 39823, 39824];   // as service::PORTS (clients/windows/native/service.h)
const PULL_MS = 250;   // at most this often an intermediate picture comes back – less often when that takes long (PULL_SHARE)
const PULL_SHARE = 0.2;
const SMALL_BUFFER = 256 * 1024;
const HANDOVER_BATCH = 256 << 20;   // the scene goes over in batches of this many bytes (staging memory)   // mirrored on demand for a kernel run in both (uniforms)
const CHUNK = 4 << 20;   // bytes per message of a large write – one at a time with a pause between (the page stays responsive)
const BPP = { rgba32float: 16, rgba32uint: 16, rgba32sint: 16, rgba16float: 8, rgba16uint: 8, rg32float: 8, rg32uint: 8, rgba8unorm: 4,
    'rgba8unorm-srgb': 4, bgra8unorm: 4, rgba8uint: 4, r32uint: 4, r32sint: 4, r32float: 4, rg16float: 4, r16float: 2, r8unorm: 1,
    rg8unorm: 2, rgb10a2unorm: 4, rg11b10ufloat: 4 };
const isMega = code => code.length > 100000 && code.includes('rindr_bucket');

// the bindings a kernel really writes ("group:binding"), from its WGSL – three.js declares storage buffers read_write
// also when the kernel only reads them (the layout says writable for the whole scene): an assignment to an element,
// a pointer to it (atomics, arguments) or a textureStore; writeOnly: storage textures it cannot read (a restart's
// zero-out kernels). null: declarations not understood (the layout decides, everything counts as read)
const writesCache = new Map();
function writesOf(code) {
    if (writesCache.has(code)) return writesCache.get(code);
    const decl = /@(binding|group)\(\s*(\d+)\s*\)\s*@(binding|group)\(\s*(\d+)\s*\)\s*var(<[^>]*>)?\s+(\w+)\s*:\s*([^;]+);/g;
    const writes = new Set(), writeOnly = new Set();
    let m, seen = 0;
    while ((m = decl.exec(code))) {
        seen++;
        const binding = m[1] === 'binding' ? m[2] : m[4], group = m[1] === 'group' ? m[2] : m[4];
        const space = m[5] || '', name = m[6], type = m[7];   // (name: \w only – safe in the expressions below)
        let written = false;
        if (/read_write/.test(space)) {
            written = new RegExp(`(^|[^\\w.])${name}\\b[^;{}]*?\\]\\s*(\\.\\w+\\s*)*([-+*/|&^%]|<<|>>)?=(?!=)`, 'm').test(code)
                || new RegExp(`&\\s*\\(?\\s*${name}\\b`).test(code)
                || new RegExp(`(^|[^\\w.])${name}\\s*(\\.\\w+\\s*)*([-+*/|&^%]|<<|>>)?=(?!=)`, 'm').test(code);
        } else if (/texture_storage/.test(type)) {
            // stored to (three-gpu-pathtracer 0.0.31 stores its output layers directly – no kernel hands a storage
            // texture to a function any more)
            written = !/,\s*read\s*>/.test(type) && new RegExp(`textureStore\\s*\\(\\s*${name}\\b`).test(code);
            if (/,\s*write\s*>/.test(type)) writeOnly.add(`${group}:${binding}`);
        }
        if (written) writes.add(`${group}:${binding}`);
    }
    const out = seen ? { writes, writeOnly } : null;
    writesCache.set(code, out);
    return out;
}

const origin3 = v => (Array.isArray(v) ? [v[0] || 0, v[1] || 0, v[2] || 0] : [v?.x || 0, v?.y || 0, v?.z || 0]);

let instance = null;
/** the accelerator of this page (null: not wanted) */
export const getAccelerator = () => instance;

/** installs the hooks (before the WebGPU device exists) and connects in the background */
export function installAccelerator() {
    if (instance || typeof GPUDevice === 'undefined') return instance;
    instance = new Accelerator();
    instance.connect();
    return instance;
}

class Accelerator {
    constructor() {
        this.state = 'connecting';   // connecting | ready | off (not reachable / failed)
        this.info = null;            // { adapter, rayTracing }
        this.error = '';
        this.scope = false;          // pathtracer.js: megakernel dispatches go to the program
        this.paused = false;         // everything in the browser (A/B tests: tests/render-split/native-hq-test.cjs)
        this.lostListeners = new Set();   // () => void – the program's pictures are gone (restart in the browser)
        // (bytes to send) => true (hand the scene over now) | false (the browser is done sooner: after its picture –
        // prefetch()) | null (not known yet) – pathtracer.js; without it the scene goes over at once
        this.worthIt = null;
        // the scene transfer's pace (bytes per ms): measured with every transfer; until then by the way – a window's
        // shared memory ≈ 400 MB/s, a socket ≈ 60 MB/s
        this.bytesPerMs = 60e3;
        this._deferred = null;   // { pm, k }: the scene goes over after the current picture
        this.onChange = null;        // () => void – state changed (settings show it)
        this._meta = new WeakMap();
        this._id = 1;
        this._mirrors = new Map();   // key → { obj, dirty }
        this._kernels = new Map();   // WGSL → { state: 'compiling' | 'compiled' (megakernel, scene not there) | 'ready' | 'failed', id }
        this._sets = new Map();      // binding list (JSON) → its number there
        this._queue = [];
        this._pumping = false;
        this._req = 1;
        this._waiting = new Map();
        this._roundForwarded = 0;
        this._inFlight = 0;
        this._pulling = false;
        this._lastPull = 0;
        this._pullEvery = PULL_MS;
        this._handover = null;
        this.skippedHere = 0;        // megakernel dispatches left out (a stand-in, _early) – the path tracer restarts its picture
        this._skippedOn = null;      // the stand-in's metadata of the last one
        this.stats = { dispatches: 0, gpuMs: 0, rounds: 0, uploaded: 0, pulled: 0, byKey: {}, dirty: {}, kernels: {}, pulls: 0, pullMs: 0, syncMs: 0 };
        this._install();
    }

    /** a window's channel (shared memory, ≈ 8× a socket): large read-backs pay (light passes) */
    get fastChannel() { return this.info?.port === 'window'; }
    /** the program can take the megakernel (hardware ray tracing – without it the browser is as fast) */
    get usable() { return this.state === 'ready' && !!this.info?.rayTracing && !this.paused; }
    /**
     * rounds or a picture on the way: the path tracer waits (shows the last picture). Not while the scene goes over: it
     * traces itself meanwhile (what it writes there is newer here – copied again before the first dispatch there)
     */
    get busy() { return this._inFlight > 1 || this._pulling; }
    /** the program has the texture and it is up to date there */
    holds(obj) { const m = this._mirrors.get(this._key(obj)); return !!m && !m.dirty && this.state === 'ready'; }
    /** the program has a newer version of it (its samples; an intermediate picture brought back leaves it so) */
    newer(obj) { return this.state === 'ready' && !!this._mirrors.get(this._key(obj))?.exe; }
    /** megakernel dispatches went to the program since the last endRound() */
    get forwardedThisRound() { return this._roundForwarded > 0; }

    async connect() {
        // in a window of RINDR-Render.exe (WebView2): its own channel – shared memory instead of a socket
        if (globalThis.chrome?.webview) {
            if (await this._tryWindow()) return;
            this.state = 'off';
            this.error = 'no channel';
            this.onChange?.();
            return;
        }
        // opened by RINDR-Render.exe (?native): it may still be starting – a few more tries
        const tries = new URLSearchParams(location.search).has('native') ? 8 : 1;
        for (let t = 0; t < tries; t++) {
            if (t) await new Promise(resolve => setTimeout(resolve, 1000));
            if (await this._tryPorts()) return;
        }
        this.state = 'off';
        this.error = 'not reachable';
        this.onChange?.();
    }

    async _tryWindow() {
        const link = new WindowLink(globalThis.chrome.webview);
        try {
            await link.open(10000);
            this._ws = link;
            link.onmessage = e => this._receive(e.data);
            const { h } = await Promise.race([this._call({ op: 'hello' }),
                new Promise((resolve, reject) => setTimeout(() => reject(new Error('no answer')), 10000))]);
            this.info = { adapter: h.adapter, rayTracing: !!h.rayTracing, port: 'window' };
            this.bytesPerMs = 300e3;
            this.state = 'ready';
            debugLog(`[Accelerator] ${h.adapter} through the window's channel, hardware ray tracing ${h.rayTracing ? 'yes' : 'no'}`);
            this.onChange?.();
            return true;
        } catch (err) {
            console.warn('[Accelerator] window channel:', err?.message || err);
            link.close();
            return false;
        }
    }

    async _tryPorts() {
        for (const port of PORTS) {
            const ws = await new Promise(resolve => {
                const s = new WebSocket(`ws://127.0.0.1:${port}/rindr`);
                s.binaryType = 'arraybuffer';
                // (the program answers once its GPU is ready – a moment after its start)
                const timer = setTimeout(() => { s.close(); resolve(null); }, 5000);
                s.onopen = () => { clearTimeout(timer); resolve(s); };
                s.onerror = () => { clearTimeout(timer); resolve(null); };
            });
            if (!ws) continue;
            this._ws = ws;
            ws.onmessage = e => this._receive(e.data);
            try {
                const { h } = await Promise.race([this._call({ op: 'hello' }),
                    new Promise((resolve, reject) => setTimeout(() => reject(new Error('no answer')), 5000))]);
                ws.onclose = () => this._lost('connection closed');
                this.info = { adapter: h.adapter, rayTracing: !!h.rayTracing, port };
                this.state = 'ready';
                debugLog(`[Accelerator] ${h.adapter} on port ${port}, hardware ray tracing ${h.rayTracing ? 'yes' : 'no'}`);
                this.onChange?.();
                return true;
            } catch { ws.close(); }
        }
        return false;
    }

    _lost(reason) {
        if (this.state === 'off') return;
        const had = this._mirrors.size > 0;
        this.state = 'off';
        this.error = reason;
        console.warn(`[Accelerator] off: ${reason}`);
        this._mirrors.clear();
        this._queue.length = 0;
        for (const w of this._waiting.values()) w.reject(new Error(reason));
        this._waiting.clear();
        this._inFlight = 0;
        this._pulling = false;
        this._handover = null;
        try { this._ws?.close(); } catch { /* closed */ }
        this.onChange?.();
        if (had) for (const f of this.lostListeners) f();
    }

    // --- protocol: [u32 header length][header JSON][payload] ---
    _frame(header, payload) {
        const h = new TextEncoder().encode(JSON.stringify(header));
        const out = new Uint8Array(4 + h.length + (payload?.byteLength ?? 0));
        new DataView(out.buffer).setUint32(0, h.length, true);
        out.set(h, 4);
        if (payload) out.set(payload, 4 + h.length);
        return out;
    }
    _receive(data) {
        const len = new DataView(data).getUint32(0, true);
        const h = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, len)));
        const payload = new Uint8Array(data, 4 + len);
        if (h.op === 'error' && !this._waiting.has(h.req)) { this._lost(`${h.command}: ${h.message}`); return; }
        const w = this._waiting.get(h.req);
        if (!w) return;
        this._waiting.delete(h.req);
        if (h.op === 'error') w.reject(new Error(h.message));
        else w.resolve({ h, payload });
    }
    // in order with everything queued; payload: bytes, or a function returning a promise of them (snapshots)
    _send(header, payload) {
        if (this.state === 'off') return;
        this._queue.push({ header, payload });
        // not at once: a snapshot's copy is submitted at the end of the submit being handled – mapping its staging buffer
        // before would read it too early
        queueMicrotask(() => this._pump());
    }
    _call(header, payload) {
        const req = this._req++;
        const p = new Promise((resolve, reject) => this._waiting.set(req, { resolve, reject }));
        if (this.state === 'connecting') this._ws.send(this._frame({ ...header, req }));
        else this._send({ ...header, req }, payload);
        return p;
    }
    async _pump() {
        if (this._pumping) return;
        this._pumping = true;
        try {
            while (this._queue.length && this.state !== 'off') {
                const { header, payload } = this._queue.shift();
                let data = typeof payload === 'function' ? await payload() : payload;
                if (this.state === 'off') { data?.release?.(); break; }
                if (data?.release) {   // a snapshot's mapped staging memory: sent from there, then released
                    try { await this._sendLarge(header, data.bytes, data.parts); } finally { data.release(); }
                    continue;
                }
                if (data && header.op === 'writeBuffer' && data.byteLength > CHUNK) { await this._sendLarge(header, data); continue; }
                await this._room();
                this._ws.send(this._frame(header, data));
                if (data) this._count(header, data.byteLength);
            }
        } catch (err) {
            this._lost(err?.message || String(err));
        } finally {
            this._pumping = false;
        }
    }
    // a large write in messages of at most CHUNK bytes: a buffer by offset; a texture (parts: per mip, rows padded in the
    // staging memory) by layers and bands of rows – tight rows in each message
    async _sendLarge(header, bytes, parts = null) {
        if (!parts) {
            for (let o = 0; o < bytes.byteLength; o += CHUNK) {
                await this._room();
                this._ws.send(this._frame({ ...header, offset: header.offset + o }, bytes.subarray(o, Math.min(o + CHUNK, bytes.byteLength))));
            }
            this._count(header, bytes.byteLength);
            return;
        }
        for (const p of parts) {
            const rows = Math.max(1, Math.min(p.h, Math.floor(CHUNK / p.row)));
            for (let z = 0; z < p.d; z++) for (let y = 0; y < p.h; y += rows) {
                const n = Math.min(rows, p.h - y);
                const out = new Uint8Array(p.row * n);
                for (let i = 0; i < n; i++) out.set(p.src.subarray(((z * p.h) + y + i) * p.bpr, ((z * p.h) + y + i) * p.bpr + p.row), i * p.row);
                await this._room();
                this._ws.send(this._frame({ ...header, mip: p.mip, origin: [0, y, z], size: [p.w, n, 1] }, out));
                this._count(header, out.byteLength);
            }
        }
    }
    _count(header, bytes) {
        this.stats.uploaded += bytes;
        const k = `${header.op} ${header.key}${header.snapshot ? ' (copy)' : ''}`;
        const e = (this.stats.byKey[k] ||= { n: 0, bytes: 0 });
        e.n++;
        e.bytes += bytes;
    }
    // before a message: the socket's buffer not too full, and – every 8 ms of sending – the page's other work gets its turn
    // (a scene of hundreds of MB sent without a pause froze the page for seconds)
    async _room() {
        if (performance.now() - (this._slice || 0) > 8) {
            await new Promise(resolve => setTimeout(resolve, 0));
            this._slice = performance.now();
        }
        while (this._ws.bufferedAmount > 16 << 20) await new Promise(resolve => setTimeout(resolve, 2));
    }

    // --- hooks ---
    _m(o) { let m = this._meta.get(o); if (!m) { m = { id: this._id++ }; this._meta.set(o, m); } return m; }

    _install() {
        const self = this, O = this._orig = {};
        const wrap = (proto, name, fn) => {
            const orig = proto[name];
            if (!orig) return;
            O[name] = orig;
            proto[name] = function (...a) { return fn.call(this, orig, ...a); };
        };
        wrap(GPUDevice.prototype, 'createBuffer', function (orig, d) {
            const dd = { ...d };
            if (!(d.usage & (GPUBufferUsage.MAP_READ | GPUBufferUsage.MAP_WRITE))) dd.usage |= GPUBufferUsage.COPY_SRC;
            const b = orig.call(this, dd);
            Object.assign(self._m(b), { kind: 'buffer', device: this });
            return b;
        });
        wrap(GPUDevice.prototype, 'createTexture', function (orig, d) {
            const dd = { ...d };
            if ((d.sampleCount || 1) === 1 && BPP[d.format]) dd.usage |= GPUTextureUsage.COPY_SRC;
            const t = orig.call(this, dd);
            Object.assign(self._m(t), { kind: 'texture', device: this });
            return t;
        });
        wrap(GPUTexture.prototype, 'createView', function (orig, d) {
            const v = orig.call(this, d);
            Object.assign(self._m(v), { kind: 'view', texture: this, desc: d ? { ...d } : {} });
            return v;
        });
        wrap(GPUDevice.prototype, 'createSampler', function (orig, d) {
            const s = orig.call(this, d);
            Object.assign(self._m(s), { kind: 'sampler', desc: d ? { ...d } : {} });
            return s;
        });
        wrap(GPUDevice.prototype, 'createBindGroupLayout', function (orig, d) {
            const l = orig.call(this, d);
            const writable = new Set();
            for (const e of d.entries || []) if (e.buffer?.type === 'storage' || (e.storageTexture && e.storageTexture.access !== 'read-only')) writable.add(e.binding);
            Object.assign(self._m(l), { kind: 'layout', writable });
            return l;
        });
        wrap(GPUDevice.prototype, 'createBindGroup', function (orig, d) {
            const g = orig.call(this, d);
            const writable = self._meta.get(d.layout)?.writable ?? null;   // null: unknown → all writable
            Object.assign(self._m(g), { kind: 'bindGroup', entries: d.entries.map(e => ({ binding: e.binding, resource: e.resource, writable: !writable || writable.has(e.binding) })) });
            return g;
        });
        wrap(GPUDevice.prototype, 'createShaderModule', function (orig, d) {
            const m = orig.call(this, d);
            self._m(m).code = d.code;
            // the path tracer's megakernel: compiled there at once, while the browser compiles its own (from the program's
            // cache on disk in a moment) – not only at its first dispatch
            if (self.usable && typeof d.code === 'string' && isMega(d.code)) self._kernel({ code: d.code, mega: true });
            return m;
        });
        // (three.js reuses and resets the descriptor right after the call – read it first)
        const code = d => self._meta.get(d?.compute?.module)?.code;
        wrap(GPUDevice.prototype, 'createComputePipeline', function (orig, d) { const c = code(d); const p = orig.call(this, d); self._pipeline(p, c); return p; });
        wrap(GPUDevice.prototype, 'createComputePipelineAsync', function (orig, d) {
            const c = code(d), layout = d?.layout;
            const real = orig.call(this, d).then(p => { self._pipeline(p, c); return p; });
            // the megakernel: the library waits for this before it traces at all – the program's compile (from its cache
            // ~0.3 s) is ready long before the browser's own (~20 s in a window of the program): a stand-in then
            if (!c || !isMega(c)) return real;
            self._skippedOn = null;   // (another kernel now – the path tracer tries again: waitsHere)
            const k = self._kernels.get(c);
            return k && self.usable && layout instanceof GPUPipelineLayout ? self._early(this, real, k, c, layout) : real;
        });
        wrap(GPUBuffer.prototype, 'destroy', function (orig) { self._release(this); return orig.call(this); });
        wrap(GPUTexture.prototype, 'destroy', function (orig) { self._release(this); return orig.call(this); });
        // encoders: their commands recorded, handled at the submit (queue order)
        const ops = enc => (self._m(enc).ops ||= []);
        wrap(GPUCommandEncoder.prototype, 'beginComputePass', function (orig, d) { const p = orig.call(this, d); Object.assign(self._m(p), { encoder: this, groups: [] }); return p; });
        wrap(GPUCommandEncoder.prototype, 'beginRenderPass', function (orig, d) {
            if (self.state === 'ready') for (const a of [...(d.colorAttachments || []), d.depthStencilAttachment]) {
                const t = a && self._meta.get(a.view)?.texture;
                if (t) ops(this).push({ op: 'written', obj: t, why: 'render pass' });
            }
            return orig.call(this, d);
        });
        wrap(GPUCommandEncoder.prototype, 'copyBufferToBuffer', function (orig, src, so, dst, dO, size) {
            if (self.state === 'ready') {
                // (newer form: copyBufferToBuffer(src, dst[, size]))
                if (so instanceof GPUBuffer) ops(this).push({ op: 'copyBuffer', src, srcOffset: 0, dst: so, dstOffset: 0, size: dst ?? Math.min(src.size, so.size) });
                else ops(this).push({ op: 'copyBuffer', src, srcOffset: so, dst, dstOffset: dO, size: size ?? src.size - so });
            }
            return orig.call(this, src, so, dst, dO, size);
        });
        wrap(GPUCommandEncoder.prototype, 'copyTextureToTexture', function (orig, src, dst, size) {
            if (self.state === 'ready') ops(this).push({ op: 'copyTexture', src: { ...src }, dst: { ...dst }, size: self._extent(size) });
            return orig.call(this, src, dst, size);
        });
        wrap(GPUCommandEncoder.prototype, 'copyTextureToBuffer', function (orig, src, dst, size) {
            if (self.state === 'ready') ops(this).push({ op: 'readTexture', src: { ...src }, dst: { ...dst }, size: self._extent(size) });
            return orig.call(this, src, dst, size);
        });
        wrap(GPUBuffer.prototype, 'mapAsync', function (orig, mode, offset = 0, size) {
            const m = self._meta.get(this), patches = m?.patches;
            if (!patches?.length || self.state !== 'ready') return orig.call(this, mode, offset, size);
            m.patches = null;
            const patch = self._patch(this, patches, offset);
            return orig.call(this, mode, offset, size).then(async () => {
                const mapped = m.mapped = O.getMappedRange.call(this, offset);
                try { await (await patch)(mapped); } catch (err) { console.warn('[Accelerator] read-back', err); }
            });
        });
        wrap(GPUBuffer.prototype, 'getMappedRange', function (orig, ...a) {
            const m = self._meta.get(this);
            return m?.mapped ?? orig.call(this, ...a);
        });
        wrap(GPUBuffer.prototype, 'unmap', function (orig) {
            const m = self._meta.get(this);
            if (m) m.mapped = null;
            return orig.call(this);
        });
        wrap(GPUCommandEncoder.prototype, 'copyBufferToTexture', function (orig, src, dst, size) {
            if (self.state === 'ready') ops(this).push({ op: 'written', obj: dst.texture, why: 'copyBufferToTexture' });
            return orig.call(this, src, dst, size);
        });
        wrap(GPUCommandEncoder.prototype, 'clearBuffer', function (orig, buffer, ...r) {
            if (self.state === 'ready') ops(this).push({ op: 'written', obj: buffer, why: 'clearBuffer' });
            return orig.call(this, buffer, ...r);
        });
        wrap(GPUCommandEncoder.prototype, 'finish', function (orig, d) {
            const cb = orig.call(this, d);
            const m = self._meta.get(this);
            if (m?.ops) self._m(cb).ops = m.ops;
            return cb;
        });
        // (a stand-in: the browser's real pipeline once it is there – the same layout, the bind groups fit)
        wrap(GPUComputePassEncoder.prototype, 'setPipeline', function (orig, p) { self._m(this).pipeline = p; return orig.call(this, self._meta.get(p)?.real ?? p); });
        wrap(GPUComputePassEncoder.prototype, 'setBindGroup', function (orig, i, g, ...r) { self._m(this).groups[i] = g; return orig.call(this, i, g, ...r); });
        wrap(GPUComputePassEncoder.prototype, 'dispatchWorkgroups', function (orig, x, y = 1, z = 1) {
            const pass = self._meta.get(this), pm = self._meta.get(pass?.pipeline);
            // a stand-in without the browser's pipeline yet: only the program can trace it
            const standIn = !!pm?.standIn && !pm.real;
            if (self.state !== 'ready') return standIn ? self._skip(pm) : orig.call(this, x, y, z);
            const op = { op: 'dispatch', pipeline: pass?.pipeline, groups: [...(pass?.groups || [])], dims: [x, y, z], forwarded: false, scope: self.scope };
            if (pm?.mega) {
                pm.lastGroups = op.groups;
                const k = self._kernels.get(pm.code);
                if (self.scope && self.usable && !self._handover && k?.state === 'ready') op.forwarded = true;
                // compiled there: the scene goes over once the path tracer traces again (not for a picture already done) –
                // unless the browser finishes this picture sooner than the transfer takes (worthIt): then after it
                // (a stand-in: the browser cannot trace this picture itself – the scene goes over at once)
                else if (self.scope && self.usable && !self._handover && k?.state === 'compiled') {
                    const verdict = self.worthIt && !standIn ? self.worthIt(self._pendingBytes(pm)) : true;
                    if (verdict === true) { self._deferred = null; self._handOver(pm, k); }
                    else if (verdict === false) self._deferred = { pm, k };
                }
                else if (self.usable) self._kernel(pm);
                if (standIn && !op.forwarded) return self._skip(pm);
                self._skippedOn = null;
            }
            ops(pass.encoder).push(op);
            if (op.forwarded) { self._roundForwarded++; return undefined; }
            return orig.call(this, x, y, z);
        });
        wrap(GPUComputePassEncoder.prototype, 'dispatchWorkgroupsIndirect', function (orig, ...a) {
            const pass = self._meta.get(this), pm = self._meta.get(pass?.pipeline);
            if (pm?.standIn && !pm.real) return self._skip(pm);
            if (self.state === 'ready') {
                ops(pass.encoder).push({ op: 'dispatch', pipeline: pass.pipeline, groups: [...pass.groups], indirect: true });
            }
            return orig.call(this, ...a);
        });
        wrap(GPUQueue.prototype, 'writeBuffer', function (orig, buffer, offset, data, dataOffset = 0, size) {
            const r = orig.call(this, buffer, offset, data, dataOffset, size);
            const key = self._key(buffer);
            if (self.state === 'ready' && !self._own && self._mirrors.has(key)) {
                const unit = ArrayBuffer.isView(data) ? data.BYTES_PER_ELEMENT : 1;
                const base = ArrayBuffer.isView(data) ? data.byteOffset : 0;
                const all = ArrayBuffer.isView(data) ? data.byteLength : data.byteLength;
                const start = dataOffset * unit, bytes = size != null ? size * unit : all - start;
                const src = new Uint8Array(ArrayBuffer.isView(data) ? data.buffer : data, base + start, bytes);
                self._send({ op: 'writeBuffer', key, offset }, src.slice());
                if (offset === 0 && bytes >= buffer.size) Object.assign(self._mirrors.get(key), { exe: false, dirty: false });   // whole: the same in both
            }
            return r;
        });
        wrap(GPUQueue.prototype, 'writeTexture', function (orig, dst, data, layout, size) {
            const r = orig.call(this, dst, data, layout, size);
            const key = self._key(dst.texture);
            if (self.state === 'ready' && !self._own && self._mirrors.has(key)) {
                const [w, h, d] = self._extent(size), bpp = BPP[dst.texture.format];
                const src = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
                const row = w * bpp, bpr = layout.bytesPerRow ?? row, rpi = layout.rowsPerImage ?? h, base = layout.offset ?? 0;
                const out = new Uint8Array(row * h * d);
                for (let z = 0; z < d; z++) for (let y = 0; y < h; y++)
                    out.set(src.subarray(base + (z * rpi + y) * bpr, base + (z * rpi + y) * bpr + row), (z * h + y) * row);
                const o = dst.origin ?? {};
                const origin = Array.isArray(o) ? [o[0] || 0, o[1] || 0, o[2] || 0] : [o.x || 0, o.y || 0, o.z || 0];
                self._send({ op: 'writeTexture', key, mip: dst.mipLevel || 0, origin, size: [w, h, d] }, out);
                const t = dst.texture;   // whole (one mip, one layer): the same in both (an injected picture)
                if (!origin[0] && !origin[1] && !origin[2] && w === t.width && h === t.height && d === t.depthOrArrayLayers && t.mipLevelCount === 1)
                    Object.assign(self._mirrors.get(key), { exe: false, dirty: false });
            }
            return r;
        });
        wrap(GPUQueue.prototype, 'copyExternalImageToTexture', function (orig, src, dst, size) {
            const key = self._key(dst.texture);
            if (self._mirrors.has(key)) self._mirrors.get(key).dirty = true;
            return orig.call(this, src, dst, size);
        });
        wrap(GPUQueue.prototype, 'submit', function (orig, cbs) {
            if (self.state !== 'ready') return orig.call(this, cbs);
            const pre = { encoder: null, queue: this };
            const items = [];
            for (const cb of cbs) for (const op of self._meta.get(cb)?.ops || []) items.push(op);
            try {
                for (const op of items) self._handle(op, pre);
            } catch (err) {
                console.warn('[Accelerator]', err);
                self._lost(err?.message || String(err));
            }
            if (pre.encoder) { O.submit.call(this, [pre.encoder.finish()]); pre.maps.forEach(map => map()); }
            return orig.call(this, cbs);
        });
    }

    _extent(size) {
        if (Array.isArray(size) || size?.[Symbol.iterator]) { const s = [...size]; return [s[0], s[1] || 1, s[2] || 1]; }
        return [size.width, size.height || 1, size.depthOrArrayLayers || 1];
    }
    _key(obj) {
        const m = this._meta.get(obj);
        return m ? (m.kind === 'buffer' ? 'b' : 't') + m.id : '';
    }
    _pipeline(p, code) {
        if (!code) return;
        const w = writesOf(code);
        Object.assign(this._m(p), { kind: 'pipeline', code, mega: isMega(code), writes: w?.writes ?? null, writeOnly: w?.writeOnly ?? null });
    }
    _release(obj) {
        const m = this._meta.get(obj);
        if (m) m.destroyed = true;
        const key = this._key(obj);
        if (key && this._mirrors.delete(key)) this._send({ op: 'release', key });
    }

    // the program compiles a kernel (once per WGSL) – ready for forwarding when it answers (done: true then, false if not)
    _kernel(pm) {
        if (this._kernels.has(pm.code)) return;
        const k = { state: 'compiling', id: 'k' + this._kernels.size };
        this._kernels.set(pm.code, k);
        const t0 = performance.now();
        k.done = this._call({ op: 'kernel', id: k.id, wgsl: pm.code }).then(({ h }) => {
            if (!h.ok) {
                k.state = 'failed';
                console.warn(`[Accelerator] kernel not compiled there: ${h.error}`);
                return false;
            }
            debugLog(`[Accelerator] kernel ${k.id} ready after ${(performance.now() - t0).toFixed(0)} ms (${h.cached ? 'from the cache' : `Tint ${h.tintMs?.toFixed(0)} ms, DXC ${h.dxcMs?.toFixed(0)} ms`}, pipeline ${h.pipelineMs?.toFixed(0)} ms${h.rt ? ', hardware ray tracing' : ''})`);
            k.state = pm.mega ? 'compiled' : 'ready';
            return true;
        }, () => { k.state = 'failed'; return false; });
    }

    // The megakernel's pipeline for the library: whichever is ready first – the browser's own (real) or, once the program
    // has compiled the kernel, a stand-in: a trivial pipeline with the same layout (three.js creates explicit layouts – the
    // bind groups fit both). The library traces then; its dispatches of the stand-in go to the program (forwarded) or are
    // skipped (_skip: the path tracer waits – waitsHere – and starts the picture over). The real pipeline compiles on and
    // takes the stand-in's place once it is there (setPipeline): orbiting, the program gone, paused.
    _early(device, real, k, code, layout) {
        let settled = false;
        real.then(() => { settled = true; }, () => { settled = true; });
        const t0 = performance.now();
        return k.done.then(ok => {
            if (!ok || settled || !this.usable) return real;
            const O = this._orig;
            this._noop ??= O.createShaderModule.call(device, { code: '@compute @workgroup_size(1) fn main() {}' });
            return O.createComputePipelineAsync.call(device, { label: 'rindr-megakernel-stand-in', layout, compute: { module: this._noop, entryPoint: 'main' } }).then(standIn => {
                if (settled) return real;   // the browser's own came meanwhile
                this._pipeline(standIn, code);
                const m = Object.assign(this._meta.get(standIn), { standIn: true, real: null });
                debugLog(`[Accelerator] megakernel from the program after ${(performance.now() - t0).toFixed(0)} ms – the browser's own still compiling`);
                real.then(p => {
                    m.real = p;
                    debugLog(`[Accelerator] the browser's own megakernel pipeline ready after ${(performance.now() - t0).toFixed(0)} ms`);
                }, err => console.error('[Accelerator] the browser could not compile the megakernel:', err?.message || err));
                return standIn;
            }, () => real);
        });
    }

    // a dispatch of a stand-in nobody can run now (not forwarded, the browser's pipeline not there): left out – counted
    // (the path tracer starts its picture over: the library counted it as a sample)
    _skip(pm) {
        this.skippedHere++;
        this._skippedOn = pm;
        return undefined;
    }

    /**
     * the browser's own megakernel still compiling – its dispatches were skipped (_early) – and the program cannot take
     * them now: scope = they would be forwarded (the path tracer's samples, not orbiting); not while the scene goes over,
     * the program gone, paused. The path tracer waits meanwhile (raster view) instead of counting skipped samples
     */
    waitsHere(scope) {
        const pm = this._skippedOn;
        if (!pm || pm.real) return false;
        const state = this._kernels.get(pm.code)?.state;
        return !(scope && this.usable && !this._handover && (state === 'ready' || state === 'compiled'));
    }

    // the megakernel compiled there and the path tracer traces: its resources copied over one at a time (memory: no
    // second copy of the whole scene on the GPU) while the browser goes on tracing, then its dispatches go there
    async _handOver(pm, k) {
        const handover = this._handover = { pm };
        try {
            const t0 = performance.now(), up0 = this.stats.uploaded;
            const objs = new Set();
            // (the groups of the browser's last dispatch – some of their resources may be destroyed since: skipped, the next
            // dispatch there brings what it uses)
            for (const g of pm.lastGroups) for (const e of (g && this._meta.get(g)?.entries) || []) {
                const o = this._resourceOf(e.resource);
                if (o && !this._meta.get(o)?.destroyed) objs.add(o);
            }
            // in batches of up to HANDOVER_BATCH bytes: one submit and one wait each (one at a time waited each time for the
            // browser's queue – full of its own samples meanwhile: 45 MB/s), the staging memory stays bounded
            const todo = [...objs];
            while (todo.length) {
                const pre = { encoder: null };
                const reads = [];
                let bytes = 0;
                while (todo.length && (bytes === 0 || bytes + this._bytesOf(todo[0]) <= HANDOVER_BATCH)) {
                    const o = todo.shift();
                    if (this._meta.get(o)?.destroyed) continue;   // destroyed while the ones before went over
                    const key = this._key(o);
                    if (this._mirrors.has(key) && !this._mirrors.get(key).dirty) continue;
                    bytes += this._bytesOf(o);
                    reads.push(this._snapshot(o, pre).done);
                }
                if (pre.encoder) { this._orig.submit.call(pre.device.queue, [pre.encoder.finish()]); pre.maps.forEach(map => map()); }
                await Promise.all(reads);
                if (this.state !== 'ready') return;
            }
            await this._call({ op: 'sync' });
            const ms = performance.now() - t0, sent = this.stats.uploaded - up0;
            if (sent > 32 << 20) this.bytesPerMs = (this.bytesPerMs + sent / ms) / 2;
            debugLog(`[Accelerator] scene over in ${ms.toFixed(0)} ms (${(sent / 1e6).toFixed(0)} MB, ${(sent / ms / 1e3).toFixed(0)} MB/s)`);
            if (this._handover === handover) k.state = 'ready';
        } catch (err) {
            this._lost(err?.message || String(err));
        } finally {
            if (this._handover === handover) this._handover = null;
        }
    }

    /** the deferred scene transfer now (the browser's picture is done – the next one runs there from the start) */
    prefetch() {
        const d = this._deferred;
        if (!d || this._handover || !this.usable) return;
        this._deferred = null;
        if (d.k.state === 'compiled') this._handOver(d.pm, d.k);
    }

    // what the scene transfer of a megakernel still has to send (not there or newer here)
    _pendingBytes(pm) {
        let n = 0;
        const seen = new Set();
        for (const g of pm.lastGroups || []) for (const e of (g && this._meta.get(g)?.entries) || []) {
            const o = this._resourceOf(e.resource);
            if (!o || seen.has(o)) continue;
            seen.add(o);
            const m = this._mirrors.get(this._key(o));
            if (!m || m.dirty) n += this._bytesOf(o);
        }
        return n;
    }

    // Copies held by the local accelerator alongside the WebGPU resources on this computer.
    get mirrorBytes() {
        let bytes = 0;
        for (const { obj } of this._mirrors.values()) bytes += this._bytesOf(obj);
        return bytes;
    }

    _bytesOf(o) {
        if (o instanceof GPUBuffer) return o.size;
        let n = 0;
        for (let mip = 0; mip < o.mipLevelCount; mip++)
            n += Math.max(1, o.width >> mip) * Math.max(1, o.height >> mip) * (o.dimension === '3d' ? Math.max(1, o.depthOrArrayLayers >> mip) : o.depthOrArrayLayers) * (BPP[o.format] || 4);
        return n;
    }

    _resourceOf(r) {
        if (!r || r instanceof GPUSampler) return null;
        if (r instanceof GPUTextureView) return this._meta.get(r)?.texture ?? null;
        if (r instanceof GPUTexture || r instanceof GPUBuffer) return r;
        return r.buffer ?? null;
    }

    // the browser's content of a resource → the program (created there the first time). The copy is taken now in queue
    // order (pre: a command encoder submitted before the command buffers being submitted; null: at once)
    _snapshot(obj, pre) {
        const key = this._key(obj), device = this._meta.get(obj).device, O = this._orig;
        const isBuffer = obj instanceof GPUBuffer;
        let mirror = this._mirrors.get(key);
        if (!mirror) {
            if (isBuffer) this._send({ op: 'buffer', key, size: obj.size });
            else {
                if (!BPP[obj.format] || obj.sampleCount > 1) throw new Error(`texture format ${obj.format} not mirrored`);
                this._send({ op: 'texture', key, format: obj.format, size: [obj.width, obj.height, obj.depthOrArrayLayers], mips: obj.mipLevelCount, dimension: obj.dimension });
            }
            mirror = { obj, dirty: false, exe: false };
            this._mirrors.set(key, mirror);
        }
        mirror.dirty = false;
        if (pre) { pre.device ??= device; pre.maps ??= []; }
        const enc = pre ? (pre.encoder ||= device.createCommandEncoder()) : device.createCommandEncoder();
        // the staging buffers mapped right after the copy's submit (map) – mapped only when the sender got to them, each
        // waited again for everything the browser submitted meanwhile (its samples)
        const staging = [];
        let mapping = null;
        const map = () => (mapping ??= Promise.all(staging.map(st => st.mapAsync(GPUMapMode.READ))));
        let payload;
        if (isBuffer) {
            const size = Math.ceil(obj.size / 4) * 4;
            const st = O.createBuffer.call(device, { size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
            staging.push(st);
            O.copyBufferToBuffer.call(enc, obj, 0, st, 0, size);
            payload = async () => {
                await map();
                return { bytes: new Uint8Array(st.getMappedRange(), 0, obj.size), release: () => st.destroy() };
            };
        } else {
            const bpp = BPP[obj.format], parts = [];
            for (let mip = 0; mip < obj.mipLevelCount; mip++) {
                const w = Math.max(1, obj.width >> mip), h = Math.max(1, obj.height >> mip);
                const d = obj.dimension === '3d' ? Math.max(1, obj.depthOrArrayLayers >> mip) : obj.depthOrArrayLayers;
                const row = w * bpp, bpr = Math.ceil(row / 256) * 256;
                const st = O.createBuffer.call(device, { size: bpr * h * d, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
                O.copyTextureToBuffer.call(enc, { texture: obj, mipLevel: mip }, { buffer: st, bytesPerRow: bpr, rowsPerImage: h }, [w, h, d]);
                parts.push({ st, mip, w, h, d, row, bpr });
                staging.push(st);
            }
            payload = async () => {
                await map();
                for (const p of parts) p.src = new Uint8Array(p.st.getMappedRange());
                return { parts, release: () => parts.forEach(p => p.st.destroy()) };
            };
        }
        let resolveDone;
        const done = new Promise(resolve => { resolveDone = resolve; });
        // done = sent and its staging memory released (the next batch of the scene transfer maps only then)
        const send = async () => {
            let d;
            try { d = await payload(); } catch (err) { resolveDone(); throw err; }
            const release = d.release;
            d.release = () => { release(); resolveDone(); };
            return d;
        };
        if (!pre) { O.submit.call(device.queue, [enc.finish()]); map(); } else pre.maps.push(map);
        this._send(isBuffer ? { op: 'writeBuffer', key, offset: 0, snapshot: 1 } : { op: 'writeTexture', key, snapshot: 1 }, send);
        return { done };
    }

    // mirrored and up to date there before an op of the program uses it
    _ensure(obj, pre) {
        if (this._meta.get(obj)?.destroyed) return;
        const m = this._mirrors.get(this._key(obj));
        if (!m || m.dirty) this._snapshot(obj, pre);
    }

    _bindings(groups, writes = null, writeOnly = null) {
        const out = [];
        groups.forEach((g, group) => {
            for (const e of (g && this._meta.get(g)?.entries) || []) {
                const r = e.resource, b = { group, binding: e.binding };
                if (r instanceof GPUSampler) Object.assign(b, { type: 'sampler', sampler: this._meta.get(r)?.desc ?? {} });
                else if (r instanceof GPUTextureView) { const vm = this._meta.get(r); Object.assign(b, { type: 'texture', key: this._key(vm.texture), view: vm.desc, obj: vm.texture }); }
                else if (r instanceof GPUTexture) Object.assign(b, { type: 'texture', key: this._key(r), view: {}, obj: r });
                else if (r instanceof GPUBuffer) Object.assign(b, { type: 'buffer', key: this._key(r), obj: r });
                else if (r?.buffer) Object.assign(b, { type: 'buffer', key: this._key(r.buffer), offset: r.offset || 0, size: r.size || 0, obj: r.buffer });
                b.writable = writes ? writes.has(`${group}:${e.binding}`) : e.writable;
                b.reads = !writeOnly?.has(`${group}:${e.binding}`);
                out.push(b);
            }
        });
        return out;
    }

    // exeOut: what it writes is newer there afterwards (it read such data, or it is the megakernel) – else the same in both
    // (it ran here too, from the same inputs)
    _dispatch(op, pm, bindings, pre, exeOut) {
        for (const b of bindings) if (b.obj) this._ensure(b.obj, pre);
        // the binding list once per distinct list (a set there), afterwards its number
        const list = JSON.stringify(bindings.map(({ obj, writable, reads, ...b }) => b));
        let set = this._sets.get(list);
        const header = { op: 'dispatch', kernel: this._kernels.get(pm.code).id, dims: op.dims };
        if (set === undefined) {
            this._sets.set(list, set = this._sets.size + 1);
            this._send({ ...header, set, bindings: JSON.parse(list) });
        } else this._send({ ...header, set });
        for (const b of bindings) {
            const m = b.writable && b.obj && this._mirrors.get(this._key(b.obj));
            if (m) { m.exe = exeOut; m.dirty = false; }
        }
    }

    // one recorded command at the submit, in queue order. A mirror is clean (the same in both), dirty (newer here: copied
    // over before the program uses it) or exe (newer there: the program's samples – never copied over from here)
    _handle(op, pre) {
        const dirty = (obj, why) => {
            const m = this._mirrors.get(this._key(obj));
            if (!m) return;
            m.dirty = true;
            m.exe = false;
            const k = `${this._key(obj)} ${why}`;
            this.stats.dirty[k] = (this.stats.dirty[k] || 0) + 1;
        };
        const mirrorOf = obj => obj && this._mirrors.get(this._key(obj));
        if (op.op === 'written') { dirty(op.obj, op.why || 'written'); return; }
        if (op.op === 'copyBuffer' || op.op === 'copyTexture' || op.op === 'readTexture') {
            const src = op.op === 'copyBuffer' ? op.src : op.src.texture;
            const dst = op.op === 'copyBuffer' ? op.dst : op.dst.texture ?? op.dst.buffer;
            const sm = mirrorOf(src), dm = mirrorOf(dst);
            if (!dm) {
                // the browser reads the program's newer data: into a buffer it maps – filled from there when mapped
                // (mapAsync); else it gets the older data of this side
                if (sm?.exe) {
                    const target = op.op === 'copyTexture' ? null : dst;
                    if (target && (target.usage & GPUBufferUsage.MAP_READ)) (this._m(target).patches ||= []).push(op);
                    else this._warnOnce('stale', '[Accelerator] the browser reads data the accelerator has newer (copy into a texture or an unmapped buffer)');
                }
                return;
            }
            if (op.op === 'readTexture') return;
            // the source newer here (or not there at all): the copy happens here, the target goes over when the program needs it
            if (!sm || sm.dirty) { dirty(dst, 'copy from the browser'); return; }
            if (this._meta.get(dst)?.destroyed) return;
            if (op.op === 'copyBuffer') this._send({ op: 'copyBuffer', src: this._key(src), srcOffset: op.srcOffset, dst: this._key(dst), dstOffset: op.dstOffset, size: op.size });
            else this._send({ op: 'copyTexture', src: this._key(src), srcMip: op.src.mipLevel || 0, srcOrigin: origin3(op.src.origin), dst: this._key(dst), dstMip: op.dst.mipLevel || 0, dstOrigin: origin3(op.dst.origin), size: op.size });
            dm.exe = dm.exe || sm.exe;
            return;
        }
        if (op.op !== 'dispatch') return;
        const pm = this._meta.get(op.pipeline);
        const bindings = this._bindings(op.groups, pm?.writes, pm?.writeOnly);
        if (op.forwarded) { this._dispatch(op, pm, bindings, pre, true); this.stats.dispatches++; return; }
        const readsExe = bindings.some(b => b.reads && mirrorOf(b.obj)?.exe);
        const writesExe = bindings.some(b => b.writable && mirrorOf(b.obj)?.exe);
        const tally = why => { const k = `${pm?.mega ? 'mega' : pm?.code?.length} ${why}${op.scope ? ' (scope)' : ''}`; this.stats.kernels[k] = (this.stats.kernels[k] || 0) + 1; };
        tally(readsExe ? (writesExe ? 'reads+writes exe' : 'reads exe') : writesExe ? 'writes exe' : 'plain');
        if (pm?.mega) {
            // the browser traces itself (orbiting, paused): it continues from its own picture – after a restart the same as
            // there (zeros in both); what it writes is newer here
            if (readsExe) debugLog('[Accelerator] the browser continues a picture the accelerator has newer');
            for (const b of bindings) {
                const m = mirrorOf(b.obj);
                if (!m) continue;
                if (b.writable) dirty(b.obj, 'megakernel here');
                else m.exe = false;
            }
            return;
        }
        // data newer there in it: the kernel runs there too (compiled first – in queue order) – inside the path tracer's
        // sample step (scope: the adaptive sampler's error map and marks; what it writes is newer there then), or when it
        // only writes over such data (a restart's zero-out: the same in both afterwards). Other readers (the image
        // chain: filters, fade, denoiser) stay here with the picture brought back last (pull)
        if (readsExe && !op.scope) {
            if (bindings.some(b => b.writable && mirrorOf(b.obj))) this._warnOnce('outside', '[Accelerator] a kernel outside the samples writes data of the accelerator from older data');
            return;
        }
        if (pm && (readsExe || writesExe)) {
            if (op.indirect) {
                this._warnOnce('indirect', '[Accelerator] an indirect dispatch on data the accelerator has newer');
                for (const b of bindings) if (b.writable && b.obj) dirty(b.obj, 'indirect');
                return;
            }
            this._kernel(pm);
            this._dispatch(op, pm, bindings, pre, readsExe);
            return;
        }
        const written = bindings.filter(b => b.writable && b.obj && mirrorOf(b.obj));
        if (!written.length) return;
        // another kernel writing what the program has (same inputs in both): run there too when it is compiled there and
        // needs nothing large the program has not got; else copied again before the next use there
        const small = b => !b.obj || mirrorOf(b.obj) || (b.type === 'buffer' && b.obj.size <= SMALL_BUFFER);
        if (pm && !op.indirect && bindings.every(small)) {
            const state = this._kernels.get(pm.code)?.state;
            if (state === 'ready') { this._dispatch(op, pm, bindings, pre, false); return; }
            if (!state) this._kernel(pm);
        }
        for (const b of written) dirty(b.obj, `${pm?.mega ? 'megakernel' : 'kernel'} ${pm?.code?.length} ${this._kernels.get(pm?.code)?.state ?? '-'}${op.indirect ? ' indirect' : ''}`);
    }

    _warnOnce(key, text) {
        if ((this._warned ||= new Set()).has(key)) return;
        this._warned.add(key);
        console.warn(text);
    }

    // a mapped buffer the browser copied the program's newer data into: that data from there
    async _patch(buffer, patches, mapOffset) {
        const reads = patches.map(op => (op.op === 'copyBuffer'
            ? this._call({ op: 'readBuffer', key: this._key(op.src), offset: op.srcOffset, size: op.size })
            : this._call({ op: 'readTexture', key: this._key(op.src.texture), mip: op.src.mipLevel || 0, origin: origin3(op.src.origin), size: op.size })));
        return async mapped => {
            const u8 = new Uint8Array(mapped);
            const data = await Promise.all(reads);
            patches.forEach((op, i) => {
                const bytes = data[i].payload;
                if (op.op === 'copyBuffer') { u8.set(bytes, op.dstOffset - mapOffset); return; }
                const [w, h, d] = op.size, row = w * BPP[op.src.texture.format];
                const bpr = op.dst.bytesPerRow ?? row, rpi = op.dst.rowsPerImage ?? h, base = (op.dst.offset ?? 0) - mapOffset;
                for (let z = 0; z < d; z++) for (let y = 0; y < h; y++)
                    u8.set(bytes.subarray((z * h + y) * row, (z * h + y + 1) * row), base + (z * rpi + y) * bpr);
            });
        };
    }

    /**
     * End of a round of dispatches (one frame of the path tracer). Resolves when the program finished them (its GPU time
     * per dispatch: ms); pull = textures to bring back into the browser (the picture) – every PULL_MS, or now (final).
     */
    async endRound({ pull = [], final = false, soon = false, wanted = null } = {}) {
        if (!this._roundForwarded) return null;
        const n = this._roundForwarded;
        this._roundForwarded = 0;
        // a picture to bring back: no further round meanwhile (the next one would swap the targets – the read must see
        // this round's); else one more round may be on its way (the program does not idle for the browser's frame)
        // (soon: the first picture after a restart – the browser shows its output empty until then)
        const pulling = pull.length > 0 && (final || soon || performance.now() - this._lastPull > this._pullEvery);
        if (pulling) this._pulling = true;
        this._inFlight++;
        try {
            const t0 = performance.now();
            const { h } = await this._call({ op: 'sync' });
            this.stats.syncMs += performance.now() - t0;
            this.stats.rounds++;
            this.stats.gpuMs += h.gpuMs;
            let pulled = false;
            if (pulling && (!wanted || wanted())) {
                const t1 = performance.now();
                for (const t of pull) pulled = (await this.pull(t, { approx: !final, wanted })) || pulled;
                const ms = performance.now() - t1;
                this.stats.pulls++;
                this.stats.pullMs += ms;
                if (!final) this._pullEvery = Math.max(PULL_MS, ms / PULL_SHARE);
                // the last sample: everything newer there comes back (the denoiser and the rest of the chain read it here)
                if (final) await this._pullAll();
                this._lastPull = performance.now();
            }
            return { ms: h.dispatches ? h.gpuMs / h.dispatches : 0, dispatches: n, pulled };
        } finally {
            this._inFlight--;
            if (pulling) this._pulling = false;
        }
    }

    async _pullAll() {
        for (const m of [...this._mirrors.values()]) if (m.exe && !this._meta.get(m.obj)?.destroyed) await this.pull(m.obj);
    }

    /**
     * Everything newer there → into the browser, once the picture's samples are complete: the path tracer learns that from
     * the sample counts, frames after the last round – no further endRound() would bring it. Busy until it is here.
     */
    async bringBack() {
        this._pulling = true;
        try { await this._pullAll(); } finally { this._pulling = false; }
    }

    /**
     * the program's content of a mirrored texture (mip 0, x/y/w/h, the first `layers` layers one after the other) –
     * tight rows; half: float data as float16
     */
    async readTexture(texture, w = texture.width, h = texture.height, half = false, layers = 1) {
        const { payload } = await this._call({ op: 'readTexture', key: this._key(texture), mip: 0, origin: [0, 0, 0], size: [w, h, layers], half });
        this.stats.pulled += payload.byteLength;
        return payload;
    }

    /**
     * a mirrored texture or buffer as the program has it → into the browser's (not sent back); the same in both then.
     * approx: an intermediate picture to look at – a float texture comes as float16 (half the bytes), it stays newer there;
     * wanted(): still to be shown when it arrives (not after the browser started orbiting or the picture restarted) –
     * true: written into the browser's texture
     */
    async pull(obj, { approx = false, wanted = null } = {}) {
        const m = this._mirrors.get(this._key(obj));
        const gone = () => !!this._meta.get(obj)?.destroyed;
        if (!m || gone()) return false;
        const isBuffer = obj instanceof GPUBuffer;
        // (mipmapped and 3D textures: the program keeps those – nothing here reads such; layers: the path tracer's output
        // – a float layer per channel)
        if (!isBuffer && (obj.mipLevelCount > 1 || obj.dimension === '3d')) return false;
        const layers = isBuffer ? 1 : obj.depthOrArrayLayers;
        const half = approx && !isBuffer && /32float$/.test(obj.format) && typeof Float16Array !== 'undefined';
        let bytes;
        try {
            bytes = isBuffer ? (await this._call({ op: 'readBuffer', key: this._key(obj), offset: 0, size: obj.size })).payload
                : await this.readTexture(obj, obj.width, obj.height, half, layers);
        } catch (err) {
            if (gone()) return false;   // released there meanwhile
            throw err;
        }
        // destroyed while the picture came (the path tracer resized its targets: window, orbiting) – nothing to show it in;
        // or no longer wanted (orbiting here meanwhile: an old picture would flash up between its frames)
        if (gone() || (wanted && !wanted())) return false;
        if (half) bytes = new Float32Array(new Float16Array(bytes.slice().buffer));
        const queue = this._meta.get(obj).device.queue;
        this._own = true;
        try {
            if (isBuffer) queue.writeBuffer(obj, 0, bytes);
            else queue.writeTexture({ texture: obj }, bytes, { bytesPerRow: obj.width * BPP[obj.format], rowsPerImage: obj.height }, [obj.width, obj.height, layers]);
        } finally {
            this._own = false;
        }
        if (!half) m.exe = false;
        return true;
    }
}
