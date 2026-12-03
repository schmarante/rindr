/* global VideoFrame, VideoEncoder, VideoDecoder, EncodedVideoChunk */
import { debugLog } from '../log.js';
// The 3D window of a remote engine as video (docs/render-split.md stage 4; measured in tests/render-server/remote:
// WebCodecs H.264 over a data channel ~80 ms input → picture, a WebRTC video track 117–175 ms – its playout buffer).
//   engine: startVideoSender(canvas, send) – the canvas's frames → H.264 chunks: send({ config }) when the size changes,
//           send({ chunk: { key, ts, data } }) per frame; frame() – the canvas was drawn (taken at the next animation
//           frame: new VideoFrame(canvas)); keyFrame() asks for a key frame of what it shows now (a new viewer).
//           Not canvas.captureStream: while it captured the engine's WebGPU canvas, no other page of the same browser got a
//           GPU adapter any more (requestAdapter never answered – a render client tab next to the engine hung at its start
//           or in its kernel compile)
//   UI:     createVideoReceiver(canvas) – receive(message) decodes and draws into a 2D canvas
// The picture's size: the UI asks for its own pixel ratio up to what the engine's hardware encoder takes
// (hardwareVideoLimit – 4K, 1440p or 1080p, sent with hello; remote/ui-client.js reportSize).

const CODEC = 'avc1.640033';   // H.264 High, level 5.1
const KEY_EVERY = 240;         // frames between key frames (a lost/late viewer catches up)

/**
 * engine side; returns { frame(), keyFrame(), stop() }
 * congested(): the way to the UI is full (frames still waiting) – the frame is dropped instead of queued (queued ones made
 * the picture lag behind more and more: a slider moved, the UI saw it seconds later); the next one sent is a key frame
 */
export function startVideoSender(canvas, send, { maxMbit = 12, congested = () => false } = {}) {
    let encoder = null, size = null, forceKey = true, frames = 0, stopped = false, retryAt = 0, queued = false, busy = false, mode = '';
    // the hardware encoder stops once or twice a few frames after the start (the engine compiling its path tracer at the
    // same time) – set up again at once; it keeps failing: warned, software from then on
    let hardwareErrors = 0, dropped = 0;
    const QUIET_ERRORS = 3;
    const t0 = performance.now();

    async function configure(width, height) {
        const w = width & ~1, h = height & ~1;
        try { encoder?.close(); } catch { /* already closed */ }
        const own = encoder = new VideoEncoder({
            output: chunk => {
                const data = new Uint8Array(chunk.byteLength);
                chunk.copyTo(data);
                send({ chunk: { key: chunk.type === 'key', ts: chunk.timestamp, data } });
            },
            // (an encoder replaced by a new size reports its end as an error: not this one's)
            // set up again (a key frame follows) – the first ones at once and quietly
            error: err => {
                if (own !== encoder) return;
                if (mode === 'prefer-hardware') hardwareErrors++;
                const text = `[Remote] encoder (${w} × ${h}, ${mode}, frame ${frames}): ${err.message}`;
                if (hardwareErrors <= QUIET_ERRORS) debugLog(text); else console.warn(text);
                size = null;
                retryAt = hardwareErrors <= QUIET_ERRORS ? 0 : performance.now() + 1000;
                frame();
            },
        });
        const bitrate = Math.round(maxMbit * 1e6 * Math.min(2.5, Math.max(0.5, w * h / (1600 * 900))));
        const base = { codec: CODEC, width: w, height: h, bitrate, framerate: 60, latencyMode: 'realtime', avc: { format: 'annexb' } };
        const hardware = await VideoEncoder.isConfigSupported({ ...base, hardwareAcceleration: 'prefer-hardware' }).catch(() => null);
        mode = hardware?.supported && hardwareErrors <= QUIET_ERRORS ? 'prefer-hardware' : 'prefer-software';
        encoder.configure({ ...base, hardwareAcceleration: mode });
        size = [width, height];
        forceKey = true;
        send({ config: { codec: CODEC, codedWidth: w, codedHeight: h } });
    }

    // the canvas's picture now (at an animation frame: the last frame drawn is on it) into the encoder
    async function grab() {
        queued = false;
        if (stopped || busy || !canvas.width || !canvas.height || performance.now() < retryAt) return;
        if (congested()) { forceKey = true; dropped++; frame(); return; }   // (tried again with the next animation frame)
        busy = true;
        let frame = null;
        try {
            frame = new VideoFrame(canvas, { timestamp: Math.round((performance.now() - t0) * 1000) });
            if (!size || size[0] !== frame.displayWidth || size[1] !== frame.displayHeight) await configure(frame.displayWidth, frame.displayHeight);
            // behind (slow channel or encoder): drop this frame, the next one a key frame
            if (encoder.state !== 'configured' || encoder.encodeQueueSize > 2) { forceKey = true; return; }
            const key = forceKey || ++frames % KEY_EVERY === 0;
            forceKey = false;
            encoder.encode(frame, { keyFrame: key });
        } catch (err) {
            console.warn('[Remote] video:', err?.message || err);
        } finally {
            frame?.close();
            busy = false;
        }
    }
    const frame = () => {
        if (queued || stopped) return;
        queued = true;
        requestAnimationFrame(() => { grab(); });
    };

    return {
        frame,
        keyFrame() { forceKey = true; frame(); },
        get dropped() { return dropped; },
        stop() { stopped = true; try { encoder?.close(); } catch { /* closed */ } },
    };
}

/**
 * the largest picture (landscape { width, height }) the hardware encoder takes – 4K, 1440p or 1080p; without one 1080p
 * (the software encoder: more would cost the engine's CPU too much)
 */
export async function hardwareVideoLimit() {
    for (const [width, height] of [[3840, 2160], [2560, 1440], [1920, 1080]]) {
        const config = { codec: CODEC, width, height, bitrate: 20e6, framerate: 60, latencyMode: 'realtime', avc: { format: 'annexb' }, hardwareAcceleration: 'prefer-hardware' };
        const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
        if (support?.supported) return { width, height };
    }
    return { width: 1920, height: 1080 };
}

/**
 * UI side: draws the decoded frames into `canvas` (2D, its size = the frames'). onBehind(): the decoder fell behind
 * (frames waiting) – the frames up to the next key frame are dropped, ask the engine for one (a large picture on a slow
 * computer: otherwise the picture lagged further and further behind)
 */
export function createVideoReceiver(canvas, { onFrame, onBehind } = {}) {
    const ctx = canvas.getContext('2d');
    let decoder = null, waitKey = true;
    const make = config => {
        try { decoder?.close(); } catch { /* closed */ }
        decoder = new VideoDecoder({
            output: frame => {
                if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
                    canvas.width = frame.displayWidth;
                    canvas.height = frame.displayHeight;
                }
                ctx.drawImage(frame, 0, 0);
                frame.close();
                onFrame?.();
            },
            error: err => { console.warn('[Remote] decoder:', err.message); waitKey = true; decoder = null; },
        });
        // software decoder: the hardware one held ~4 frames back (65 ms) in the measurements
        decoder.configure({ ...config, hardwareAcceleration: 'prefer-software', optimizeForLatency: true });
        waitKey = true;
    };
    let lastConfig = null;
    return {
        receive(msg) {
            if (msg.config) { lastConfig = msg.config; make(msg.config); return; }
            const c = msg.chunk;
            if (!c) return;
            if (!decoder && lastConfig) make(lastConfig);
            if (!decoder || (waitKey && !c.key)) return;
            if (!c.key && decoder.decodeQueueSize > 3) { waitKey = true; onBehind?.(); return; }
            waitKey = false;
            decoder.decode(new EncodedVideoChunk({ type: c.key ? 'key' : 'delta', timestamp: c.ts, data: c.data }));
        },
    };
}
