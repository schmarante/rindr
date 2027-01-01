// Worker side of the .bip import (bip-stream.js sends the jobs, step/worker.js forwards every 'bip:*' message here).
// Every worker reads its parts of the file itself – the file as a whole is never in memory.
//
//   {type:'bip:scan', file}                     -> structure (scanBip: lists only as places in the file)
//   {type:'bip:build', file, bodies, bvh} -> geometries per body (null: not readable); body.share < 1: meshes simplified to it
//   {type:'bip:source', scene, files, bvh}      -> geometries from the linked .fbx, or the names of missing files
// body: { meshes: [{ geometry, nurbsSurfaces }], scale } – scale: mm per unit where it is placed first (box projection)
import { MissingFilesError } from '../mesh-formats.js';
import { boxProject, UV_TILE } from '../box-project.js';
import { computeNormals } from '../crease-normals.js';
import { buildBvh } from '../stl/stl-core.js';
import { decodeBody, readLists, scanBip } from './bip-parse.js';
import { simplifierReady, simplifyPart } from './bip-simplify.js';
import { resolveBipMeshes } from './bip-source.js';

/** read(at, length) of a file in a worker, through a window: neighbouring lists are mostly small */
function fileSource(file, window = 1 << 20) {
    const reader = new FileReaderSync();
    let bytes = null, base = 0;
    return {
        size: file.size,
        read(at, length) {
            const end = Math.min(at + length, file.size);
            if (!bytes || at < base || end > base + bytes.length) {
                bytes = new Uint8Array(reader.readAsArrayBuffer(file.slice(at, Math.max(end, Math.min(at + window, file.size)))));
                base = at;
            }
            return bytes.subarray(at - base, end - base);
        },
    };
}

/** part { positions, normals?, uvs?, index } → geometry as the viewer takes it */
function finish(part, scale, bvh) {
    let { positions, normals, uvs, index } = part;
    if (!normals) computeNormals(positions, index, normals = new Float32Array(positions.length));
    if (!uvs) ({ positions, normals, uvs, index } = boxProject({ positions, normals, index }, UV_TILE / Math.max(scale, 1e-12)));
    const g = { positions, normals, uvs, index, tangents: null, bvh: null };
    if (bvh) { const b = buildBvh(g); g.tangents = b.tangents; g.bvh = b.roots; g.index = b.index; }
    return g;
}
const buffersOf = list => [...new Set(list.flatMap(g => [g.positions.buffer, g.normals.buffer, g.uvs.buffer, g.index.buffer, ...(g.tangents ? [g.tangents.buffer] : []), ...(g.bvh ?? [])]))];

/** @returns {Promise<{ reply: object, transfer: Transferable[] }>} */
export async function bipJob(m) {
    switch (m.type) {
        case 'bip:scan':
            return { reply: { type: 'bip:scan', scene: scanBip(fileSource(m.file, 4 << 20)) }, transfer: [] };
        case 'bip:build': {
            const source = fileSource(m.file);
            await simplifierReady();
            const bodies = m.bodies.map(({ meshes, scale, share = 1 }) => decodeBody(meshes.map(({ geometry, nurbsSurfaces }) => ({
                geometry: geometry && readLists(geometry, source), nurbsSurfaces: nurbsSurfaces?.map(f => readLists(f, source)),
            })), { reduce: part => simplifyPart(part, share) })?.map(part => finish(part, scale, m.bvh)) ?? null);
            return { reply: { type: 'bip:build', bodies }, transfer: buffersOf(bodies.filter(Boolean).flat()) };
        }
        case 'bip:source': {
            try { await resolveBipMeshes(m.scene, m.files); } catch (err) {
                if (err instanceof MissingFilesError) return { reply: { type: 'bip:source', missing: err.files }, transfer: [] };
                throw err;
            }
            const meshes = m.scene.meshes.map(x => ({ id: x.id, scale: x.scale ?? 1, parts: x.parts.map(p => finish(p, x.mm * (x.scale ?? 1), m.bvh)) }));
            return { reply: { type: 'bip:source', meshes, warnings: m.scene.warnings }, transfer: buffersOf(meshes.flatMap(x => x.parts)) };
        }
        default:
            throw new Error(`unknown .bip job ${m.type}`);
    }
}
