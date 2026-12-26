// The program that opened this page as one of its windows – the render computer starter (notes/render-split.md):
//   Windows: RINDR-Render.exe, a WebView2 window – chrome.webview (messages) and its named channels in shared memory
//            (window-link.js)
//   Linux:   rindr-render.py (clients/linux), an app window of a Chromium browser – ?bridge=<port>.<token>: a WebSocket
//            to the program on this computer, the same messages as JSON text, a named channel as one more WebSocket
// nativeHost() → null in an ordinary browser tab, else { postMessage(obj), addEventListener('message', fn) – fn({ data }),
// removeEventListener }; openChannel(host, name, timeoutMs) → a link like a WebSocket (send(bytes), bufferedAmount,
// onmessage({ data: ArrayBuffer }), onclose, close()).
// (The HQ accelerator stays the WebView2's own: accelerator.js – the Linux starter has none.)
import { WindowLink } from './window-link.js';

let bridge;   // (undefined: not looked yet)

function bridgeAddress(name = '') {
    const v = new URLSearchParams(location.search).get('bridge');
    const m = v && /^(\d{2,5})\.([A-Za-z0-9]{16,})$/.exec(v);
    if (!m) return '';
    return `ws://127.0.0.1:${m[1]}/rindr-host${name ? `/${encodeURIComponent(name)}` : ''}?token=${m[2]}`;
}

function createBridge(url) {
    const listeners = new Set();
    const queue = [];
    let ws = null;
    const connect = () => {
        ws = new WebSocket(url);
        ws.onopen = () => { for (const text of queue.splice(0)) ws.send(text); };
        ws.onmessage = e => {
            let data;
            try { data = JSON.parse(e.data); } catch { return; }
            for (const fn of [...listeners]) fn({ data });
        };
        // (the program ends with its windows – a lost connection means it is gone: no new tries)
        ws.onclose = () => { ws = null; };
    };
    connect();
    return {
        bridge: true,
        postMessage(msg) {
            const text = JSON.stringify(msg);
            if (ws?.readyState === WebSocket.OPEN) ws.send(text); else queue.push(text);
        },
        addEventListener(type, fn) { if (type === 'message') listeners.add(fn); },
        removeEventListener(type, fn) { if (type === 'message') listeners.delete(fn); },
    };
}

/** the program's message port, or null (an ordinary browser tab) */
export function nativeHost() {
    if (globalThis.chrome?.webview) return globalThis.chrome.webview;
    if (bridge === undefined) {
        const url = bridgeAddress();
        bridge = url ? createBridge(url) : null;
    }
    return bridge;
}

/** a named channel of the program (e.g. "relay" of the render manager) */
export async function openChannel(host, name, timeoutMs) {
    if (!host.bridge) {
        const link = new WindowLink(host, name);
        await link.open(timeoutMs);
        return link;
    }
    const ws = new WebSocket(bridgeAddress(name));
    ws.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { ws.close(); reject(new Error('no channel')); }, timeoutMs);
        ws.onopen = () => { clearTimeout(timer); resolve(); };
        ws.onerror = () => { clearTimeout(timer); reject(new Error('no channel')); };
    });
    const link = {
        send: bytes => ws.send(bytes),
        get bufferedAmount() { return ws.bufferedAmount; },
        onmessage: null,
        onclose: null,
        close: () => ws.close(),
    };
    ws.onmessage = e => link.onmessage?.({ data: e.data });
    ws.onclose = () => link.onclose?.();
    return link;
}
