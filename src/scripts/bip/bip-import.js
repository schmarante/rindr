// A whole .bip as an object tree, in one go and without workers (tests, tools). The viewer reads it in parts: bip-stream.js.
import { bipScale, buildBip } from './bip-build.js';
import { estimatePaints } from './bip-preview.js';
import { readBip } from './bip-read.js';

export { isBipFile, parseBip } from './bip-parse.js';
export { bipScale, buildBip, readBip };

/** Accepts { name, main: Blob, files: [{ path, file: Blob }] }. An optional
 * preloaded ArrayBuffer stays owned by the caller. Scale is mm per file unit.
 * Cameras are children of object, as with glTF. No remote files are fetched. */
export async function loadBip(source, { buffer, signal, onProgress, previewColours = true } = {}) {
    signal?.throwIfAborted();
    const data = buffer ? buffer.slice(0) : source.main;
    const files = (source.files ?? []).filter(f => /\.fbx$/i.test(f.path));
    signal?.throwIfAborted();
    const scene = await readBip(data, files, onProgress);
    signal?.throwIfAborted();
    const object = buildBip(scene, (source.name ?? source.main?.name ?? '').replace(/\.bip$/i, ''));
    if (previewColours) await estimatePaints(object, scene.preview);
    signal?.throwIfAborted();
    return { object, scale: bipScale(scene), warnings: scene.warnings, missing: new Set() };
}
