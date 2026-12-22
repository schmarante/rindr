/* global VideoFrame, VideoEncoder, VideoDecoder, EncodedVideoChunk */
import { debugLog } from '../log.js';
// The 3D window of a remote engine as video (notes/render-split.md stage 4; measured in tests/render-server/remote:
// WebCodecs H.264 over a data channel ~80 ms input → picture, a WebRTC video track 117–175 ms – its playout buffer).
//   engine: startVideoSender(canvas, send) – the canvas's frames → H.264/VP9 chunks: send({ config }) when the video's
//           size or codec changes,
//           send({ chunk: { key, ts, data } }) per frame; frame() – the canvas was drawn (taken right away, in the same
//           task: new VideoFrame(canvas)); keyFrame() asks for a key frame of what it shows now (a new viewer), settle() for
//           one at the finest quantizer (the engine stopped drawing) – both have the engine draw once more (needFrame).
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
// the encoder's settings from the sender's config (base and quantizer are the sender's own)
const settingsOf = ({ base, quantizer, bitrate, ...settings }) => (quantizer ? { ...settings, bitrateMode: 'quantizer' } : { ...settings, bitrate });
const H264 = 'avc1.640033';    // H.264 High, level 5.1
const VP9 = 'vp09.00.51.08';   // VP9 profile 0, level 5.1, 8 bit
const HARDWARE_BOX = [1920, 1080];
const KEY_EVERY = 240;         // frames between key frames (a lost/late viewer catches up)

/**
 * engine side; returns { frame(), keyFrame(), settle(), stop(), dropped, scale }
 * congested(): the way to the UI is full (frames still waiting) – the frame is dropped instead of queued (queued ones made
 * the picture lag behind more and more: a slider moved, the UI saw it seconds later); the next one sent is a key frame
 */
export function startVideoSender(canvas, send, { maxMbit = 12, congested = () => false, pathTracing = () => false, onStats = null, needFrame = null } = {}) {
    let encoder = null, current = null, forceKey = true, frames = 0, stopped = false, retryAt = 0, busy = false;
    let fine = false;   // the next key frame at the finest quantizer (the engine stopped drawing: its last picture stays)
    // the hardware encoder stops once or twice a few frames after the start (the engine compiling its path tracer at the
    // same time) – set up again at once; it keeps failing: warned, software from then on
    let hardwareErrors = 0, dropped = 0, sentConfig = '';
    const QUIET_ERRORS = 3;
    const t0 = performance.now();
    // what the encoders can do here (asked once)
    const support = (async () => {
        const ask = config => VideoEncoder.isConfigSupported(config).then(r => !!r.supported, () => false);
        const [w, h] = HARDWARE_BOX;
        return {
            hardware: await ask({ codec: H264, width: w, height: h, bitrate: 10e6, framerate: 60, latencyMode: 'realtime', avc: { format: 'annexb' }, hardwareAcceleration: 'prefer-hardware' }),
            hardwareQuantizer: await ask({ codec: H264, width: w, height: h, bitrateMode: 'quantizer', framerate: 60, latencyMode: 'realtime', avc: { format: 'annexb' }, hardwareAcceleration: 'prefer-hardware' }),
            vp9: await ask({ codec: VP9, width: 3840, height: 2160, bitrate: 20e6, framerate: 60, latencyMode: 'realtime', hardwareAcceleration: 'prefer-software' }),
        };
    })();
    // the video's scale of the canvas: down when the software encoder lets too few frames through (2 s), up after 30 s
    // without drops
    const MIN_FPS = 24, FRAME_MS = 1000 / 61;
    let scale = 1, windowStart = performance.now(), windowEncoded = 0, windowDrops = 0, calmSince = performance.now(), lastEncode = 0;
    let software = false;   // the encoder now: software (its time grows with the size)
    // the bit rate: the base for the size × rateScale – down by 30 % in a second the way was full, up by 10 % in one it
    // was not (a LAN gives more than a fixed rate; a noisy moving draft took the fixed one and looked blocky)
    const RATE_MIN = 0.25, RATE_MAX = 3;
    let rateScale = 1.5, config = null, rateStart = performance.now(), rateCongested = 0, sentBytes = 0;
    // the hardware H.264 encoder's own rate control used a fraction of the rate it may (orbiting a noisy draft: 1.4–9 of
    // 26 Mbit/s – the floor's grid and texts gone): a quantizer per frame instead, steered here against the rate aimed at
    // (coarser when above it or the way is full, finer when well below)
    const QP_MIN = 18, QP_MAX = 44;
    let qp = 24;
    const stats = { encoded: 0, congested: 0, busy: 0, bytes: 0 };
    const adaptRate = () => {
        const now = performance.now();
        if (now - rateStart < 1000) return;
        const secs = (now - rateStart) / 1000;
        const rate = sentBytes * 8 / secs;
        if (rateCongested > 0) rateScale = Math.max(RATE_MIN, rateScale * 0.7);
        else if (config && (config.quantizer || rate > config.bitrate * 0.5)) rateScale = Math.min(RATE_MAX, rateScale * 1.1);   // (using what it has)
        if (config?.quantizer) {
            const target = config.base * rateScale;
            if (rateCongested > 0) qp = Math.min(QP_MAX, qp + 3);
            else if (rate > target * 1.1) qp = Math.min(QP_MAX, qp + 1 + Math.floor(Math.log2(rate / target) * 3));
            // finer only while frames flow (a still picture sends few – its low rate says nothing) and they are small
            else if (rate < target * 0.6 && stats.encoded >= 15 && stats.bytes / stats.encoded * 8 < target / 30 * 0.6) qp = Math.max(QP_MIN, qp - 1);
            config.bitrate = Math.round(target);
        } else if (config && encoder?.state === 'configured') {
            const bitrate = Math.round(config.base * rateScale);
            if (Math.abs(bitrate - config.bitrate) / config.bitrate > 0.05) {
                config.bitrate = bitrate;
                encoder.configure(settingsOf(config));   // (only the rate: no key frame, measured)
            }
        }
        onStats?.({ size: config ? [config.width, config.height] : null, codec: config?.codec === VP9 ? 'VP9' : 'H.264', hardware: config?.hardwareAcceleration === 'prefer-hardware',
            fps: Math.round(stats.encoded / secs), mbit: +(stats.bytes * 8 / secs / 1e6).toFixed(1), target: config ? +(config.bitrate / 1e6).toFixed(1) : 0,
            congested: stats.congested, busy: stats.busy, scale: +scale.toFixed(2), qp: config?.quantizer ? qp : null });
        rateStart = now; rateCongested = 0; sentBytes = 0;
        stats.encoded = stats.congested = stats.busy = stats.bytes = 0;
    };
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
            output: (chunk, meta) => {
                // the decoder's config as the encoder states it – with its colour space (matrix, range): without it the UI
                // decoded the YUV with other assumptions, the picture came out lighter and paler
                if (meta?.decoderConfig) {
                    const { codec: c, codedWidth, codedHeight, colorSpace, description } = meta.decoderConfig;
                    const next = { codec: c, codedWidth: codedWidth ?? w, codedHeight: codedHeight ?? h, colorSpace: colorSpace ? { ...colorSpace } : undefined };
                    const key = JSON.stringify(next);
                    if (key !== sentConfig) {   // (stated again with key frames – sent when it changed)
                        sentConfig = key;
                        send({ config: { ...next, description: description ? new Uint8Array(description.buffer ?? description).slice() : undefined } });
                    }
                }
                const data = new Uint8Array(chunk.byteLength);
                chunk.copyTo(data);
                sentBytes += data.byteLength;
                stats.bytes += data.byteLength;
                // a frame far beyond its share of the rate (motion after a still picture at a fine quantizer): coarser now
                if (config?.quantizer && chunk.type !== 'key' && data.byteLength * 8 > 2 * config.base * rateScale / 30) qp = Math.min(QP_MAX, qp + 2);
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
                forceKey = true;
                needFrame?.();
            },
        });
        // bits per second with the picture's size (VP9 needs less for the same look) × the rate scale
        const base = Math.round(maxMbit * 1e6 * (codec === VP9 ? 0.8 : 1) * Math.min(2.5, Math.max(0.5, w * h / (1600 * 900))));
        const quantizer = hardware && can.hardwareQuantizer && !globalThis.__rindrVideoRateControl;   // (test switch: the encoder's own)
        config = { base, quantizer, codec, width: w, height: h, bitrate: Math.round(base * rateScale), framerate: 60, latencyMode: 'realtime', hardwareAcceleration: mode,
            ...(codec === H264 ? { avc: { format: 'annexb' } } : {}) };
        encoder.configure(settingsOf(config));
        current = { width, height, scale };
        forceKey = true;
        debugLog(`[Remote] video ${w} × ${h} (canvas ${width} × ${height}), ${codec === VP9 ? 'VP9' : 'H.264'} ${hardware ? 'hardware' : 'software'}`);
        sentConfig = '';   // (the decoder's config comes with the first chunk – its colour space)
    }

    // the canvas's picture right after the engine drew it (same task – a WebGPU canvas read in a frame the engine did not
    // draw gave the hardware encoder an invalid picture; the engine draws only while something changes) into the encoder.
    // Not encoded (busy, the way full, too soon): the next frame drawn is taken – a key frame waiting has the engine draw
    // one more (needFrame)
    async function grab() {
        const skip = () => { if (forceKey) needFrame?.(); };
        if (stopped || busy || !canvas.width || !canvas.height || performance.now() < retryAt) { skip(); return; }
        if (!forceKey && performance.now() - lastEncode < FRAME_MS) return;   // (60 a second are enough)
        // the way is full: this frame not encoded (no key frame needed – the decoder misses nothing it would refer to)
        if (congested()) { dropped++; rateCongested++; stats.congested++; countFrame(true); adaptRate(); skip(); return; }
        busy = true;
        let picture = null;
        try {
            picture = new VideoFrame(canvas, { timestamp: Math.round((performance.now() - t0) * 1000) });
            const { displayWidth: width, displayHeight: height } = picture;
            if (!current || current.width !== width || current.height !== height || current.scale !== scale) await configure(width, height);
            // behind (the encoder): drop this frame, the next one a key frame
            if (encoder.state !== 'configured' || encoder.encodeQueueSize > 2) { dropped++; stats.busy++; countFrame(true); adaptRate(); skip(); return; }
            const key = forceKey || ++frames % KEY_EVERY === 0;
            forceKey = false;
            const q = fine && key ? QP_MIN : qp;
            if (key) fine = false;
            encoder.encode(picture, config.quantizer ? { keyFrame: key, avc: { quantizer: q } } : { keyFrame: key });
            lastEncode = performance.now();
            stats.encoded++;
            countFrame(false);
            adaptRate();
        } catch (err) {
            console.warn('[Remote] video:', err?.message || err);
        } finally {
            picture?.close();
            busy = false;
        }
    }
    return {
        // the engine drew a frame (its canvas holds it now)
        frame: () => { grab(); },
        keyFrame() { forceKey = true; needFrame?.(); },
        // the engine stopped drawing (nothing changes): its last picture once more as a key frame at the finest quantizer –
        // else the coarse one of the last movement would stay
        settle() { forceKey = true; fine = true; needFrame?.(); },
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
