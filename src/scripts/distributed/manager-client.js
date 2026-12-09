// The viewer's side of the render manager (manager-protocol.js): a session over one WebSocket – the nodes it knows,
// pairing with one of them (this viewer's WebRTC offer there, the node's answer back), the job's progress for the
// manager's overview, nodes offered while it waits; an animation job sent there (submitAnimation).
import { managerUrl, packBinary, unpackBinary, CHUNK } from './manager-protocol.js';
import { newId } from './protocol.js';

const PAIR_MS = 95000;   // (longer than the manager's own 90 s – its answer is the one that counts)

/**
 * @param {string} address  the manager ("192.168.1.10", "render-pc.local", with ":port")
 * @param {{ signal?: AbortSignal, onNodes?: (nodes) => void, onMessage?: (msg) => void, onBinary?: ({ header, bytes }) => void,
 *   onClose?: () => void }} options  onMessage: the manager's other messages (node offered, job status, result)
 * @returns {Promise<{ name: string, nodes: object[], pair(node: string, offer: string): Promise<string>, send(msg): void,
 *   sendBinary(bytes): void, bufferedAmount: number, close(): void }>}
 *   errors: Error('unreachable' | 'unavailable' | 'noPage'), AbortError; pair: the node's answer code (Error: its reason)
 */
export function connectManager(address, { signal, onNodes, onMessage, onBinary, onClose } = {}) {
    return new Promise((resolve, reject) => {
        let ws;
        try { ws = new WebSocket(managerUrl(address)); } catch (err) { reject(err); return; }
        ws.binaryType = 'arraybuffer';
        let session = null, req = 0;
        const waiting = new Map();   // req → { resolve, reject }
        const fail = err => {
            for (const w of waiting.values()) w.reject(new Error('lost'));
            waiting.clear();
            if (!session) reject(err);
        };
        if (signal) {
            if (signal.aborted) { ws.close(); reject(new DOMException('Cancelled', 'AbortError')); return; }
            signal.addEventListener('abort', () => { if (!session) { ws.close(); reject(new DOMException('Cancelled', 'AbortError')); } }, { once: true });
        }
        ws.onerror = () => fail(new Error('unreachable'));
        ws.onclose = () => { fail(new Error('unreachable')); if (session) { session.closed = true; onClose?.(); } };
        ws.onmessage = e => {
            if (typeof e.data !== 'string') { onBinary?.(unpackBinary(e.data)); return; }
            let m;
            try { m = JSON.parse(e.data); } catch { return; }
            if (m.type === 'unavailable') {
                // (no-page: the manager's program runs, its page never came – a RINDR without the render manager at --base)
                fail(new Error(m.reason === 'no-page' ? 'noPage' : 'unavailable'));
                ws.close();
            } else if (m.type === 'welcome') {
                session = {
                    name: m.name || '', nodes: m.nodes || [], closed: false,
                    pair(node, offer) {
                        return new Promise((ok, no) => {
                            if (ws.readyState !== WebSocket.OPEN) { no(new Error('lost')); return; }
                            const id = ++req;
                            waiting.set(id, { resolve: ok, reject: no });
                            ws.send(JSON.stringify({ type: 'pair', req: id, node, offer }));
                            setTimeout(() => { if (waiting.delete(id)) no(new Error('timeout')); }, PAIR_MS);
                        });
                    },
                    send(msg) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); },
                    sendBinary(bytes) { if (ws.readyState === WebSocket.OPEN) ws.send(bytes); },
                    get bufferedAmount() { return ws.bufferedAmount; },
                    close() { ws.close(); },
                };
                resolve(session);
            } else if (m.type === 'nodes' && session) {
                session.nodes = m.nodes || [];
                onNodes?.(session.nodes);
            } else if (m.type === 'paired') {
                const w = waiting.get(m.req);
                if (!w) return;
                waiting.delete(m.req);
                if (m.error) w.reject(new Error(m.error)); else w.resolve(m.answer);
            } else onMessage?.(m);
        };
    });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/**
 * An animation job to the manager (its nodes render whole pictures): the scene, its files, the frames' times and the
 * pictures' settings; resolves with the zip of the pictures – or with null when `detach` was asked for (the job goes on
 * at the manager, its zip waits there).
 * @param {{ name, state, clip, frames: number[], viewWidth, viewHeight, width, height, scale, samples, format, transparent }} job
 * @param {{ path: string, file: Blob }[]} files
 * @param {{ onStatus?: (s: { state, sent?, total?, position?, done?, received? }) => void, signal?: AbortSignal,
 *   detach?: AbortSignal }} options  signal: cancel the job (at the manager too); detach: stop waiting, the job goes on
 */
export async function submitAnimation(address, job, files, { onStatus, signal, detach } = {}) {
    const id = newId();
    let result = null, received = 0;
    const parts = [];
    let settle, settled = false;
    const done = new Promise((resolve, reject) => {
        settle = { resolve: v => { settled = true; resolve(v); }, reject: e => { settled = true; reject(e); } };
    });
    done.catch(() => {});   // (handled where it is awaited – no unhandled rejection while the upload runs)
    const session = await connectManager(address, {
        signal,
        onMessage: m => {
            if (m.id !== id) return;
            if (m.type === 'job-status') {
                if (m.state === 'error') settle.reject(new Error(m.message || 'error'));
                else if (m.state === 'cancelled') settle.reject(new DOMException('Render cancelled', 'AbortError'));
                else onStatus?.(m);
            } else if (m.type === 'result') { result = m; parts.length = received = 0; }
            else if (m.type === 'result-end' && result) settle.resolve(new Blob(parts, { type: result.mime }));
        },
        onBinary: ({ header, bytes }) => {
            if (header.id !== id || !result) return;
            parts.push(bytes.slice());
            received += bytes.byteLength;
            onStatus?.({ state: 'downloading', received, total: result.size });
        },
        onClose: () => settle.reject(new Error('lost')),
    });
    const stop = () => { session.close(); };
    signal?.addEventListener('abort', () => { session.send({ type: 'cancel', id }); settle.reject(new DOMException('Render cancelled', 'AbortError')); setTimeout(stop, 200); }, { once: true });
    detach?.addEventListener('abort', () => { settle.resolve(null); stop(); }, { once: true });
    try {
        session.send({ type: 'job', id, ...job, files: files.map(f => ({ path: f.path, size: f.file.size, type: f.file.type, lastModified: f.file.lastModified })) });
        const total = files.reduce((n, f) => n + f.file.size, 0);
        let sent = 0;
        onStatus?.({ state: 'sending', sent, total });
        for (let index = 0; index < files.length; index++) {
            const file = files[index].file;
            for (let offset = 0; offset < file.size; offset += CHUNK) {
                const bytes = new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer());
                // (the socket's queue stays short: the progress shows what really left)
                while (!session.closed && !settled && session.bufferedAmount > 2 * CHUNK) await sleep(15);
                // (closed, cancelled here or at the manager: no more bytes)
                if (session.closed || settled || signal?.aborted || detach?.aborted) return await done;
                session.sendBinary(packBinary({ type: 'file', id, index, offset }, bytes));
                sent += bytes.byteLength;
                onStatus?.({ state: 'sending', sent, total });
            }
        }
        return await done;
    } finally {
        stop();
    }
}
