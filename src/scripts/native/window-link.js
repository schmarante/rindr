// A channel of a window of RINDR-Render.exe (clients/windows/native/webview.cpp): two rings in shared memory (up: page →
// program, down: program → page; 64 bytes head – the reader's position as a double, bytes in all), a message's place
// announced over the WebView's message channel ({o, n, w, c}: offset, length, the writer's position after it, the
// channel's name – none: the accelerator's). Like a WebSocket: send(bytes), bufferedAmount (waiting for room in the
// ring), onmessage({ data }), close(). Named channels: "accel" (the HQ accelerator, accelerator.js), "relay" (the render
// manager's viewers – distributed/manager-page.js).
const RING_HEAD = 64;
export class WindowLink {
    constructor(webview, name = 'accel') {
        this.wv = webview;
        this.name = name;
        this.pending = [];
        this.bufferedAmount = 0;
        this.written = 0;
        this.onmessage = null;
        this.onclose = null;
    }

    async open(timeoutMs) {
        const rings = {};
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.wv.removeEventListener('sharedbufferreceived', onBuffer); reject(new Error('no rings')); }, timeoutMs);
            const onBuffer = e => {
                const which = e.additionalData?.ring;
                if (which && (e.additionalData.name ?? 'accel') === this.name) rings[which] = e.getBuffer();
                if (rings.up && rings.down) { clearTimeout(timer); this.wv.removeEventListener('sharedbufferreceived', onBuffer); resolve(); }
            };
            this.wv.addEventListener('sharedbufferreceived', onBuffer);
            this.wv.postMessage(this.name === 'accel' ? { op: 'connect' } : { op: 'connect', name: this.name });
        });
        this.up = new Uint8Array(rings.up);
        this.upHead = new DataView(rings.up, 0, 8);
        this.down = new Uint8Array(rings.down);
        this.downHead = new DataView(rings.down, 0, 8);
        this.cap = this.up.byteLength - RING_HEAD;
        this._onMessage = e => {
            const d = e.data;
            if (!d || typeof d.o !== 'number' || (d.c ?? 'accel') !== this.name) return;
            const bytes = this.down.slice(RING_HEAD + d.o, RING_HEAD + d.o + d.n);
            this.downHead.setFloat64(0, d.w, true);   // taken: the program may write there again
            this.onmessage?.({ data: bytes.buffer });
        };
        this.wv.addEventListener('message', this._onMessage);
    }

    send(bytes) {
        if (bytes.byteLength > this.cap) throw new Error(`message of ${bytes.byteLength} bytes larger than the channel`);
        this.pending.push(bytes);
        this.bufferedAmount += bytes.byteLength;
        this._drain();
    }

    _drain() {
        while (this.pending.length) {
            const m = this.pending[0], n = m.byteLength;
            let w = this.written, pos = w % this.cap;
            if (pos + n > this.cap) { w += this.cap - pos; pos = 0; }   // (no message across the end)
            if (w + n - this.upHead.getFloat64(0, true) > this.cap) {   // the program has not taken it yet: again soon
                this._timer ??= setTimeout(() => { this._timer = null; this._drain(); }, 1);
                return;
            }
            this.up.set(m, RING_HEAD + pos);
            this.written = w + n;
            this.pending.shift();
            this.bufferedAmount -= n;
            this.wv.postMessage(this.name === 'accel' ? { o: pos, n, w: this.written } : { o: pos, n, w: this.written, c: this.name });
        }
    }

    close() {
        if (this._onMessage) this.wv.removeEventListener('message', this._onMessage);
        this.pending.length = 0;
        this.onclose?.();
    }
}
