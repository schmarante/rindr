// Render manager (docs/distributed.md "Render-Manager"): viewers in the network send render jobs to a computer running
// RINDR-Render.exe --manager; its manager page renders them with the render nodes it finds and sends the picture back.
// The viewer opens a WebSocket to the manager's program (MANAGER_PORT, path MANAGER_PATH – a private address or a .local
// name: the browser asks its user once whether the page may reach the local network), the program relays the messages
// to the manager page (clients/windows/native/manager.h). One connection per job.
//
//   viewer → manager  job       { id, name, state, files: [{ path, size, type, lastModified }], width, height, scale,
//                               samples, format, transparent }   then the files' bytes:
//                     file      binary { id, index, offset } + bytes (pieces of CHUNK)
//                     cancel    { id }
//   manager → viewer  welcome   { name, gpu }
//                     status    { id, state, position?, progress?, message? }   state: receiving | queued | loading |
//                               rendering | saving | done | error | cancelled; position: jobs before it
//                     result    { id, mime, size, name }   then binary { id, offset } + bytes, then
//                     result-end { id }
//   binary message: u32 length of the JSON header (little endian) · header · bytes

export const MANAGER_PORT = 39841;
export const MANAGER_PATH = '/rindr-manager';
export const CHUNK = 4 << 20;   // bytes of a file piece (the program takes messages up to 16 MB)

/** WebSocket address of a manager: "192.168.1.10", "render-pc.local", with ":port" or a ws:// address as given */
export function managerUrl(address) {
    const a = String(address || '').trim();
    if (!a) return '';
    if (/^wss?:\/\//i.test(a)) return a;
    const host = /:\d+$/.test(a) || a.startsWith('[') ? a : `${a}:${MANAGER_PORT}`;
    return `ws://${host}${MANAGER_PATH}`;
}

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
