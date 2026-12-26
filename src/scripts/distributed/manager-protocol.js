// Render manager (notes/distributed.md "Render manager"): a computer running RINDR-Render.exe --manager knows the render
// nodes in the network (its program finds them – clients/windows/native/farm.h) and brokers them to viewers: a viewer
// (the app in a browser, an embedded player) renders a picture distributed as the master – buckets, the picture, the
// denoiser, every node's status are its own – and gets the free nodes for the job through the manager: its WebRTC
// offer goes to a node through the manager's program, the node's answer comes back, the connection is viewer ↔ node
// (data channel, as with a pairing link). After the job the viewer closes them: the nodes are free for others.
// The viewer reaches the manager over a WebSocket (MANAGER_PORT, MANAGER_PATH – a private address or a .local name: the
// browser asks its user once whether the page may reach the local network); the program relays the messages to the
// manager page (clients/windows/native/manager.h – frames with the viewer's id).
//
// Queue: a viewer rendering buckets asks for more nodes (`wait`) – a node that becomes free goes to the first in line,
// a viewer gets it offered (`node`, reserved for it) and pairs it as above (it joins the running picture).
// Whole pictures (animations): a job lives at the manager (`job` + its files) – the manager pairs free nodes itself,
// sends them the scene and one frame after the other (each node renders, denoises and saves a whole picture – the
// render client's `frame`), collects the files and sends them back as a zip; the viewer may close meanwhile, the zip
// stays with the manager. Jobs and waiting viewers share one line (first come, first served).
//
//   manager → viewer  welcome    { name, nodes }      nodes: [{ id, name, gpu, rt, address, busy, user }]
//                     nodes      { nodes }            whenever the list changes
//                     paired     { req, answer } | { req, error }
//                     node       { node }             a node become free, reserved for this waiting viewer
//                     job-status { id, state, position?, done, total, message? }   state: receiving | queued | rendering |
//                                                     done | error | cancelled; position: jobs/viewers before it
//                     result     { id, mime, size, name }   then binary { id, offset } + bytes, then result-end { id }
//   viewer → manager  pair       { req, node, offer } the viewer's WebRTC offer for this node
//                     progress   { done, total }      buckets of its picture (the manager's overview); { done: -1 }: over
//                     wait       {}                   rendering buckets – more nodes welcome (until progress -1)
//                     job        { id, name, state, files: [{ path, size, type, lastModified }], clip, frames: [time …],
//                                viewWidth, viewHeight, width, height, scale, samples, format, transparent }   then its files' bytes:
//                                (width × height: the pictures' pixels – framed in the viewer's view of viewWidth × viewHeight;
//                                scale: the width over the viewer's canvas, for nodes of an older page)
//                     file       binary { id, index, offset } + bytes (pieces of CHUNK)
//                     cancel     { id }
//   binary message: u32 length of the JSON header (little endian) · header · bytes

export const MANAGER_PORT = 39841;
export const MANAGER_PATH = '/rindr-manager';
export const CHUNK = 4 << 20;   // bytes of a file piece (the program takes messages up to 16 MB)

export function packBinary(header, bytes) {
    const h = new TextEncoder().encode(JSON.stringify(header));
    const out = new Uint8Array(4 + h.byteLength + bytes.byteLength);
    new DataView(out.buffer).setUint32(0, h.byteLength, true);
    out.set(h, 4);
    out.set(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), 4 + h.byteLength);
    return out;
}

export function unpackBinary(buffer) {
    const u8 = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    const n = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0, true);
    const header = JSON.parse(new TextDecoder().decode(u8.subarray(4, 4 + n)));
    return { header, bytes: u8.subarray(4 + n) };
}

/** WebSocket address of a manager: "192.168.1.10", "render-pc.local", with ":port" or a ws:// address as given */
export function managerUrl(address) {
    const a = String(address || '').trim();
    if (!a) return '';
    if (/^wss?:\/\//i.test(a)) return a;
    const host = /:\d+$/.test(a) || a.startsWith('[') ? a : `${a}:${MANAGER_PORT}`;
    return `ws://${host}${MANAGER_PATH}`;
}
