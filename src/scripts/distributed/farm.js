// Render nodes in the local network (notes/distributed.md "Stage 3: Render nodes in the network"): a page in a window of RINDR-Render.exe (Linux:
// rindr-render.py – native/host.js) asks its
// program for the nodes it finds (clients/windows/native/farm.h – RINDR-Render.exe --node on the render computers) and
// pairs with them without links: the master's WebRTC offer goes to the node through the programs, the node's page
// answers – the connection itself is page to page as with a pasted link. With "automatically" every free node found is
// paired (again after it was lost); a node with a farm password the viewer's program does not know refuses.
//   createFarm({ add(transport), onChange() }) → null outside such a window, else { list(), connect(node), auto }
import { createOffer, channelTransport } from './rtc.js';
import { nativeHost } from '../native/host.js';

const AUTO_KEY = 'rindr.farm.auto';
const RETRY_MS = 15000;

export function createFarm({ add, onChange }) {
    const wv = nativeHost();
    if (!wv) return null;
    const nodes = new Map();   // id → { id, name, gpu, address, rt, locked, busy, state, error, seen }
    const waiting = new Map();   // req → resolve of the program's answer
    let req = 0;
    let auto = (() => { try { return localStorage.getItem(AUTO_KEY) !== '0'; } catch { return true; } })();
    const changed = () => onChange?.();

    wv.addEventListener('message', e => {
        const m = e.data;
        if (m?.op === 'farm.nodes') found(m.nodes || []);
        else if (m?.op === 'farm.paired') { waiting.get(m.req)?.(m); waiting.delete(m.req); }
    });
    wv.postMessage({ op: 'farm.watch' });

    // the nodes the program found now: new ones listed, gone ones dropped (a connected one stays until its connection ends)
    function found(list) {
        const ids = new Set(list.map(n => n.id));
        for (const n of list) {
            const node = nodes.get(n.id) ?? { state: 'found' };
            Object.assign(node, n, { seen: true });
            nodes.set(n.id, node);
        }
        for (const [id, node] of nodes) if (!ids.has(id)) { node.seen = false; if (node.state !== 'connected' && node.state !== 'pairing') nodes.delete(id); }
        if (auto) for (const node of nodes.values()) maybeConnect(node);
        changed();
    }

    function maybeConnect(node) {
        if (!node.seen || node.busy || node.state === 'connected' || node.state === 'pairing') return;
        if (node.state === 'failed' && (node.error === 'password' || performance.now() - node.failedAt < RETRY_MS)) return;
        connect(node);
    }

    async function connect(node) {
        if (node.state === 'connected' || node.state === 'pairing') return;
        node.state = 'pairing';
        node.error = '';
        changed();
        let offer = null;
        try {
            offer = await createOffer();
            const r = await new Promise(resolve => {
                const id = ++req;
                waiting.set(id, resolve);
                wv.postMessage({ op: 'farm.pair', req: id, address: node.address, offer: offer.code });
                setTimeout(() => { if (waiting.delete(id)) resolve({ error: 'timeout' }); }, 90000);
            });
            if (r.error) throw new Error(r.error);
            const transport = channelTransport(await offer.accept(r.answer));
            add(transport);
            node.state = 'connected';
            // (the hub watches the end too – its handler first)
            const hubClose = transport.onclose;
            transport.onclose = () => {
                hubClose?.();
                node.state = 'found';
                if (!node.seen) nodes.delete(node.id);
                changed();
                if (auto && node.seen) setTimeout(() => maybeConnect(node), 1000);
            };
        } catch (err) {
            offer?.close();
            node.state = 'failed';
            node.error = err?.message || String(err);
            node.failedAt = performance.now();
            if (auto && node.error !== 'password') setTimeout(() => { if (nodes.get(node.id) === node) maybeConnect(node); }, RETRY_MS);
        }
        changed();
    }

    return {
        list: () => [...nodes.values()],
        connect: node => connect(node),
        get auto() { return auto; },
        set auto(on) {
            auto = on;
            try { localStorage.setItem(AUTO_KEY, on ? '1' : '0'); } catch { /* storage blocked */ }
            if (on) for (const node of nodes.values()) maybeConnect(node);
            changed();
        },
    };
}
