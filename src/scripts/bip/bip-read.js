import { parseBip } from './bip-parse.js';
import { resolveBipMeshes } from './bip-source.js';

// Browsers refuse to read more than 2 GB of a file at once (NotReadableError, "… could not be read, typically due to
// permission problems") – in parts any size works.
const PART = 256 << 20;
export async function readWhole(blob, part = PART) {
    if (blob.size <= part) return blob.arrayBuffer();
    const bytes = new Uint8Array(blob.size);
    for (let at = 0; at < bytes.length; at += part) bytes.set(new Uint8Array(await blob.slice(at, at + part).arrayBuffer()), at);
    return bytes.buffer;
}

/** Shared by the worker and tests. data: the file (Blob) or its bytes; files is the viewer's list of { path, file }. */
export async function readBip(data, files = [], onProgress) {
    const buffer = data instanceof Blob ? await readWhole(data) : data;
    const scene = parseBip(buffer, done => onProgress?.(0.25 * done));
    await resolveBipMeshes(scene, files, done => onProgress?.(0.25 + 0.75 * done));
    onProgress?.(1);
    return scene;
}
