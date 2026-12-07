// The viewer's side of the render manager (manager-protocol.js): one job over one WebSocket – the scene's state, its
// files, the picture's settings; the picture comes back when the manager is done (it keeps it as well, should the
// viewer be closed meanwhile).
import { managerUrl, packBinary, unpackBinary, CHUNK } from './manager-protocol.js';
import { newId } from './protocol.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * @param {string} address  the manager ("192.168.1.10", "render-pc.local", with ":port")
 * @param {{ name, state, width, height, scale, samples, format, transparent }} job
 * @param {{ path: string, file: Blob }[]} files  the scene's files (models, textures, HDRIs)
 * @param {{ onStatus?: (s: { state, sent?, total?, position?, progress?, received? }) => void, signal?: AbortSignal }} options
 * @returns {Promise<Blob>} the picture; errors: Error('unreachable' | 'unavailable' | 'noPage' | 'lost' | message), AbortError
 */
export function submitJob(address, job, files, { onStatus, signal } = {}) {
    return new Promise((resolve, reject) => {
        let ws;
        try { ws = new WebSocket(managerUrl(address)); } catch (err) { reject(err); return; }
        ws.binaryType = 'arraybuffer';
        const id = newId();
        let opened = false, finished = false, result = null, received = 0;
        const parts = [];
        const end = () => { finished = true; try { ws.close(); } catch { /* closed */ } };
        const fail = err => { if (finished) return; end(); reject(err); };
        if (signal) {
            if (signal.aborted) { fail(new DOMException('Render cancelled', 'AbortError')); return; }
            signal.addEventListener('abort', () => {
                if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'cancel', id }));
                fail(new DOMException('Render cancelled', 'AbortError'));
            }, { once: true });
        }
        ws.onerror = () => fail(new Error(opened ? 'lost' : 'unreachable'));
        ws.onclose = () => fail(new Error(opened ? 'lost' : 'unreachable'));
        ws.onopen = async () => {
            opened = true;
            ws.send(JSON.stringify({ type: 'job', id, ...job,
                files: files.map(f => ({ path: f.path, size: f.file.size, type: f.file.type, lastModified: f.file.lastModified })) }));
            const total = files.reduce((n, f) => n + f.file.size, 0);
            let sent = 0;
            onStatus?.({ state: 'sending', sent, total });
            try {
                for (let index = 0; index < files.length; index++) {
                    const file = files[index].file;
                    for (let offset = 0; offset < file.size; offset += CHUNK) {
                        const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
                        // (the socket's queue stays short: the progress shows what really left)
                        while (!finished && ws.bufferedAmount > 2 * CHUNK) await sleep(15);
                        if (finished) return;
                        ws.send(packBinary({ type: 'file', id, index, offset }, bytes));
                        sent += bytes.byteLength;
                        onStatus?.({ state: 'sending', sent, total });
                    }
                }
            } catch (err) { fail(err); }
        };
        ws.onmessage = e => {
            if (typeof e.data !== 'string') {
                const { header, bytes } = unpackBinary(e.data);
                if (header.id !== id || !result) return;
                parts.push(bytes.slice());
                received += bytes.byteLength;
                onStatus?.({ state: 'downloading', received, total: result.size });
                return;
            }
            let m;
            try { m = JSON.parse(e.data); } catch { return; }
            // (no-page: the manager's program runs, its page never came – a RINDR without the render manager at its --base)
            if (m.type === 'unavailable') fail(new Error(m.reason === 'no-page' ? 'noPage' : 'unavailable'));
            else if (m.id !== id) return;
            else if (m.type === 'status') {
                if (m.state === 'error') fail(new Error(m.message || 'error'));
                else if (m.state === 'cancelled') fail(new DOMException('Render cancelled', 'AbortError'));
                else onStatus?.(m);
            } else if (m.type === 'result') {
                result = m;
                parts.length = received = 0;
            } else if (m.type === 'result-end' && result) {
                const blob = new Blob(parts, { type: result.mime });
                end();
                resolve(blob);
            }
        };
    });
}
