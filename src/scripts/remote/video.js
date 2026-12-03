/* global VideoFrame, VideoEncoder, VideoDecoder, EncodedVideoChunk */
import { debugLog } from '../log.js';
// The 3D window of a remote engine as video (docs/render-split.md stage 4; measured in tests/render-server/remote:
// WebCodecs H.264 over a data channel ~80 ms input → picture, a WebRTC video track 117–175 ms – its playout buffer).
//   engine: startVideoSender(canvas, send) – the canvas's frames → H.264/VP9 chunks: send({ config }) when the video's
//           size or codec changes,
//           send({ chunk: { key, ts, data } }) per frame; frame() – the canvas was drawn (taken at the next animation
//           frame: new VideoFrame(canvas)); keyFrame() asks for a key frame of what it shows now (a new viewer).
//           Not canvas.captureStream: while it captured the engine's WebGPU canvas, no other page of the same browser got a
//           GPU adapter any more (requestAdapter never answered – a render client tab next to the engine hung at its start
//           or in its kernel compile)
//   UI:     createVideoReceiver(canvas) – receive(message) decodes and draws into a 2D canvas
// The picture's size: the UI asks for its own pixel ratio (MAX_VIDEO_PIXELS at most – remote/ui-client.js reportSize);
// the engine renders that, the video is the canvas × a scale. Within 1920 × 1080 (landscape) H.264 on the hardware
// encoder – Chrome on Windows offers it only there (width ≤ 1920 and height ≤ 1080, for H.264 and HEVC alike); larger
// (HiDPI, 21:9, 4K) VP9 in software (measured 3440 × 1440 at 60 Hz: 13 ms median, p90 41 ms, ~19 Mbit/s; H.264 in
// software 28 Mbit/s; decoding it on the UI 2.5 ms). Frames are taken at 60 a second at most. Can the software encoder
// not keep up (fewer than 24 a second encoded while frames are dropped), the scale steps down by 20 % until the hardware
// takes over at 1920 × 1080, and back up after 30 s without drops. Not while the path tracer runs (pathTracing()): it
// fills the GPU, every encoder gets fewer frames then (measured 2400 × 1350: VP9 4/s, hardware 14/s – in the raster view
// both 60/s, 9–12 ms) and a smaller video would not help – the picture changes slowly there anyway.
// The encoders scale the canvas's frames to their size themselves.

export const MAX_VIDEO_PIXELS = 3840 * 2160;
const H264 = 'avc1.640033';    // H.264 High, level 5.1
const VP9 = 'vp09.00.51.08';   // VP9 profile 0, level 5.1, 8 bit
const HARDWARE_BOX = [1920, 1080];
const KEY_EVERY = 240;         // frames between key frames (a lost/late viewer catches up)

/**
 * engine side; returns { frame(), keyFrame(), stop(), dropped, scale }
 * congested(): the way to the UI is full (frames still waiting) – the frame is dropped instead of queued (queued ones made
 * the picture lag behind more and more: a slider moved, the UI saw it seconds later); the next one sent is a key frame
 */
export function startVideoSender(canvas, send, { maxMbit = 12, congested = () => false, pathTracing = () => false } = {}) {
    let encoder = null, current = null, forceKey = true, frames = 0, stopped = false, retryAt = 0, queued = false, busy = false;
    // the hardware encoder stops once or twice a few frames after the start (the engine compiling its path tracer at the
    // same time) – set up again at once; it keeps failing: warned, software from then on
    let hardwareErrors = 0, dropped = 0;
    const QUIET_ERRORS = 3;
    const t0 = performance.now();
    // what the encoders can do here (asked once)
    const support = (async () => {
        const ask = config => VideoEncoder.isConfigSupported(config).then(r => !!r.supported, () => false);
        const [w, h] = HARDWARE_BOX;
        return {
            hardware: await ask({ codec: H264, width: w, height: h, bitrate: 10e6, framerate: 60, latencyMode: 'realtime', avc: { format: 'annexb' }, hardwareAcceleration: 'prefer-hardware' }),
            vp9: await ask({ codec: VP9, width: 3840, height: 2160, bitrate: 20e6, framerate: 60, latencyMode: 'realtime', hardwareAcceleration: 'prefer-software' }),
        };
    })();
    // the video's scale of the canvas: down when the software encoder lets too few frames through (2 s), up after 30 s
    // without drops
    const MIN_FPS = 24, FRAME_MS = 1000 / 61;
    let scale = 1, windowStart = performance.now(), windowEncoded = 0, windowDrops = 0, calmSince = performance.now(), lastEncode = 0;
    let software = false;   // the encoder now: software (its time grows with the size)
    const countFrame = droppedNow => {
        const now = performance.now();
        if (pathTracing()) { windowStart = now; windowEncoded = windowDrops = 0; return; }   // (not a measure: see above)
        if (droppedNow) { windowDrops++; calmSince = now; } else windowEncoded++;
        if (now - windowStart < 2000) return;
        const fps = windowEncoded * 1000 / (now - windowStart);
        if (software && windowDrops > 0 && fps < MIN_FPS && scale > 0.3) {
            scale *= 0.8;
            debugLog(`[Remote] video: ${fps.toFixed(0)} frames a second, ${windowDrops} dropped – scale ${scale.toFixed(2)}`);
        } else if (scale < 1 && now - calmSince > 30000) {
            scale = Math.min(1, scale / 0.8);
            calmSince = now;
        }
        windowStart = now;
        windowEncoded = windowDrops = 0;
    };

    // an encoder for a canvas of width × height: the video's size, codec and mode from the scale and what is supported
    async function configure(width, height) {
        const can = await support;
        const w = Math.max(2, Math.round(width * scale) & ~1), h = Math.max(2, Math.round(height * scale) & ~1);
        const fitsHardware = w <= HARDWARE_BOX[0] && h <= HARDWARE_BOX[1];
        const hardware = fitsHardware && can.hardware && hardwareErrors <= QUIET_ERRORS;
        const codec = hardware || !can.vp9 ? H264 : VP9;
        const mode = hardware ? 'prefer-hardware' : 'prefer-software';
        software = !hardware;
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
                const text = `[Remote] encoder (${w} × ${h}, ${codec}, ${mode}, frame ${frames}): ${err.message}`;
                if (hardwareErrors <= QUIET_ERRORS) debugLog(text); else console.warn(text);
                current = null;
                retryAt = hardwareErrors <= QUIET_ERRORS ? 0 : performance.now() + 1000;
                frame();
            },
        });
        // bits per second with the picture's size (VP9 needs less for the same look)
        const bitrate = Math.round(maxMbit * 1e6 * (codec === VP9 ? 0.8 : 1) * Math.min(2.5, Math.max(0.5, w * h / (1600 * 900))));
        encoder.configure({ codec, width: w, height: h, bitrate, framerate: 60, latencyMode: 'realtime', hardwareAcceleration: mode,
            ...(codec === H264 ? { avc: { format: 'annexb' } } : {}) });
        current = { width, height, scale };
        forceKey = true;
        debugLog(`[Remote] video ${w} × ${h} (canvas ${width} × ${height}), ${codec === VP9 ? 'VP9' : 'H.264'} ${hardware ? 'hardware' : 'software'}`);
        send({ config: { codec, codedWidth: w, codedHeight: h } });
    }

    // the canvas's picture now (at an animation frame: the last frame drawn is on it) into the encoder
    async function grab() {
        queued = false;
        if (stopped || busy || !canvas.width || !canvas.height || performance.now() < retryAt) return;
        if (!forceKey && performance.now() - lastEncode < FRAME_MS) { frame(); return; }   // (60 a second are enough)
        if (congested()) { forceKey = true; dropped++; countFrame(true); frame(); return; }   // (again at the next animation frame)
        busy = true;
        let picture = null;
        try {
            picture = new VideoFrame(canvas, { timestamp: Math.round((performance.now() - t0) * 1000) });
            const { displayWidth: width, displayHeight: height } = picture;
            if (!current || current.width !== width || current.height !== height || current.scale !== scale) await configure(width, height);
            // behind (the encoder): drop this frame, the next one a key frame
            if (encoder.state !== 'configured' || encoder.encodeQueueSize > 2) { forceKey = true; dropped++; countFrame(true); return; }
            const key = forceKey || ++frames % KEY_EVERY === 0;
            forceKey = false;
            encoder.encode(picture, { keyFrame: key });
            lastEncode = performance.now();
            countFrame(false);
        } catch (err) {
            console.warn('[Remote] video:', err?.message || err);
        } finally {
            picture?.close();
            busy = false;
        }
    }
    function frame() {
        if (queued || stopped) return;
        queued = true;
        requestAnimationFrame(() => { grab(); });
    }

    return {
        frame,
        keyFrame() { forceKey = true; frame(); },
        get dropped() { return dropped; },
        get scale() { return scale; },
        stop() { stopped = true; try { encoder?.close(); } catch { /* closed */ } },
    };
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
