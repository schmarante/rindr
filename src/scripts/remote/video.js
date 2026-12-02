/* global MediaStreamTrackProcessor, VideoEncoder, VideoDecoder, EncodedVideoChunk */
// The 3D window of a remote engine as video (docs/render-split.md stage 4; measured in tests/render-server/remote:
// WebCodecs H.264 over a data channel ~80 ms input → picture, a WebRTC video track 117–175 ms – its playout buffer).
//   engine: startVideoSender(canvas, send) – the canvas's frames (captureStream) → H.264 chunks: send({ config }) when the
//           size changes, send({ chunk: { key, ts, data } }) per frame; keyFrame() asks for a key frame (a new viewer)
//   UI:     createVideoReceiver(canvas) – receive(message) decodes and draws into a 2D canvas
// The hardware encoder takes at most 1920 × 1080 (portrait 1080 × 1920): the engine asks for a pixel ratio that fits
// (remote/ui-client.js); otherwise the software encoder is used.

const CODEC = 'avc1.640033';   // H.264 High, level 5.1
const KEY_EVERY = 240;         // frames between key frames (a lost/late viewer catches up)

/** engine side; returns { keyFrame(), stop() } */
export function startVideoSender(canvas, send, { maxMbit = 12 } = {}) {
    const track = canvas.captureStream(60).getVideoTracks()[0];
    track.contentHint = 'motion';
    const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    let encoder = null, size = null, forceKey = true, frames = 0, stopped = false, retryAt = 0;

    async function configure(width, height) {
        const w = width & ~1, h = height & ~1;
        try { encoder?.close(); } catch { /* already closed */ }
        encoder = new VideoEncoder({
            output: chunk => {
                const data = new Uint8Array(chunk.byteLength);
                chunk.copyTo(data);
                send({ chunk: { key: chunk.type === 'key', ts: chunk.timestamp, data } });
            },
            error: err => { console.warn('[Remote] encoder:', err.message); size = null; retryAt = performance.now() + 1000; },
        });
        const bitrate = Math.round(maxMbit * 1e6 * Math.min(2.5, Math.max(0.5, w * h / (1600 * 900))));
        const base = { codec: CODEC, width: w, height: h, bitrate, framerate: 60, latencyMode: 'realtime', avc: { format: 'annexb' } };
        const hardware = await VideoEncoder.isConfigSupported({ ...base, hardwareAcceleration: 'prefer-hardware' }).catch(() => null);
        encoder.configure({ ...base, hardwareAcceleration: hardware?.supported ? 'prefer-hardware' : 'prefer-software' });
        size = [width, height];
        forceKey = true;
        send({ config: { codec: CODEC, codedWidth: w, codedHeight: h } });
    }

    (async () => {
        while (!stopped) {
            const { value: frame, done } = await reader.read();
            if (done) break;
            try {
                if (performance.now() < retryAt) continue;
                if (!size || size[0] !== frame.displayWidth || size[1] !== frame.displayHeight) await configure(frame.displayWidth, frame.displayHeight);
                // behind (slow channel or encoder): drop this frame, the next one a key frame
                if (encoder.state !== 'configured' || encoder.encodeQueueSize > 2) { forceKey = true; continue; }
                const key = forceKey || ++frames % KEY_EVERY === 0;
                forceKey = false;
                encoder.encode(frame, { keyFrame: key });
            } finally {
                frame.close();
            }
        }
    })().catch(err => console.warn('[Remote] video:', err?.message || err));

    return {
        keyFrame() { forceKey = true; },
        stop() { stopped = true; track.stop(); try { encoder?.close(); } catch { /* closed */ } },
    };
}

/** UI side: draws the decoded frames into `canvas` (2D, its size = the frames') */
export function createVideoReceiver(canvas, { onFrame } = {}) {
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
            waitKey = false;
            decoder.decode(new EncodedVideoChunk({ type: c.key ? 'key' : 'delta', timestamp: c.ts, data: c.data }));
        },
    };
}
