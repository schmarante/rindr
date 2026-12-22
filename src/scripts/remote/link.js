// Link between a remote UI page (?remote) and the engine page (?engine) of a remote 3D window (notes/render-split.md
// stage 4): calls with answers and notifications in both directions.
//   createLink(transport, { fallback }) → { call(method, ...args) → Promise, callWith(method, args, sendOptions),
//                             notify(type, data), handle(method, fn), handlerFor(method), on(type, fn), onclose,
//                             onreceive(msg) – every incoming message first }
//   fallback: another link whose handlers answer calls this one has none for (the channel for files of another computer
//   – its calls are the main link's methods); sendOptions go to the transport (channelTransport: onProgress)
// Messages: { t: 'call', id, m, a } → { t: 'ret', id, v } | { t: 'ret', id, e } · { t: 'ev', n, d }.
// Transports (send(msg), onmessage, onclose, close()): two tabs of this browser over a BroadcastChannel per session
// (broadcastTransport – the same computer), or a WebRTC data channel to another computer (distributed/rtc.js
// channelTransport: typed arrays and Blobs travel as binary parts).

/**
 * Two tabs of this browser: the session name pairs them; each side hears only the other side.
 * @param {string} session
 * @param {'ui'|'engine'} side
 */
export function broadcastTransport(session, side) {
    const channel = new BroadcastChannel(`rindr-remote:${session}`);
    const transport = {
        onmessage: null, onclose: null,
        send: msg => channel.postMessage({ from: side, msg }),
        close: () => { channel.postMessage({ from: side, bye: true }); channel.close(); },
    };
    channel.onmessage = e => {
        if (e.data?.from === side) return;
        if (e.data?.bye) { transport.onclose?.(); return; }
        transport.onmessage?.(e.data.msg);
    };
    addEventListener('pagehide', () => transport.close());
    return transport;
}

export function createLink(transport, { fallback = null } = {}) {
    let seq = 0;
    const pending = new Map();   // id → { resolve, reject }
    const handlers = new Map();  // method → fn
    const listeners = new Map(); // type → [fn]
    const link = {
        onclose: null,
        call: (method, ...args) => link.callWith(method, args),
        callWith(method, args, sendOptions) {
            const id = ++seq;
            return new Promise((resolve, reject) => {
                pending.set(id, { resolve, reject });
                transport.send({ t: 'call', id, m: method, a: args }, sendOptions);
            });
        },
        handlerFor: method => handlers.get(method) ?? fallback?.handlerFor(method),
        notify: (type, data) => transport.send({ t: 'ev', n: type, d: data }),
        handle(method, fn) { handlers.set(method, fn); return link; },
        on(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
            return link;
        },
        close: () => transport.close(),
    };
    transport.onmessage = async msg => {
        link.onreceive?.(msg);
        if (msg?.t === 'ev') {
            for (const fn of listeners.get(msg.n) || []) {
                try { fn(msg.d); } catch (err) { console.error(`[Remote] ${msg.n}:`, err); }
            }
        } else if (msg?.t === 'call') {
            const fn = link.handlerFor(msg.m);
            try {
                if (!fn) throw new Error(`unknown call ${msg.m}`);
                transport.send({ t: 'ret', id: msg.id, v: (await fn(...msg.a)) ?? null });
            } catch (err) {
                // (its name too: a cancel stays an AbortError on the calling side)
                transport.send({ t: 'ret', id: msg.id, e: err?.message || String(err), en: err?.name || 'Error' });
            }
        } else if (msg?.t === 'ret') {
            const p = pending.get(msg.id);
            if (!p) return;
            pending.delete(msg.id);
            if ('e' in msg) p.reject(Object.assign(new Error(msg.e), { name: msg.en || 'Error' })); else p.resolve(msg.v);
        }
    };
    transport.onclose = () => {
        for (const p of pending.values()) p.reject(new Error('closed'));
        pending.clear();
        link.onclose?.();
    };
    return link;
}
