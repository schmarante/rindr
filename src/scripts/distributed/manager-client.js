// The viewer's side of the render manager (manager-protocol.js): a session over one WebSocket – the nodes it knows,
// pairing with one of them (this viewer's WebRTC offer there, the node's answer back), the job's progress for the
// manager's overview.
import { managerUrl } from './manager-protocol.js';

const PAIR_MS = 95000;   // (longer than the manager's own 90 s – its answer is the one that counts)

/**
 * @param {string} address  the manager ("192.168.1.10", "render-pc.local", with ":port")
 * @param {{ signal?: AbortSignal, onNodes?: (nodes) => void }} options
 * @returns {Promise<{ name: string, nodes: object[], pair(node: string, offer: string): Promise<string>, send(msg): void, close(): void }>}
 *   errors: Error('unreachable' | 'unavailable' | 'noPage'), AbortError; pair: the node's answer code (Error: its reason)
 */
export function connectManager(address, { signal, onNodes } = {}) {
    return new Promise((resolve, reject) => {
        let ws;
        try { ws = new WebSocket(managerUrl(address)); } catch (err) { reject(err); return; }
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
        ws.onclose = () => { fail(new Error('unreachable')); if (session) session.closed = true; };
        ws.onmessage = e => {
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
            }
        };
    });
}
